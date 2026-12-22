import test from 'node:test';
import assert from 'node:assert/strict';
import { createAudit, describeProposal, describeApplied, normalizeSurface, auditContextOf } from './audit.js';
import { createWorkbench } from './store.js';
import { createAiService } from './ai.js';

// 审计域的假实现：与 dsh-storage-domain 的 table 面（put/get/update/delete/deleteMany/entries）对齐。
function memoryAuditDomain() {
  const rows = new Map();
  return { table(name) {
    assert.equal(name, 'turns');
    return {
      get: (id) => rows.get(id),
      entries: () => rows.entries(),
      async put(id, record) { rows.set(id, record); },
      async update(id, fn) { const value = fn(rows.get(id)); rows.set(id, value); return value; },
      async delete(id) { rows.delete(id); },
      async deleteMany(ids) { for (const id of ids) rows.delete(id); },
    };
  }, rows };
}

const makeAudit = (options = {}) => {
  const domain = memoryAuditDomain();
  const errors = [];
  const audit = createAudit(domain, { days: 90, max: 20000, onError: (error) => errors.push(error), ...options });
  return { audit, domain, errors };
};

test('a turn moves pending → proposed and keeps the text from before the rewrite', async () => {
  const { audit, errors } = makeAudit();
  await audit.finish('no-such-turn', { status: 'approved' });   // 不存在的 turn 是空操作，不是错误
  await audit.begin({ id: 't1', ts: '2026-11-28T10:00:00.000Z', surface: 'notes', question: '整篇改成新的',
    context: { label: '周会' } });
  assert.equal(audit.detail('t1').status, 'pending');
  const { proposal, snapshot } = describeProposal({ action: 'update_note', kind: null, id: 'n1', revision: 3,
    title: '周会', before: { id: 'n1', revision: 3, title: '周会', body: '旧正文', category: '项目事务' },
    patch: { body: '新正文' } });
  assert.equal(proposal.action, 'update_note');
  assert.deepEqual(proposal.fields, ['body']);
  assert.equal(snapshot.table, 'notes');
  assert.equal(snapshot.body, '旧正文');
  assert.ok(snapshot.record && !snapshot.record.includes('旧正文'), 'record 里不重复存正文');
  await audit.finish('t1', { status: 'proposed', action: 'update_note', proposal, snapshot });
  const row = audit.detail('t1');
  assert.equal(row.status, 'proposed');
  assert.equal(row.snapshot.body, '旧正文');
  assert.ok(row.endedAt, '结束时打上 endedAt');
  const listed = audit.list({});
  assert.equal(listed.length, 1);
  assert.equal(listed[0].snapshot.body, undefined, '列表不带正文，避免一次拉太多');
  assert.equal(listed[0].snapshot.chars, 3);
  assert.deepEqual(errors, []);
  assert.equal(audit.stats().byStatus.proposed, 1);
});

test('stakeholder rewrite keeps the whole outline; applied results are recorded', async () => {
  const { audit } = makeAudit();
  await audit.begin({ id: 't2', surface: 'stakeholders', question: '加一个人' });
  const { snapshot } = describeProposal({ action: 'update_stakeholders', kind: 'stakeholders', id: 'stakeholders',
    revision: 7, before: '- 技术线：阿灿', text: '- 技术线：阿灿\n- 非技术线：阿布' });
  assert.equal(snapshot.id, 'stakeholders');
  assert.equal(snapshot.body, '- 技术线：阿灿');
  await audit.finish('t2', { status: 'approved', applied: describeApplied({ kind: 'dated-lines', written: 5, skipped: 1 }) });
  const row = audit.detail('t2');
  assert.equal(row.status, 'approved');
  assert.deepEqual(row.applied, { kind: 'dated-lines', count: 5, skipped: 1 });
});

test('a failed request is recorded even when it never got a turn', async () => {
  const { audit } = makeAudit();
  await audit.fail('t3', Object.assign(new Error('模型超过 90 秒没有返回'), { code: 'timeout' }),
    { surface: 'projects', question: '把这个项目往前挪一周' });
  const row = audit.detail('t3');
  assert.equal(row.status, 'error');
  assert.equal(row.error.code, 'timeout');
  assert.match(row.error.message, /90 秒/);
});

test('an approved proposal that later failed keeps its proposed status', async () => {
  const { audit } = makeAudit();
  await audit.begin({ id: 't4', surface: 'notes', question: '改标题' });
  await audit.finish('t4', { status: 'proposed', action: 'update_note' });
  await audit.fail('t4', Object.assign(new Error('预览修订号不匹配'), { code: 'conflict' }));
  const row = audit.detail('t4');
  assert.equal(row.status, 'proposed', '审批失败后预览仍然有效');
  assert.match(row.error.message, /修订号/);
});

test('pruning drops records older than the retention window and keeps recent ones', async () => {
  const { audit } = makeAudit({ days: 90 });
  const old = new Date(Date.now() - 91 * 86400000).toISOString();
  const fresh = new Date(Date.now() - 2 * 86400000).toISOString();
  await audit.begin({ id: 'old', ts: old, surface: 'daily', question: '很久以前' });
  await audit.begin({ id: 'fresh', ts: fresh, surface: 'daily', question: '最近' });
  const result = await audit.prune();
  assert.equal(result.pruned, 1);
  assert.equal(audit.detail('old'), null);
  assert.ok(audit.detail('fresh'));
});

test('the record cap keeps the newest turns', async () => {
  const { audit } = makeAudit({ days: 3650, max: 2 });
  for (let i = 0; i < 4; i += 1) {
    await audit.begin({ id: `c${i}`, ts: new Date(Date.now() - (4 - i) * 1000).toISOString(), surface: 'other', question: `q${i}` });
  }
  await audit.prune();
  assert.equal(audit.detail('c0'), null);
  assert.ok(audit.detail('c3'));
});

test('context carries ids and the human label; surface is normalized', () => {
  assert.equal(normalizeSurface('inbox'), 'other');
  assert.equal(normalizeSurface('daily'), 'daily');
  const context = auditContextOf({ surface: 'projects', projectId: 'p1', branchId: 'b1', entryId: 'e1', label: '项目 › X' },
    'projects', '项目 › X');
  assert.deepEqual(context, { projectId: 'p1', branchId: 'b1', entryId: 'e1', label: '项目 › X' });
  const daily = auditContextOf({ date: '2026-11-24', noteId: 'n1', selection: { lineIndex: 3, text: '- [ ] 体检' } }, 'daily');
  assert.deepEqual(daily, { date: '2026-11-24', noteId: 'n1', lineIndex: 3, lineText: '- [ ] 体检' });
});

// ---- 与 AI 服务的接线：一次提问、确认、取消都要在审计里留痕 -------------------------
function memoryWorkbenchDomain() {
  const map = { notes: new Map(), tasks: new Map(), projects: new Map(), project_branches: new Map(), project_entries: new Map() };
  return { table(name) { const rows = map[name]; return {
    get: (id) => rows.get(id), entries: () => rows.entries(),
    async put(id, record) { rows.set(id, record); },
    async update(id, fn) { const value = fn(rows.get(id)); rows.set(id, value); return value; },
  }; } };
}

async function withAi(run) {
  const oldFetch = globalThis.fetch;
  let output = { action: 'answer', message: 'ok' };
  let usage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 };
  globalThis.fetch = async () => ({ ok: true, async json() {
    return { choices: [{ message: { content: JSON.stringify(output) } }], usage };
  } });
  const store = createWorkbench(memoryWorkbenchDomain());
  const { audit, errors } = makeAudit();
  const ai = createAiService({ workbench: store, credentials: { async resolve() { return { value: 'test' }; } }, audit });
  let counter = 0;
  const uuid = () => `abcdef00-0000-0000-0000-${String(++counter).padStart(12, '0')}`;
  try {
    await run({ store, ai, audit, errors, uuid, set: (value) => { output = value; },
      setUsage: (value) => { usage = value; } });
  } finally { globalThis.fetch = oldFetch; }
}

test('ask/approve leaves one audited turn with latency, tokens and the applied revision', async () => {
  await withAi(async ({ store, ai, audit, errors, uuid, set }) => {
    const note = await store.createNote({ title: '周会', body: '旧正文' });
    set({ action: 'update_note', message: '已改成新正文', id: note.id, patch: { body: '新正文' } });
    const nonce = uuid();
    const result = await ai.ask('整篇改成新正文', nonce, { surface: 'notes', noteId: note.id, label: '周会' });
    assert.ok(result.suggestion);
    const proposed = audit.detail(nonce);
    assert.equal(proposed.status, 'proposed');
    assert.equal(proposed.action, 'update_note');
    assert.equal(proposed.context.label, '周会');
    assert.equal(proposed.snapshot.body, '旧正文');
    assert.equal(proposed.tokens.total, 120);
    assert.ok(proposed.latencyMs >= 0);
    const approved = await ai.approve(nonce, result.suggestion.revision);
    assert.equal(store.getNote(note.id).body, '新正文');
    const row = audit.detail(nonce);
    assert.equal(row.status, 'approved');
    assert.deepEqual(row.applied, { kind: 'note', ids: [note.id], revision: approved.revision });
    assert.deepEqual(errors, []);
  });
});

test('creating directly is audited as created, and cancelling marks the turn', async () => {
  await withAi(async ({ store, ai, audit, uuid, set }) => {
    set({ action: 'create_note', title: '新笔记', body: '正文' });
    const first = uuid();
    const result = await ai.ask('记一条笔记：新笔记', first, { surface: 'other' });
    assert.equal(result.created.kind, 'note');
    const created = audit.detail(first);
    assert.equal(created.status, 'created');
    assert.equal(created.created.title, '新笔记');
    assert.equal(created.action, 'create_note');

    set({ action: 'update_note', message: '改成别的', id: result.created.id, patch: { body: '别的' } });
    const second = uuid();
    const proposal = await ai.ask('整篇改成别的', second, { surface: 'notes', noteId: result.created.id });
    assert.ok(proposal.suggestion);
    await ai.cancel(second);
    assert.equal(audit.detail(second).status, 'cancelled');
  });
});

test('a model failure is audited as error with the reason, and nothing is applied', async () => {
  await withAi(async ({ store, ai, audit, uuid, set }) => {
    const note = await store.createNote({ title: '笔记', body: '正文' });
    set({ action: 'update_note', id: note.id, patch: { body: '改写' } });
    const oldFetch = globalThis.fetch;
    globalThis.fetch = async () => ({ ok: false, status: 502, async text() { return JSON.stringify({ error: { message: 'structured_output_failed' } }); } });
    const nonce = uuid();
    await assert.rejects(() => ai.ask('整篇改写', nonce, { surface: 'notes', noteId: note.id }), /JSON|截断|模型/);
    globalThis.fetch = oldFetch;
    const row = audit.detail(nonce);
    assert.equal(row.status, 'error');
    assert.ok(row.error.message);
    assert.equal(store.getNote(note.id).body, '正文');
  });
});

test('问答记录：surface=qa，回答正文入库并截断到上限', async () => {
  const { audit } = makeAudit();
  assert.equal(normalizeSurface('qa'), 'qa');
  await audit.begin({ id: 'q1', surface: 'qa', question: '实践论讲什么' });
  await audit.finish('q1', { status: 'answered', action: 'answer', model: 'qwen-test', latencyMs: 1200,
    answer: 'x'.repeat(9000), context: { label: '毛选' } });
  const row = audit.detail('q1');
  assert.equal(row.surface, 'qa');
  assert.equal(row.status, 'answered');
  assert.equal(row.answer.length, 8000);
  assert.equal(row.context.label, '毛选');
  const listed = audit.list({ surface: 'qa' });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].answer, undefined, '列表不带回答正文');
  assert.equal(listed[0].answerChars, 8000);
  assert.equal(audit.stats().bySurface.qa, 1);
});
