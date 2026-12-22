import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkbench } from './store.js';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { createSessionTools, workbenchSchedule } from './session-tools.js';

function fakeDomain() {
  const map = { notes: new Map(), tasks: new Map(), projects: new Map(), project_branches: new Map(), project_entries: new Map() };
  return { map, async close() {}, table(name) {
    const rows = map[name];
    assert.ok(rows, '未声明的表：' + name);
    return { get: (id) => rows.get(id), entries: () => rows.entries(),
      async put(id, record) { rows.set(id, record); },
      async update(id, fn) { const value = fn(rows.get(id)); rows.set(id, value); return value; },
      async delete(id) { rows.delete(id); } };
  } };
}

function setup() {
  const domain = fakeDomain();
  const store = createWorkbench(domain);
  const toolkit = createSessionTools({ getStore: async () => store });
  const tool = (name) => toolkit.tools.find((t) => t.name === name);
  const call = (name, args, exec) => tool(name).execute(args, exec);
  return { domain, store, toolkit, tool, call };
}

test('session tool catalog exposes the deferred workbench tools', async () => {
  const { toolkit } = setup();
  assert.equal(toolkit.gateway.name, 'workbench_tools');
  assert.equal(toolkit.tools.length, 25);
  const names = toolkit.names;
  for (const name of ['workbench_projects', 'workbench_project_create', 'workbench_entry_update',
    'workbench_tasks', 'workbench_task_create', 'workbench_daily_get', 'workbench_daily_add_line',
    'workbench_agenda', 'workbench_notes', 'workbench_note_update', 'workbench_search']) {
    assert.ok(names.includes(name), name);
  }
  assert.ok(toolkit.catalog.every((t) => t.summary && t.group));
  const list = await toolkit.gateway.execute({ action: 'list' });
  assert.equal(list.total, 25);
  assert.equal(list.tools, undefined, 'no args only returns group counts, not the whole catalog');
  assert.equal(list.groups.length, 6);
  assert.equal(list.groups.reduce((n, g) => n + g.count, 0), 25);
  assert.equal(list.groups.find((g) => g.group === 'daily').count, 9);
  assert.equal(list.groups[0].group, 'daily');
  const daily = await toolkit.gateway.execute({ action: 'list', group: 'daily' });
  assert.equal(daily.group, 'daily');
  assert.equal(daily.tools.length, 9);
  assert.equal(daily.total, 9);
  assert.equal(daily.tools[0].loaded, false);
  assert.equal(daily.tools.find((t) => t.name === 'workbench_agenda').group, 'daily');
  await assert.rejects(toolkit.gateway.execute({ action: 'list', group: 'nope' }), { code: 'unknown-group' });
  const queried = await toolkit.gateway.execute({ action: 'list', query: 'agenda' });
  assert.ok(queried.tools.some((t) => t.name === 'workbench_agenda'));
  assert.equal(queried.tools.some((t) => t.name === 'workbench_projects'), false);
  const both = await toolkit.gateway.execute({ action: 'list', group: 'projects', query: 'entry' });
  assert.ok(both.tools.length > 0);
  assert.ok(both.tools.every((t) => t.group === 'projects'));
});

test('detail tools are masked by default and load/unload rebuild the per-agent mask', async () => {
  const { toolkit } = setup();
  const masks = [];
  let activeMask = null;
  const agent = { ctx: { tools: { restrict(filter) { masks.push(filter); activeMask = filter; return () => { if (activeMask === filter) activeMask = null; }; } } } };
  const events = {};
  const ctx = { agents: { list: () => [agent] }, on(name, fn) { events[name] = fn; return () => {}; }, effect(fn) { fn(); return () => {}; } };
  toolkit.install(ctx);
  assert.ok(activeMask, 'initial mask should exist');
  assert.deepEqual([...activeMask.deny].sort(), [...toolkit.names].sort());
  assert.equal(masks.length, 1);

  const listed = await toolkit.gateway.execute({ action: 'list', group: 'projects' }, { agent });
  assert.ok(listed.tools.every((t) => t.loaded === false));

  const loaded = await toolkit.gateway.execute({ action: 'load', names: ['workbench_projects', 'workbench_agenda'] }, { agent });
  assert.deepEqual(loaded.newlyLoaded.sort(), ['workbench_agenda', 'workbench_projects']);
  assert.equal(activeMask.deny.includes('workbench_projects'), false);
  assert.equal(activeMask.deny.includes('workbench_agenda'), false);
  assert.equal(activeMask.deny.includes('workbench_tasks'), true);
  assert.equal(activeMask.deny.length, 23);
  const afterLoad = await toolkit.gateway.execute({ action: 'list', group: 'projects' }, { agent });
  assert.equal(afterLoad.tools.find((t) => t.name === 'workbench_projects').loaded, true);

  const unloaded = await toolkit.gateway.execute({ action: 'unload' }, { agent });
  assert.deepEqual(unloaded.loaded, []);
  assert.equal(activeMask.deny.length, 25);

  // agent/created attaches new agents with the full deny mask.
  const fresh = { ctx: { tools: { restrict(filter) { return () => {}; } } } };
  events['agent/created']({ agent: fresh });
  assert.ok(toolkit.states.has(fresh));
  assert.ok(toolkit.states.get(fresh).dispose);
});

test('image workflow registration is discoverable, but only exposed to the agent that loads it', async () => {
  const name = 'workbench_image_workflow_add';
  let registered;
  const toolkit = createSessionTools({ getStore: async () => null, addImageWorkflow: async (args) => {
    registered = args;
    return { status: 'added' };
  } });
  const masks = new Map();
  function agent() {
    const value = { ctx: { tools: { restrict(filter) {
      masks.set(value, filter.deny);
      return () => masks.delete(value);
    } } } };
    toolkit.attach(value);
    return value;
  }
  const first = agent();
  const second = agent();
  const list = () => toolkit.gateway.execute({ action: 'list', query: 'image_workflow' }, { agent: first });
  const catalog = await list();
  assert.equal(catalog.tools.length, 1);
  assert.deepEqual([catalog.tools[0].name, catalog.tools[0].group, catalog.tools[0].loaded], [name, 'images', false]);
  assert.ok(masks.get(first).includes(name));
  await toolkit.gateway.execute({ action: 'load', names: [name] }, { agent: first });
  assert.equal((await list()).tools[0].loaded, true);
  assert.ok(!masks.get(first).includes(name));
  assert.ok(masks.get(second).includes(name));
  const args = { provider: 'local', id: 'demo', name: 'Demo', graph: {}, bindings: {} };
  assert.deepEqual(await toolkit.tools.find((tool) => tool.name === name).execute(args, { agent: first }), { status: 'added' });
  assert.deepEqual(registered, args);
  await toolkit.gateway.execute({ action: 'unload', names: [name] }, { agent: first });
  assert.ok(masks.get(first).includes(name));
});

test('projects: create, detail, branch, entry and revisioned updates', async () => {
  const { call, toolkit } = setup();
  const created = await call('workbench_project_create', { title: '测试项目', summary: '说明', startDate: '2026-12-01', endDate: '2027-02-28' });
  const pid = created.project.id;
  assert.equal(created.project.revision, 1);

  const list = await call('workbench_projects', { status: 'active' });
  assert.equal(list.total, 1);
  assert.equal(list.projects[0].branchCount, 0);

  const branch = await call('workbench_branch_create', { projectId: pid, title: '分支A' });
  const entry = await call('workbench_entry_create', { projectId: pid, branchId: branch.branch.id, title: '上线', date: '2026-12-20', time: '9:05', assignee: '@雪砚' });
  assert.equal(entry.entry.time, '09:05');
  assert.equal(entry.entry.assignee, '雪砚');

  const detail = await call('workbench_projects', { id: pid });
  assert.equal(detail.branches.length, 1);
  assert.equal(detail.entries.length, 1);
  assert.equal(detail.entries[0].title, '上线');

  const done = await call('workbench_entry_update', { id: entry.entry.id, revision: entry.entry.revision, status: 'done' });
  assert.equal(done.entry.status, 'done');
  await assert.rejects(call('workbench_entry_update', { id: entry.entry.id, revision: entry.entry.revision, title: '过期' }), { code: 'conflict' });

  const renamed = await call('workbench_project_update', { id: pid, revision: created.project.revision, title: '新名字' });
  assert.equal(renamed.project.title, '新名字');
  const branch2 = await call('workbench_branch_update', { id: branch.branch.id, revision: branch.branch.revision, title: '分支B' });
  assert.equal(branch2.branch.title, '分支B');

  const del = await call('workbench_branch_delete', { id: branch.branch.id, revision: branch2.branch.revision });
  assert.deepEqual(del.deleted, [branch.branch.id]);
  const after = await call('workbench_projects', { id: pid });
  assert.equal(after.entries[0].branchId, null);
  const refreshed = await call('workbench_projects', { id: pid });
  await call('workbench_entry_delete', { id: entry.entry.id, revision: refreshed.entries[0].revision });
  assert.equal((await call('workbench_projects', { id: pid })).entries.length, 0);
});

test('tasks and Daily agenda: create a timed line, read and edit it', async () => {
  const { call, toolkit } = setup();
  const task = await call('workbench_task_create', { title: '16:00 交周报', date: '2026-12-17' });
  assert.ok(task.task.noteId);
  const daily = await call('workbench_daily_get', { date: '2026-12-17' });
  assert.ok(daily.daily);
  assert.equal(daily.lines[0].text, '');
  assert.equal(daily.agenda[0].text, '交周报');

  const listed = await call('workbench_tasks', { date: '2026-12-17', status: 'open' });
  assert.equal(listed.total, 1);
  assert.equal(listed.tasks[0].noteTitle, '2026-12-17');

  const added = await call('workbench_daily_add_line', { date: '2026-12-17', text: '开会', time: '09:30' });
  assert.equal(added.line, '- [ ] 09:30 开会');
  assert.equal(added.lineIndex, 0);

  const agenda = await call('workbench_agenda', { date: '2026-12-17' });
  const items = agenda.days[0].agenda;
  assert.deepEqual(items.map((i) => i.start), ['09:30', '16:00']);
  assert.ok(items.some((i) => i.text.includes('开会')));

  const updated = await call('workbench_daily_update_line', { id: daily.daily.id, revision: added.revision, lineIndex: added.lineIndex, text: '09:30 写方案', done: true });
  assert.match(updated.line, /^- \[x\] 09:30 写方案$/);
  assert.ok(updated.revision > added.revision);

  const after = await call('workbench_daily_get', { date: '2026-12-17' });
  assert.equal(after.agenda[0].done, true);

  await call('workbench_daily_delete_line', { id: daily.daily.id, revision: updated.revision, lineIndex: added.lineIndex });
  assert.equal((await call('workbench_daily_get', { date: '2026-12-17' })).lines.length, 1);
  assert.equal((await call('workbench_daily_get', { date: '2026-12-17' })).agenda.length, 1);

  const doneTask = await call('workbench_task_update', { id: task.task.id, revision: task.task.revision, status: 'done' });
  assert.equal(doneTask.task.status, 'done');
  await call('workbench_task_delete', { id: task.task.id, revision: doneTask.task.revision });
  assert.equal((await call('workbench_tasks', { date: '2026-12-17', status: 'all' })).total, 0);
});

test('notes and cross-entity search work through the session tools', async () => {
  const { call, store } = setup();
  const note = await store.createNote({ title: '迁移路线图', body: '# 验收\n\n- [ ] 回归' });
  const listed = await call('workbench_notes', { query: '路线图' });
  assert.equal(listed.total, 1);
  assert.equal(listed.notes[0].id, note.id);
  const got = await call('workbench_note_get', { id: note.id });
  assert.equal(got.note.body, '# 验收\n\n- [ ] 回归');
  const changed = await call('workbench_note_update', { id: note.id, revision: got.note.revision, body: '# 验收\n\n- [x] 回归通过' });
  assert.match(changed.note.body, /回归通过/);
  await assert.rejects(call('workbench_note_update', { id: note.id, revision: got.note.revision, body: '旧版本' }), { code: 'conflict' });

  const hit = await call('workbench_search', { query: '验收' });
  assert.equal(hit.totals.notes, 1);
  assert.equal(hit.notes[0].id, note.id);

  await call('workbench_note_delete', { id: note.id, revision: changed.note.revision });
  assert.equal((await call('workbench_notes', {})).total, 0);
});

test('server agenda parser matches the client workbenchSchedule copy', () => {
  const sandbox = { window: { __ModuleLoader__: { load() {} } } };
  vm.runInNewContext(readFileSync(new URL('./client.js', import.meta.url), 'utf8'), sandbox);
  const daily = { id: 'd1', kind: 'daily', date: '2026-12-17', deletedAt: null, body: '- [ ] 16:00 开会\n- [x] 09:15 站会\n- 下午4点 复盘' };
  const linked = { id: 'd2', kind: 'daily', date: '2026-12-18', deletedAt: null, body: '- [ ] 11:00 另一天 [[2026-12-17]]' };
  const tasks = [{ id: 't1', title: '12:30 回信', body: '', dates: ['2026-12-17'], status: 'open', deletedAt: null },
    { id: 't2', title: '13:00 已完成', body: '', dates: ['2026-12-17'], status: 'done', deletedAt: null }];
  const a = workbenchSchedule(daily, tasks, '2026-12-17', [daily, linked]);
  const b = JSON.parse(JSON.stringify(sandbox.workbenchSchedule(daily, tasks, '2026-12-17', [daily, linked], null)));
  assert.deepEqual(a, b);
  assert.ok(a.some((r) => r.key === 'line:d1:0' && r.start === 960));
});

test('knowledge and stakeholder tools are deferred details and callable after wiring', async () => {
  const { store, toolkit: plain } = setup();
  assert.ok(!plain.names.includes('workbench_knowledge_banks'));
  const asked = [];
  const qa = { listBanks: async () => [{ id: 'bank1', name: '问答', docs: 2, chunks: 3 }],
    ask: async (id, question, options) => { asked.push([id, question, options]); return { answer: '答案', model: 'm', sources: [{ n: 1, docName: 'doc' }] }; } };
  const toolkit = createSessionTools({ getStore: async () => store, getQa: async () => qa });
  assert.equal(toolkit.tools.length, 27);
  const list = await toolkit.gateway.execute({ action: 'list', query: 'knowledge' });
  assert.deepEqual(list.tools.map((t) => [t.name, t.group]).sort(), [['workbench_knowledge_ask', 'qa'], ['workbench_knowledge_banks', 'qa']]);
  assert.deepEqual(await toolkit.tools.find((t) => t.name === 'workbench_knowledge_banks').execute({}), { banks: [{ id: 'bank1', name: '问答', docs: 2, chunks: 3 }] });
  const answer = await toolkit.tools.find((t) => t.name === 'workbench_knowledge_ask').execute({ bank: '问答', question: '问', topK: 4 });
  assert.equal(answer.answer, '答案');
  assert.deepEqual(asked, [['bank1', '问', { topK: 4 }]]);

  const up = toolkit.tools.find((t) => t.name === 'workbench_stakeholders_update');
  const first = await up.execute({ text: '- 甲' });
  assert.equal(first.updated, false);
  const second = await up.execute({ text: '- 乙' });
  assert.equal(second.updated, true);
  assert.equal(store.snapshot().notes.find((n) => n.category === 'stakeholders').body, '- 乙');
});

test('recycle bin list/restore and workflow listing cover previously unreachable store features', async () => {
  const { store, toolkit } = setup();
  const note = await store.createNote({ title: '待删笔记', body: '正文' });
  await store.deleteNote(note.id, note.revision);
  const listed = await toolkit.tools.find((t) => t.name === 'workbench_trash').execute({ action: 'list' });
  assert.equal(listed.counts.note, 1);
  assert.equal(listed.items[0].id, note.id);
  const restored = await toolkit.tools.find((t) => t.name === 'workbench_trash').execute({ action: 'restore', id: note.id });
  assert.equal(restored.type, 'note');
  assert.ok(store.snapshot().notes.some((n) => n.id === note.id));

  assert.ok(!toolkit.names.includes('workbench_image_workflow_list'));
  const full = createSessionTools({ getStore: async () => store,
    listImageWorkflows: async (provider) => provider === 'local' ? [{ id: 'custom-a', name: 'A', note: '', defaultNegative: '', steps: 12, edit: { positive: ['1', 'text'], seed: ['2', 'seed'] }, inlineGraph: { x: 1 } }] : [] });
  const tool = full.tools.find((t) => t.name === 'workbench_image_workflow_list');
  assert.ok(tool);
  const rows = await tool.execute({ provider: 'local' });
  assert.deepEqual(rows.workflows, [{ provider: 'local', id: 'custom-a', name: 'A', note: '', defaultNegative: '', steps: 12, bindings: { positive: ['1', 'text'], seed: ['2', 'seed'] } }]);
  assert.equal((await tool.execute({})).workflows.length, 1);
});

test('wiki tools join the workbench_tools catalog and share its mask', async () => {
  const wikiTools = [
    { name: 'workbench_wiki_history', summary: '查看修订历史或读取旧版本' },
    { name: 'workbench_wiki_revert', summary: '回退到指定版本' },
  ];
  const toolkit = createSessionTools({ getStore: async () => null, wikiTools });
  assert.equal(toolkit.tools.length, 25);
  assert.equal(toolkit.names.length, 27);
  const overview = await toolkit.gateway.execute({ action: 'list' });
  assert.equal(overview.groups.find((g) => g.group === 'wiki').count, 2);
  const group = await toolkit.gateway.execute({ action: 'list', group: 'wiki' });
  assert.deepEqual(group.tools.map((t) => t.name).sort(), ['workbench_wiki_history', 'workbench_wiki_revert']);
  assert.ok(group.tools.every((t) => t.group === 'wiki' && t.loaded === false));
  let mask = null;
  const agent = { ctx: { tools: { restrict(filter) { mask = filter; return () => { mask = null; }; } } } };
  toolkit.attach(agent);
  assert.ok(mask.deny.includes('workbench_wiki_history'));
  await toolkit.gateway.execute({ action: 'load', names: ['workbench_wiki_history'] }, { agent });
  assert.equal(mask.deny.includes('workbench_wiki_history'), false);
  assert.equal(mask.deny.includes('workbench_wiki_revert'), true);
  const after = await toolkit.gateway.execute({ action: 'list', group: 'wiki' }, { agent });
  assert.equal(after.tools.find((t) => t.name === 'workbench_wiki_history').loaded, true);
  assert.equal(after.loaded.includes('workbench_wiki_history'), true);
  await toolkit.gateway.execute({ action: 'unload' }, { agent });
  assert.ok(mask.deny.includes('workbench_wiki_history'));
  assert.deepEqual((await toolkit.gateway.execute({ action: 'list' })).loaded, []);
});
