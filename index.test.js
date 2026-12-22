import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fsp from 'node:fs/promises';
import { apply, BUILD, PROTOCOL } from './index.js';

// 宿主侧接线自测：路由、鉴权头、快照里的审计开关、aiLog 三个动作、以及一次 aiAsk 落审计。
function fakeDomain(tables, names) {
  const map = {};
  for (const name of names) map[name] = new Map();
  return { map, close: async () => {}, table(name) {
    const rows = map[name];
    assert.ok(rows, `未声明的表：${name}`);
    return {
      get: (id) => rows.get(id), entries: () => rows.entries(),
      async put(id, record) { rows.set(id, record); },
      async update(id, fn) { const value = fn(rows.get(id)); rows.set(id, value); return value; },
      async delete(id) { rows.delete(id); },
      async deleteMany(ids) { for (const id of ids) rows.delete(id); },
    };
  } };
}

const BROWSER_PEER = { interactions: 'answer', principal: { kind: 'owner' } };

function harness(config = { wiki: false }, deps = {}) {
  let handler = null;
  const registeredTools = new Map();
  const routes = new Map(), services = new Map(), cleanup = [];
  const wbDomain = fakeDomain(null, ['notes', 'tasks', 'projects', 'project_branches', 'project_entries']);
  const auditDomain = fakeDomain(null, ['turns']);
  const galleryDomain = fakeDomain(null, ['renders']);
  const examDomain = fakeDomain(null, ['exams', 'exam_questions', 'exam_attempts']);
  const ctx = {
    logger: { warn() {} },
    get(name) { return deps[name]; },
    effect(fn) { const out = fn(); if (typeof out === 'function') cleanup.push(out); return () => {}; },
    provide(name, service) { services.set(name, service); return () => services.delete(name); },
    tools: { register(entry) { registeredTools.set(entry.name, entry); return () => {}; } },
    credentials: { async resolve() { return { value: 'test-key' }; } },
    // dsh 0.2.3：准入交给 webServer（auth: 'required'），handler 末尾参数是准入后的 Peer；
    // 插件不再自己调 connection.admit，所以这里也不再需要 connection。
    // 现在有两条路由（/api 与问答上传）；测试只走主接口，按路径取对应的 handler。
    webServer: { register(entry) { routes.set(entry.path, entry); if (entry.path === '/my-workbench/api') handler = entry.handler; return () => routes.delete(entry.path); } },
    storageDomain: { async open(spec) { return spec.name === 'my_workbench_audit' ? auditDomain
      : spec.name === 'my_workbench_images' ? galleryDomain
        : spec.name === 'my_workbench_exams' ? examDomain : wbDomain; } },
  };
  apply(ctx, config);
  const call = async (body, peer = BROWSER_PEER) => {
    const req = { method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:3080', host: '127.0.0.1:3080',
        'sec-fetch-site': 'same-origin', 'x-requested-with': 'my-workbench' },
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body), 'utf8'); } };
    let status = 0; let payload = null;
    const res = { writeHead(code) { status = code; }, end(text) { payload = JSON.parse(text); } };
    await handler(req, res, peer);
    return { status, payload };
  };
  return { call, auditDomain, wbDomain, galleryDomain, examDomain, registeredTools, routes, services,
    async close() { for (const dispose of cleanup.reverse()) await dispose(); } };
}

test('the combined bundle exposes both APIs and retains the original Wiki tools and bookshelf service', async t => {
  const dataRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'workbench-wiki-host-'));
  t.after(() => fsp.rm(dataRoot, { recursive: true, force: true }));
  const app = harness({ wiki: { dataRoot } });
  try {
    assert.equal(app.routes.get('/my-workbench/api').auth, 'required');
    assert.equal(app.routes.get('/donggong-wiki/api').auth, 'required');
    assert.equal(app.routes.get('/donggong-wiki/asset').auth, 'required');
    assert.ok(app.registeredTools.has('workbench_note_create'));
    const tools = ['append', 'ask', 'backlinks', 'delete', 'get', 'history', 'index_status', 'pipeline', 'query', 'rename', 'revert', 'search', 'split', 'trash', 'upload_image', 'write'];
    assert.deepEqual([...app.registeredTools.keys()].filter(name => name.startsWith('workbench_wiki_')).sort(), tools.map(name => `workbench_wiki_${name}`));
    assert.equal(typeof app.services.get('donggongWiki').importBook, 'function');
    assert.equal((await app.call({ action: 'snapshot' })).status, 200);
  } finally { await app.close(); }
  assert.equal(app.services.has('donggongWiki'), false);
});

test('conversation activity merges Wiki, Daily and notes for the owner and scopes previews to its rows', async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'workbench-conversation-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const wiki = path.join(root, 'wiki'); await fsp.mkdir(wiki);
  const legacy = { sessionId: 'current', action: 'searched', id: '', title: 'existing Wiki activity', at: '2026-01-01T00:00:00.000Z' };
  await fsp.writeFile(path.join(wiki, 'session-activity.jsonl'), JSON.stringify(legacy) + String.fromCharCode(10));
  const app = harness({ activityRoot: path.join(root, 'private'), wiki: { dataRoot: wiki } }, {
    subagents: { listDescendants: async id => id === 'current' ? [{ kind: 'child', id: 'child' }, { kind: 'diagnostic', id: 'outside' }] : [] },
  });
  const act = (tool, args, sessionId = 'current') => app.registeredTools.get(tool).execute(args, { agent: { id: sessionId } });
  const activity = session => app.call({ action: 'sessionActivity', session });
  const preview = (session, row, source = row.source) => app.call({ action: 'sessionActivityPreview', session, source, eventId: row.eventId });
  try {
    await act('workbench_note_create', { title: '示例笔记', body: '合并查询 · PRIVATE-NOTE' });
    await act('workbench_note_create', { title: '示例笔记', body: '合并查询 · PRIVATE-NOTE' });
    await act('workbench_daily_add_line', { date: '2026-01-02', text: '合并查询 · PRIVATE-DAILY' }, 'child');
    await act('workbench_daily_get', { date: '2026-01-02' }, 'child');
    await act('workbench_note_create', { title: '外部会话笔记', body: 'PRIVATE-OUTSIDE' }, 'outside');
    await act('workbench_search', { query: '合并查询' });
    const addedWiki = await act('workbench_wiki_write', { title: 'Wiki 测试记录', text: 'Wiki preview content' });
    assert.ok(addedWiki.id);
    const response = await activity('current');
    assert.equal(response.status, 200);
    const { items, counts } = response.payload.result;
    assert.deepEqual([...new Set(items.map(row => row.source))].sort(), ['daily', 'note', 'wiki']);
    assert.deepEqual(counts, { created: 3, read: 1, searched: 3, deleted: 0 });
    assert.ok(items.some(row => row.source === 'wiki' && row.title === legacy.title));
    assert.ok(items.some(row => row.source === 'daily' && row.sessionId === 'child'));
    assert.ok(!JSON.stringify(items).includes('PRIVATE-'));
    assert.ok(!items.some(row => row.sessionId === 'outside'));
    const daily = items.find(row => row.source === 'daily' && row.action === 'read');
    assert.match((await preview('current', daily)).payload.result.text, /PRIVATE-DAILY/);
    const wikiRow = items.find(row => row.source === 'wiki' && row.id === addedWiki.id);
    assert.equal((await preview('current', wikiRow)).payload.result.text, 'Wiki preview content');
    const search = items.find(row => row.action === 'searched' && row.source === 'note');
    assert.equal((await preview('current', search)).payload.result.hits[0].title, '示例笔记');
    assert.equal((await preview('current', search, 'daily')).status, 404);
    assert.equal((await preview('outside', search)).status, 404);
    assert.equal((await activity('child')).payload.result.items.length, 2);
    assert.equal((await app.call({ action: 'sessionActivity', session: 'current' }, { interactions: 'answer' })).status, 403);
    assert.equal((await app.call({ action: 'sessionActivityPreview', session: 'current', source: 'note', eventId: search.eventId }, { interactions: 'answer' })).status, 403);
  } finally { await app.close(); }
});

test('conversation can save an independent note, with idempotence and no overwrite', async () => {

  const {call,registeredTools,wbDomain} = harness();
  const create = registeredTools.get('workbench_note_create').execute;
  const args = { title:'迁移路线图', body:'# 验收\n\n- [ ] 回归' };
  const [a,b] = await Promise.all([create(args),create(args)]);
  assert.equal(a.id,b.id);
  await assert.rejects(create({...args,body:'覆盖内容'}),{code:'conflict'});
  await assert.rejects(create({title:'空',body:' '}),{code:'bad-body'});
  const snapshot=await call({action:'snapshot'});
  assert.equal(snapshot.status,200);
  assert.equal(wbDomain.map.notes.size,1);
  assert.equal(wbDomain.map.tasks.size,0);
  assert.equal(snapshot.payload.result.notes[0].body,args.body);
  assert.equal(snapshot.payload.result.notes[0].kind,'note');
});

test('image generation actions are admitted only through the authenticated workbench API', async () => {
  const { call } = harness();
  const list = await call({action:'imageWorkflows'});
  assert.equal(list.status,200);
  assert.deepEqual(list.payload.result.workflows.map((item)=>item.id),
    ['qwen-image','z-image','flux3-klein','moss']);
  assert.equal(list.payload.result.provider.url,'http://127.0.0.1:8288');
  const moss = list.payload.result.workflows.find((item)=>item.id==='moss');
  assert.deepEqual(moss.tiers.map((item)=>[item.id,item.steps]), [['high',50],['standard',25],['fast',4]]);
  assert.equal(list.payload.result.defaultTier,'standard');
  const badTier = await call({action:'imageGenerate',workflow:'moss',tier:'turbo',prompt:'cat'});
  assert.equal(badTier.status,400);
  assert.equal(badTier.payload.code,'bad-tier');
  const rejected = await call({action:'imageGenerate',workflow:'not-a-workflow',prompt:'cat'});
  assert.equal(rejected.status,400);
  assert.equal(rejected.payload.code,'bad-workflow');
  const unknown = await call({action:'imageGenerate',workflow:'moss',prompt:'cat',graph:{}});
  assert.equal(unknown.status,400);
  assert.match(unknown.payload.error,/服务端不认识/);
  const missing = await call({action:'imageStatus',id:'f6a09aab-5514-40a1-8d5a-e78230123bfe'});
  assert.equal(missing.status,404);
});


test('删除图库记录走白名单动作，未知 id 回 404 而不是参数错误', async () => {
  const { call, galleryDomain } = harness();
  const id = 'f6a09aab-5514-40a1-8d5a-e78230123bfe';
  galleryDomain.map.renders.set(id, { id, createdAt: new Date().toISOString(), prompt: 'x', status: 'failed',
    workflow: 'qwen-image', images: [], saved: [] });
  const removed = await call({ action: 'imageHistoryDelete', id });
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.payload.result, { id });
  assert.equal(galleryDomain.map.renders.has(id), false);
  const again = await call({ action: 'imageHistoryDelete', id });
  assert.equal(again.status, 404);
  assert.equal(again.payload.code, 'image-not-found');
});

test('the MacBook Pro is a peer of the local ComfyUI with its own workflow registry', async () => {
  const old = { base: process.env.MY_WORKBENCH_COMFYUI_MAC, host: process.env.MY_WORKBENCH_MACBOOK_HOST,
    wait: process.env.MY_WORKBENCH_MACBOOK_TUNNEL_WAIT };
  // 指到没人监听的端口 + 拒绝连接的跳板：只验证路由、白名单与注册表，
  // 既不打扰局域网那台 MacBook，也不让 ssh 真去连它（否则 8 秒超时会在用例结束后留下取消异常）。
  process.env.MY_WORKBENCH_COMFYUI_MAC = 'http://127.0.0.1:28998';
  process.env.MY_WORKBENCH_MACBOOK_HOST = 'nobody@127.0.0.1';
  process.env.MY_WORKBENCH_MACBOOK_TUNNEL_WAIT = '200';
  try {
    const { call } = harness();
    const mac = await call({ action:'imageWorkflows', provider:'macbook' });
    assert.equal(mac.status, 200);
    assert.equal(mac.payload.result.provider.id, 'macbook');
    assert.equal(mac.payload.result.provider.url, 'http://127.0.0.1:28998');
    assert.equal(mac.payload.result.defaultWorkflow, 'qwen-image');
    assert.deepEqual(mac.payload.result.workflows.map((item)=>item.id), ['qwen-image','moss']);
    // Qwen 三档：快速 6 步 / 标准 6 步增强 / 精细 28 步；前两档的步数在 ManualSigmas 里，
    // 档位只报步数、不暴露可写 steps 槽位，只有 28 步那档才有 KSampler.steps。
    assert.deepEqual(mac.payload.result.workflows[0].tiers.map((item)=>[item.id,item.steps]),
      [['fast',6],['standard',6],['high',28]]);
    assert.equal(mac.payload.result.defaultTier, 'standard');
    assert.deepEqual(mac.payload.result.workflows[1].tiers.map((item)=>[item.id,item.steps]), [['standard',25],['fast',4]]);
    // 后端不通：探活如实说连不上，而不是假装在跑。
    const health = await call({ action:'imageHealth', provider:'macbook' });
    assert.equal(health.status, 200);
    assert.equal(health.payload.result.ok, false);
    assert.equal(health.payload.result.provider, 'http://127.0.0.1:28998');
    // 两端互不覆盖：仍然各有各的注册表。
    const local = await call({ action:'imageWorkflows' });
    assert.equal(local.payload.result.provider.id, 'deskone');
    // 不认识的来源名按 local 处理，旧前端不会因为多传一个字段就被拒。
    const fallback = await call({ action:'imageWorkflows', provider:'whatever' });
    assert.equal(fallback.payload.result.provider.id, 'deskone');
  } finally {
    if (old.base === undefined) delete process.env.MY_WORKBENCH_COMFYUI_MAC; else process.env.MY_WORKBENCH_COMFYUI_MAC = old.base;
    if (old.host === undefined) delete process.env.MY_WORKBENCH_MACBOOK_HOST; else process.env.MY_WORKBENCH_MACBOOK_HOST = old.host;
    if (old.wait === undefined) delete process.env.MY_WORKBENCH_MACBOOK_TUNNEL_WAIT; else process.env.MY_WORKBENCH_MACBOOK_TUNNEL_WAIT = old.wait;
  }
});

test('snapshot reports the audit switch and the current build/protocol', async () => {
  const { call } = harness();
  const { status, payload } = await call({ action: 'snapshot' });
  assert.equal(status, 200);
  assert.equal(payload.result.build, BUILD);
  assert.equal(payload.result.protocol, PROTOCOL);
  assert.deepEqual(payload.result.audit, { enabled: true, retentionDays: 90, maxRecords: 20000 });
});

test('an AI turn written by aiAsk shows up in aiLog, aiLogDetail and export', async () => {
  const { call, auditDomain } = harness();
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, async json() {
    return { choices: [{ message: { content: JSON.stringify({ action: 'create_note', message: '已记下', title: '测试笔记', body: '正文' }) } }],
      usage: { prompt_tokens: 200, completion_tokens: 40, total_tokens: 240 } };
  } });
  try {
    const asked = await call({ action: 'aiAsk', question: '记一条笔记：测试笔记', nonce: 'abcdef00-1111-2222-3333-444455556666',
      surface: 'other', label: 'AI 工具' });
    assert.equal(asked.status, 200, JSON.stringify(asked.payload));
    assert.equal(asked.payload.result.created.title, '测试笔记');
  } finally { globalThis.fetch = oldFetch; }
  assert.equal(auditDomain.map.turns.size, 1);

  const listed = await call({ action: 'aiLog', limit: 20 });
  assert.equal(listed.status, 200);
  assert.equal(listed.payload.result.enabled, true);
  assert.equal(listed.payload.result.stats.total, 1);
  assert.equal(listed.payload.result.turns[0].status, 'created');
  assert.equal(listed.payload.result.turns[0].action, 'create_note');
  assert.equal(listed.payload.result.turns[0].tokens.total, 240);
  assert.equal(listed.payload.result.turns[0].context.label, 'AI 工具');

  const detail = await call({ action: 'aiLogDetail', id: listed.payload.result.turns[0].id });
  assert.equal(detail.payload.result.created.title, '测试笔记');

  const exported = await call({ action: 'aiLogExport', limit: 10 });
  assert.equal(exported.payload.result.count, 1);
  assert.match(exported.payload.result.jsonl, /测试笔记/);

  const cleared = await call({ action: 'aiLogClear' });
  assert.deepEqual(cleared.payload.result, { cleared: 1 });
  const after = await call({ action: 'aiLog' });
  assert.equal(after.payload.result.stats.total, 0);
});

test('filtering by surface only returns that surface', async () => {
  const { call, auditDomain } = harness();
  const now = new Date().toISOString();
  auditDomain.map.turns.set('a', { id: 'a', ts: now, surface: 'daily', question: 'q', status: 'answered' });
  auditDomain.map.turns.set('b', { id: 'b', ts: now, surface: 'projects', question: 'q2', status: 'answered' });
  const daily = await call({ action: 'aiLog', surface: 'daily' });
  assert.equal(daily.payload.result.turns.length, 1);
  assert.equal(daily.payload.result.turns[0].id, 'a');
  const all = await call({ action: 'aiLog' });
  assert.equal(all.payload.result.turns.length, 2);
});

test('an unknown field is rejected so a stale front end says so explicitly', async () => {
  const { call } = harness();
  const { status, payload } = await call({ action: 'aiLog', nope: 1 });
  assert.equal(status, 400);
  assert.match(payload.error, /服务端不认识/);
});

test('the gallery lists recorded renders and reports unknown ids', async () => {
  const { call, galleryDomain } = harness();
  const empty = await call({ action:'imageHistory', limit:20 });
  assert.equal(empty.status,200);
  assert.equal(empty.payload.result.enabled,true);
  assert.equal(empty.payload.result.retentionDays,180);
  assert.deepEqual(empty.payload.result.items,[]);

  galleryDomain.map.renders.set('f6a09aab-5514-40a1-8d5a-e78230123bfe', {
    id:'f6a09aab-5514-40a1-8d5a-e78230123bfe', createdAt:'2026-11-29T00:00:00.000Z',
    workflow:'qwen-image', workflowName:'Qwen-Image 2.1 · 文生图', tier:'standard', tierLabel:'标准',
    steps:28, seed:7, prompt:'a teapot', negative:'blurry', status:'completed',
    images:[{ filename:'out_0001.png', subfolder:'', type:'output' }],
  });
  const listed = await call({ action:'imageHistory' });
  assert.equal(listed.payload.result.items.length,1);
  assert.equal(listed.payload.result.items[0].imageCount,1);
  const detail = await call({ action:'imageHistoryDetail', id:'f6a09aab-5514-40a1-8d5a-e78230123bfe' });
  assert.equal(detail.status,200);
  assert.equal(detail.payload.result.seed,7);
  const missing = await call({ action:'imageHistoryDetail', id:'00000000-0000-0000-0000-000000000000' });
  assert.equal(missing.status,404);
});

test('snapshot 带上「我的书架」的阅读时长，reading action 也能单独刷新', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mwb-read-wire-'));
  const readingDir = path.join(dir, 'reading-time');
  await fsp.mkdir(readingDir, { recursive: true });
  await fsp.writeFile(path.join(readingDir, '2026-12-12.json'), JSON.stringify({
    date: '2026-12-12',
    sessions: [
      { id: 'a', bookId: '48c1705637aa', title: '曾国藩传', surface: 'reader', startAt: '2026-12-12T13:00:00.000Z', endAt: '2026-12-12T13:20:00.000Z', seconds: 1200 },
      { id: 'b', bookId: '48c1705637aa', title: '曾国藩传', surface: 'mindmap', startAt: '2026-12-12T14:00:00.000Z', endAt: '2026-12-12T14:10:00.000Z', seconds: 600 },
    ],
  }));
  const previous = process.env.MY_WORKBENCH_READING_DIR;
  process.env.MY_WORKBENCH_READING_DIR = readingDir;
  try {
    const { call } = harness();
    const snapshot = await call({ action: 'snapshot' });
    assert.equal(snapshot.status, 200);
    assert.equal(snapshot.payload.result.reading.days.length, 1);
    assert.equal(snapshot.payload.result.reading.days[0].seconds, 1800);
    assert.equal(snapshot.payload.result.reading.days[0].mindmapSeconds, 600);
    const live = await call({ action: 'reading' });
    assert.equal(live.status, 200);
    assert.equal(live.payload.result.totalSeconds, 1800);
  } finally {
    if (previous === undefined) delete process.env.MY_WORKBENCH_READING_DIR;
    else process.env.MY_WORKBENCH_READING_DIR = previous;
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('the stakeholder outline can be saved directly with one updateNote (no AI)', async () => {
  const { call } = harness();
  const created = await call({ action: 'createNote', record: { kind: 'note', title: '干系人', category: 'stakeholders', body: '- 甲' } });
  assert.equal(created.status, 200);
  const note = created.payload.result;
  const saved = await call({ action: 'updateNote', id: note.id, revision: note.revision, patch: { body: '- 甲\n    - 乙' } });
  assert.equal(saved.status, 200);
  assert.equal(saved.payload.result.revision, note.revision + 1);
  assert.equal(saved.payload.result.body, '- 甲\n    - 乙');
  const stale = await call({ action: 'updateNote', id: note.id, revision: note.revision, patch: { body: '- 丙' } });
  assert.equal(stale.status, 409);
  const snapshot = await call({ action: 'snapshot' });
  assert.equal(snapshot.payload.result.notes.find((item) => item.id === note.id).body, '- 甲\n    - 乙');
});

test('exam API creates an exam with questions, saves a snapshot attempt, and includes it in backup', async () => {
  const app = harness();
  try {
    const empty = await app.call({ action: 'examList' });
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.payload.result.exams, []);
    const created = await app.call({ action: 'examCreate', record: { title: '接口自测', kind: 'study' } });
    assert.equal(created.status, 200);
    const exam = created.payload.result;
    assert.equal(exam.revision, 1);
    const q1 = (await app.call({ action: 'examQuestionCreate', examId: exam.id,
      record: { prompt: '第一题', reference: '参考一' } })).payload.result;
    const q2 = (await app.call({ action: 'examQuestionCreate', examId: exam.id,
      record: { prompt: '第二题', hint: '提示二' } })).payload.result;
    const reorder = await app.call({ action: 'examQuestionReorder', examId: exam.id, ids: [q2.id, q1.id] });
    assert.equal(reorder.status, 200);
    assert.deepEqual(reorder.payload.result.questions.map((q) => q.prompt), ['第二题', '第一题']);
    const detail = await app.call({ action: 'examGet', id: exam.id });
    assert.equal(detail.payload.result.questions.length, 2);
    const started = await app.call({ action: 'examAttemptStart', examId: exam.id });
    assert.equal(started.status, 200);
    const attempt = started.payload.result;
    assert.deepEqual(attempt.items.map((item) => item.prompt), ['第二题', '第一题']);
    const saved = await app.call({ action: 'examAttemptSave', id: attempt.id, revision: attempt.revision,
      patch: { answers: { [q1.id]: '我的回答' }, mastery: { [q1.id]: 'got' }, review: '回看' } });
    assert.equal(saved.status, 200);
    assert.equal(saved.payload.result.revision, attempt.revision + 1);
    const stale = await app.call({ action: 'examAttemptSave', id: attempt.id, revision: attempt.revision, patch: { review: '旧' } });
    assert.equal(stale.status, 409);
    const submitted = await app.call({ action: 'examAttemptSubmit', id: saved.payload.result.id,
      revision: saved.payload.result.revision, patch: { answers: saved.payload.result.answers,
        mastery: saved.payload.result.mastery, review: saved.payload.result.review } });
    assert.equal(submitted.status, 200);
    assert.equal(submitted.payload.result.status, 'submitted');
    const list = await app.call({ action: 'examList' });
    assert.equal(list.payload.result.exams[0].questionCount, 2);
    assert.equal(list.payload.result.exams[0].attemptCount, 1);
    assert.equal(list.payload.result.exams[0].lastAttempt.status, 'submitted');
    const backup = await app.call({ action: 'backup' });
    assert.equal(backup.payload.result.exams.length, 1);
    assert.equal(backup.payload.result.examQuestions.length, 2);
    assert.equal(backup.payload.result.examAttempts.length, 1);
  } finally { await app.close(); }
});
