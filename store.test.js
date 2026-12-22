import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkbench, WorkbenchError } from './store.js';
import { collectContext, validateSuggestion, createAiService, applyOutlineOps, toggleDailyTodo, insertSubtask, deleteDailyLine, projectContextOf, rewriteDailyLineText, splitPoints, stakeOutlineScope } from './ai.js';

function memoryDomain() {
  const map = { notes:new Map(), tasks:new Map(), projects:new Map(), project_branches:new Map(), project_entries:new Map() };
  return { table(name) { const rows=map[name]; return {
    get:(id)=>rows.get(id), entries:()=>rows.entries(),
    async put(id,record) { rows.set(id,record); },
    async update(id,fn) { const value=fn(rows.get(id)); rows.set(id,value); return value; },
  }; } };
}
const make = () => createWorkbench(memoryDomain());
const rejectsCode = (promise, code) => assert.rejects(promise, (error) => error instanceof WorkbenchError && error.code === code);

async function withModel(run) {
  const oldFetch = globalThis.fetch;
  let output = { action: 'answer', message: 'ok' }; const requests = [];
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return { ok: true, async json() { return { choices: [{ message: { content: JSON.stringify(output) } }] }; } };
  };
  const store = make();
  const ai = createAiService({ workbench: store, credentials: { async resolve() { return { value: 'test' }; } } });
  let counter = 0;
  try { await run({ store, ai, requests, set: (value) => { output = value; },
    ask: (options, question = '请调整这一处') => ai.ask(question, `abcdef00-0000-0000-0000-${String(++counter).padStart(12, '0')}`, options) });
  } finally { globalThis.fetch = oldFetch; }
}

test('Daily line model sees only the selected line; approval preserves every other byte and CRLF', async () => {
  await withModel(async ({ store, ai, requests, set, ask }) => {
    const original = 'secret first  \r\n  chosen\r\nsecret last\n\r\n';
    const note = await store.createNote({kind:'daily',date:'2020-02-20',body:original});
    await store.createNote({title:'请调整这一处',body:'unrelated secret'});
    const options = {surface:'daily',noteId:note.id,date:note.date,
      selection:{noteId:note.id,revision:1,lineIndex:1,text:'  chosen'}};
    set({action:'update_daily_line',text:'',id:'malicious-other-id'});
    const result = await ask(options);
    const context = JSON.parse(requests[0].messages[1].content).context;
    assert.deepEqual(context, {notes:[],tasks:[],selection:options.selection});
    assert.ok(!JSON.stringify(requests[0]).includes('secret'));
    assert.equal(store.getNote(note.id).body,original);
    assert.equal(result.suggestion.action,'update_note');
    assert.equal(result.suggestion.kind,'daily-line');
    assert.equal(result.suggestion.lineIndex,1);
    assert.equal(result.suggestion.lineBefore,'  chosen');
    assert.equal(result.suggestion.lineAfter,'');
    assert.deepEqual(result.suggestion.patch,{body:'secret first  \r\n\r\nsecret last\n\r\n'});
    await ai.approve(result.approvalNonce,1);
    assert.equal(store.getNote(note.id).body,'secret first  \r\n\r\nsecret last\n\r\n');
  });
});

test('under a selection, create_task lands as a child instead of a parallel line', async () => {
  await withModel(async ({ store, set, ask }) => {
    const note = await store.createNote({kind:'daily',date:'2020-02-20',body:'- [ ] 体检\n- [ ] 别的'});
    set({action:'create_task',title:'跟着选中行走'});
    const result = await ask({surface:'daily',noteId:note.id,date:note.date,
      selection:{noteId:note.id,revision:1,lineIndex:0,text:'- [ ] 体检'}}, '体检 跟着选中行走');
    assert.equal(result.created.title,'- [ ] 跟着选中行走');
    assert.equal(store.getNote(note.id).body,'- [ ] 体检\n    - [ ] 跟着选中行走\n- [ ] 别的');
  });
});

test('Daily selection rejects all other model writes, multiline output and forged or stale selection', async () => {
  await withModel(async ({store,requests,set,ask}) => {
    const note = await store.createNote({kind:'daily',date:'2020-02-20',body:'a\r\nb'});
    const options = {surface:'daily',noteId:note.id,date:note.date,
      selection:{noteId:note.id,revision:1,lineIndex:0,text:'a'}};
    for (const action of ['create_note','update_note','delete_note','update_task','delete_task']) {
      set({action,title:'evil',id:note.id,patch:{body:'evil'},text:'evil'});
      await assert.rejects(ask(options),/只能修改选中的单行/);
    }
    // 干系人改动属于干系人页，报的是那条范围错误，同样不写数据。
    set({action:'update_stakeholders',title:'evil',id:note.id,patch:{body:'evil'},text:'evil'});
    await assert.rejects(ask(options),/干系人页/);
    for (const text of ['x\ny','x\ry','x\u2028y',null]) {
      set({action:'update_daily_line',text});
      await assert.rejects(ask(options),/只能修改选中的单行/);
    }
    const calls = requests.length;
    for (const patch of [{revision:2},{noteId:'other'},{lineIndex:-1},{lineIndex:99},{lineIndex:0.5},{text:'forged'}]) {
      await assert.rejects(ask({...options,selection:{...options.selection,...patch}}),/请求的行选择/);
    }
    await assert.rejects(ask({...options,date:'2020-02-21'}),/不匹配/);
    assert.equal(requests.length,calls);
    assert.equal(store.snapshot().tasks.length,0);
    assert.equal(store.getNote(note.id).body,'a\r\nb');
    set({action:'answer',message:'只回答'});
    assert.equal((await ask(options)).suggestion,null);
  });
});

test('rewriting a child line keeps its indentation and marker', async () => {
  await withModel(async ({ store, ai, set, ask }) => {
    const body='- [ ] 父任务\n    - [i] 晚饭后不要吃东西';
    const note=await store.createNote({kind:'daily',date:'2020-02-20',body});
    set({action:'update_daily_line',text:'晚饭后不要吃东西，喝够水'});
    const result=await ask({surface:'daily',noteId:note.id,date:note.date,
      selection:{noteId:note.id,revision:1,lineIndex:1,text:'    - [i] 晚饭后不要吃东西'}});
    assert.equal(result.suggestion.lineAfter,'    - [i] 晚饭后不要吃东西，喝够水');
    await ai.approve(result.approvalNonce,1);
    assert.equal(store.getNote(note.id).body,'- [ ] 父任务\n    - [i] 晚饭后不要吃东西，喝够水');
  });
});

test('Daily line approval detects changes made after preview', async () => {
  await withModel(async ({store,ai,set,ask}) => {
    const note = await store.createNote({kind:'daily',date:'2020-02-20',body:'a\nb'});
    set({action:'update_daily_line',text:'new'});
    const result = await ask({surface:'daily',noteId:note.id,date:note.date,
      selection:{noteId:note.id,revision:1,lineIndex:1,text:'b'}});
    await store.updateNote(note.id,1,{body:'concurrent\nb'});
    await rejectsCode(ai.approve(result.approvalNonce,1),'conflict');
    assert.equal(store.getNote(note.id).body,'concurrent\nb');
  });
});

test('Daily no-selection context is exact and cannot update any other note or field', async () => {
  await withModel(async ({store,ai,requests,set,ask}) => {
    const note = await store.createNote({kind:'daily',date:'2020-02-20',body:'z'.repeat(4000)});
    const other = await store.createNote({title:'请调整这一处',body:'secret'});
    const options = {surface:'daily',noteId:note.id,date:note.date,selection:null};
    set({action:'update_note',id:note.id,patch:{body:'new daily'}});
    const result = await ask(options);
    assert.equal(JSON.parse(requests[0].messages[1].content).context.notes[0].body,note.body);
    assert.ok(!JSON.stringify(requests[0]).includes('secret'));
    await ai.approve(result.approvalNonce,1);
    assert.equal(store.getNote(note.id).body,'new daily');
    for (const output of [{action:'update_note',id:other.id,patch:{body:'evil'}},
      {action:'update_note',id:note.id,patch:{title:'evil'}}, {action:'delete_note',id:note.id},
      {action:'create_note',title:'evil',body:'evil'}]) {
      set(output); await assert.rejects(ask(options),/只能修改当前 Daily/);
    }
    assert.equal(store.getNote(other.id).body,'secret');
  });
});

test('Daily create_note maps missing current date to Daily with body, not arbitrary note', async () => {
  await withModel(async ({store,set,ask}) => {
    set({action:'create_note',title:'arbitrary',category:'stakeholders',body:'daily text'});
    const result = await ask({surface:'daily',date:'2020-02-20',noteId:null,selection:null});
    const [note] = store.snapshot().notes;
    assert.equal(result.created.surface,'daily');
    assert.equal(note.kind,'daily');
    assert.equal(note.date,'2020-02-20');
    assert.equal(note.body,'daily text');
    assert.equal(note.title,'2020-02-20');
  });
});

test('Daily missing-note AI creation never overwrites a concurrently created Daily', async () => {
  await withModel(async ({store,set,ask}) => {
    set({action:'create_note',title:'ignored',body:'model body'});
    const modelFetch = globalThis.fetch;
    globalThis.fetch = async (...args) => {
      await store.createNote({kind:'daily',date:'2020-02-20',body:'concurrent body'});
      return modelFetch(...args);
    };
    await ask({surface:'daily',date:'2020-02-20',selection:null});
    assert.equal(store.snapshot().notes.length,1);
    assert.equal(store.snapshot().notes[0].body,'concurrent body');
    assert.equal(store.snapshot().notes[0].revision,1);
  });
});

test('Daily is idempotent; task has one owner and multiple start dates', async () => {
  const store=make();
  const note=await store.createNote({kind:'daily',date:'2026-11-23'});
  assert.equal((await store.createNote({kind:'daily',date:'2026-11-23'})).id,note.id);
  const task=await store.createTask({noteId:note.id,title:'开会',dates:['2026-11-24','2026-11-23','2026-11-24']});
  assert.deepEqual(task.dates,['2026-11-23','2026-11-24']);
  assert.equal(store.snapshot().tasks[0].noteId,note.id);
  assert.equal((await store.updateTask(task.id,1,{status:'done'})).status,'done');
  await rejectsCode(store.updateTask(task.id,1,{title:'旧的修改'}),'conflict');
  assert.equal(store.snapshot().tasks.length,1);
});

test('concurrent Daily create uses one record', async () => {
  const store=make();
  const [first,second]=await Promise.all([store.createNote({kind:'daily',date:'2026-11-23'}),store.createNote({kind:'daily',date:'2026-11-23'})]);
  assert.equal(first.id,second.id);
  assert.equal(store.snapshot().notes.length,1);
});

test('cross-table operations serialize note deletion before task creation', async () => {
  const store=make(); const note=await store.createNote({title:'任务来源'});
  const [removed, outcome]=await Promise.allSettled([store.deleteNote(note.id,1),store.createTask({noteId:note.id,title:'晚来的任务'})]);
  assert.equal(removed.status,'fulfilled');
  assert.equal(outcome.status,'rejected');
  assert.equal(store.snapshot().tasks.length,0);
});

test('deleted notes and tasks are recoverable, conflicts fail closed', async () => {
  const store=make();
  const note=await store.createNote({title:'需求',body:'正文'});
  const task=await store.createTask({noteId:note.id,title:'第一步'});
  await store.deleteNote(note.id,1);
  assert.equal(store.snapshot().notes.length,0);
  assert.equal(store.trash().notes.length,1);
  await rejectsCode(store.restoreNote(note.id,1),'conflict');
  await store.restoreNote(note.id,2);
  await store.deleteTask(task.id,1);
  assert.equal(store.snapshot().tasks.length,0);
  await store.restoreTask(task.id,2);
  assert.equal(store.snapshot().tasks.length,1);
});

test('invalid dates and unauthorized fields do not change data', async () => {
  const store=make();const note=await store.createNote({title:'项目'});
  await rejectsCode(store.createTask({noteId:note.id,title:'a',dates:['2026-02-30']}),'bad-date');
  await rejectsCode(store.updateNote(note.id,1,{id:'injected'}),'bad-patch');
  assert.equal(store.getNote(note.id).revision,1);
});

test('AI suggestion must name an actual retrieved record', async () => {
  const store=make(); const note=await store.createNote({title:'采购',body:'三台电脑'});
  const snap=store.snapshot(); const context=collectContext(snap,'采购');
  assert.equal(context.notes[0].id,note.id);
  assert.equal(validateSuggestion({message:'建议更新',action:'update_note',id:note.id,patch:{title:'采购电脑'}},snap,context).suggestion.revision,1);
  assert.throws(()=>validateSuggestion({action:'delete_note',id:'not-read'},snap,context),/未出现在/);
  assert.throws(()=>validateSuggestion({action:'update_note',id:note.id,patch:{id:'tamper'}},snap,context),/不可用字段/);
});


test('AI create_task creates a note and puts the task inside it, unscheduled', async () => {
  const store=make(); const oldFetch=globalThis.fetch;
  globalThis.fetch=async()=>({ok:true,async json(){return {choices:[{message:{content:JSON.stringify({message:'已添加',action:'create_task',title:'商家入口增加交互',dates:['2026-11-24']})}}]};}});
  try {
    const ai=createAiService({workbench:store,credentials:{async resolve(){return {value:'test-token'};}}});
    const result=await ai.ask('新增任务：商家入口增加交互','b0123456-1234-1234-1234-123456789abc',{surface:'other'});
    assert.equal(result.created.kind,'task');
    const snap=store.snapshot();
    assert.equal(snap.notes.length,1);
    assert.equal(snap.notes[0].kind,'note');
    assert.equal(snap.notes[0].title,'商家入口增加交互');
    assert.equal(snap.tasks.length,1);
    assert.equal(snap.tasks[0].noteId,snap.notes[0].id);
    assert.equal(result.created.noteTitle,'商家入口增加交互');
  } finally { globalThis.fetch=oldFetch; }
});

test('AI create_task without dates stays unscheduled', async () => {
  const store=make(); const oldFetch=globalThis.fetch;
  globalThis.fetch=async()=>({ok:true,async json(){return {choices:[{message:{content:JSON.stringify({message:'已添加',action:'create_task',title:'写周报'})}}]};}});
  try {
    const ai=createAiService({workbench:store,credentials:{async resolve(){return {value:'t'};}}});
    await ai.ask('新增任务 写周报','e0123456-1234-1234-1234-123456789abc',{surface:'notes',noteId:'missing'});
    assert.deepEqual(store.snapshot().tasks[0].dates,[]);
  } finally { globalThis.fetch=oldFetch; }
});


test('AI create_task on daily surface appends a todo line to the selected date, not today', async () => {
  const store=make(); const oldFetch=globalThis.fetch;
  globalThis.fetch=async()=>({ok:true,async json(){return {choices:[{message:{content:JSON.stringify({message:'已添加',action:'create_task',title:'商家入口增加交互'})}}]};}});
  try {
    const ai=createAiService({workbench:store,credentials:{async resolve(){return {value:'t'};}}});
    const result=await ai.ask('新增任务 商家入口增加交互','f0123456-1234-1234-1234-123456789abc',{surface:'daily',date:'2020-02-20',selection:null});
    assert.equal(result.created.surface,'daily');
    assert.equal(result.created.kind,'daily-line');
    const snap=store.snapshot();
    const daily=snap.notes.find((n)=>n.kind==='daily');
    assert.ok(daily);
    assert.equal(daily.date,'2020-02-20');
    assert.equal(daily.body,'- [ ] 商家入口增加交互');
    assert.equal(snap.tasks.length,0);
  } finally { globalThis.fetch=oldFetch; }
});

test('Daily todo line carries time, date link, assignee, requester and note', async () => {
  await withModel(async ({ store, set, ask }) => {
    const note = await store.createNote({kind:'daily',date:'2020-02-20',body:'既有第一行\r\n既有第二行'});
    set({action:'add_daily_line',message:'已添加',text:'交接排班表',time:'16:00',
      date:'2020-02-20',assignee:'雪砚',from:'猫本',note:'已同步飞书'});
    const result = await ask({surface:'daily',noteId:note.id,date:note.date,selection:null}, '今天 16:00 交接排班表，雪砚做，猫本提的');
    const expected = '- [ ] 16:00 交接排班表 [[2020-02-20]] @雪砚 from猫本 //已同步飞书';
    assert.equal(result.created.title,expected);
    assert.equal(store.getNote(note.id).body,`既有第一行\r\n既有第二行\r\n${expected}`);
    assert.equal(store.snapshot().tasks.length,0);
  });
});

test('a task without a spoken date gets no [[date]] link', async () => {
  await withModel(async ({ store, set, ask }) => {
    const note = await store.createNote({kind:'daily',date:'2020-02-20',body:''});
    set({action:'add_daily_line',text:'交接排班表',date:'2020-02-20'});
    const result = await ask({surface:'daily',noteId:note.id,date:note.date,selection:null}, '新增任务 交接排班表');
    assert.equal(result.created.title,'- [ ] 交接排班表');
    assert.equal(store.getNote(note.id).body,'- [ ] 交接排班表');
    set({action:'add_daily_line',text:'交接口径',date:'2020-02-21'});
    const next = await ask({surface:'daily',noteId:note.id,date:note.date,selection:null}, '明天 交接口径');
    assert.equal(next.created.title,'- [ ] 交接口径 [[2020-02-21]]');
  });
});

test('a [[date]] typed inside the task text becomes the link; note links stay', async () => {
  await withModel(async ({ store, set, ask }) => {
    const note = await store.createNote({kind:'daily',date:'2020-02-20',body:''});
    set({action:'add_daily_line',text:'09:00 去体检 [[2020-02-27]]'});
    const first = await ask({surface:'daily',noteId:note.id,date:note.date,selection:null}, '09:00 去体检 2020-02-27');
    assert.equal(first.created.title,'- [ ] 09:00 去体检 [[2020-02-27]]');
    set({action:'add_daily_line',text:'看 [[周报]] 的反馈'});
    const second = await ask({surface:'daily',noteId:note.id,date:note.date,selection:null}, '看周报的反馈');
    assert.equal(second.created.title,'- [ ] 看 [[周报]] 的反馈');
  });
});

test('a reminder line is written without a checkbox', async () => {
  await withModel(async ({ store, set, ask }) => {
    const note = await store.createNote({kind:'daily',date:'2020-02-20',body:'- [ ] 已有任务'});
    set({action:'add_daily_reminder',text:'晚饭后不要吃东西',date:'2020-02-27'});
    const result = await ask({surface:'daily',noteId:note.id,date:note.date,selection:null}, '周四提醒我晚饭后不要吃东西');
    assert.equal(result.created.title,'- [i] 晚饭后不要吃东西 [[2020-02-27]]');
    assert.equal(store.getNote(note.id).body,'- [ ] 已有任务\n- [i] 晚饭后不要吃东西 [[2020-02-27]]');
    set({action:'add_daily_reminder',text:'多喝水'});
    const plain = await ask({surface:'daily',noteId:note.id,date:note.date,selection:null}, '记个提醒 多喝水');
    assert.equal(plain.created.title,'- [i] 多喝水');
  });
});

test('a subtask is indented under the selected line and its existing children', async () => {
  await withModel(async ({ store, set, ask }) => {
    const note = await store.createNote({kind:'daily',date:'2020-02-20',body:'- [ ] 父任务\n    - [ ] 已有子项\n- [ ] 别的'});
    set({action:'add_daily_subtask',text:'新子任务'});
    const result = await ask({surface:'daily',noteId:note.id,date:note.date,
      selection:{noteId:note.id,revision:1,lineIndex:0,text:'- [ ] 父任务'}});
    assert.equal(result.created.title,'- [ ] 新子任务');
    assert.equal(store.getNote(note.id).body,'- [ ] 父任务\n    - [ ] 已有子项\n    - [ ] 新子任务\n- [ ] 别的');
  });
});

test('a reminder added while a line is selected becomes its indented child', async () => {
  await withModel(async ({ store, set, ask }) => {
    const note = await store.createNote({kind:'daily',date:'2020-02-20',body:'- [ ] 体检\n- [ ] 别的'});
    set({action:'add_daily_reminder',text:'晚饭后不要吃东西',date:'2020-02-27'});
    const result = await ask({surface:'daily',noteId:note.id,date:note.date,
      selection:{noteId:note.id,revision:1,lineIndex:0,text:'- [ ] 体检'}}, '在周四展示提醒，晚饭后不要吃东西');
    assert.equal(result.created.title,'- [i] 晚饭后不要吃东西 [[2020-02-27]]');
    assert.equal(store.getNote(note.id).body,'- [ ] 体检\n    - [i] 晚饭后不要吃东西 [[2020-02-27]]\n- [ ] 别的');
  });
});

test('deleting a line also removes its children and keeps the rest intact',()=>{
  const body='- [ ] A\r\n    - [i] 子信息\r\n    - [ ] 子任务\r\n- [ ] B';
  assert.equal(deleteDailyLine(body,0),'- [ ] B');
  assert.equal(deleteDailyLine(body,1),'- [ ] A\r\n    - [ ] 子任务\r\n- [ ] B');
  assert.equal(deleteDailyLine('- [ ] A\n- [ ] B',1),'- [ ] A');
  assert.throws(()=>deleteDailyLine(body,9),/行号无效/);
});

test('subtask insertion keeps CRLF, handles the last line and rejects bad indexes',()=>{
  assert.equal(insertSubtask('- [ ] A\r\n- [ ] B',1,'- [ ] C'),'- [ ] A\r\n- [ ] B\r\n    - [ ] C');
  assert.equal(insertSubtask('- [ ] A',0,'- [ ] C'),'- [ ] A\n    - [ ] C');
  assert.throws(()=>insertSubtask('- [ ] A',5,'- [ ] C'),/行号无效/);
});

test('Daily todo line validates time, date, names and notes before writing', async () => {
  await withModel(async ({ store, set, ask }) => {
    await store.createNote({kind:'daily',date:'2020-02-20',body:'body'});
    const options = {surface:'daily',noteId:store.snapshot().notes[0].id,date:'2020-02-20',selection:null};
    for (const [entry, pattern] of [[{time:'25:00'},/时间无效/],[{date:'2021-02-30'},/日期无效/],
      [{assignee:'雪 砚'},/完成人无效/],[{from:'猫本\nx'},/需求方无效/],[{note:'a\nb'},/备注无效/],[{text:''},/有效待办/]]) {
      set({action:'add_daily_line',text:'交接',...entry});
      await assert.rejects(ask(options,'明天 交接'),pattern);
    }
    assert.equal(store.snapshot().notes[0].body,'body');
  });
});

test('clicking a checkbox toggles only that line and keeps CRLF',()=>{
  const body='- [ ] 16:00 交接 [[2020-02-20]] @雪砚\r\n- [x] 已写周报\r\n普通行';
  assert.equal(toggleDailyTodo(body,0,true),'- [x] 16:00 交接 [[2020-02-20]] @雪砚\r\n- [x] 已写周报\r\n普通行');
  assert.equal(toggleDailyTodo(body,1,false),'- [ ] 16:00 交接 [[2020-02-20]] @雪砚\r\n- [ ] 已写周报\r\n普通行');
  assert.throws(()=>toggleDailyTodo(body,2,true),/不是待办/);
  assert.throws(()=>toggleDailyTodo(body,9,true),/行号无效/);
  assert.throws(()=>toggleDailyTodo(body,-1,true),/行号无效/);
});

test('Daily completion toggles the matched line, appends the note and stays revision bound', async () => {
  await withModel(async ({ store, ai, set, ask }) => {
    const note = await store.createNote({kind:'daily',date:'2020-02-20',body:'- [ ] 写周报\n- [ ] 交排班表'});
    set({action:'complete_daily_line',match:'写周报',note:'已同步'});
    const result = await ask({surface:'daily',noteId:note.id,date:note.date,selection:null});
    assert.equal(result.suggestion.kind,'daily-line');
    assert.equal(result.suggestion.lineAfter,'- [x] 写周报 //已同步');
    assert.equal(store.getNote(note.id).body,'- [ ] 写周报\n- [ ] 交排班表');
    await ai.approve(result.approvalNonce,1);
    assert.equal(store.getNote(note.id).body,'- [x] 写周报 //已同步\n- [ ] 交排班表');
  });
});

test('Daily todo line normalizes clock and strips model-supplied furniture', async () => {
  await withModel(async ({ store, set, ask }) => {
    const note = await store.createNote({kind:'daily',date:'2020-02-20',body:''});
    set({action:'add_daily_line',text:'- [ ] [[2020-02-20]] 交接排班表',time:'9:00',date:'2020-02-20'});
    const result = await ask({surface:'daily',noteId:note.id,date:note.date,selection:null}, '今天 9:00 交接排班表');
    assert.equal(result.created.title,'- [ ] 09:00 交接排班表 [[2020-02-20]]');
    assert.equal(store.getNote(note.id).body,'- [ ] 09:00 交接排班表 [[2020-02-20]]');
  });
});

test('a change request answered with plain text is retried into an indented reminder', async () => {
  const store=make(); const oldFetch=globalThis.fetch; let call=0;
  globalThis.fetch=async()=>{ call+=1;
    const out = call===1 ? {action:'answer',message:'好的'}
      : {action:'add_daily_reminder',text:'晚饭后不要吃东西',date:'2020-02-27'};
    return {ok:true,async json(){return {choices:[{message:{content:JSON.stringify(out)}}]};}}; };
  try {
    const note=await store.createNote({kind:'daily',date:'2020-02-20',body:'- [ ] 体检'});
    const ai=createAiService({workbench:store,credentials:{async resolve(){return {value:'t'};}}});
    const result=await ai.ask('在周四展示提醒，晚饭后不要吃东西','ab012345-1234-1234-1234-123456789abc',
      {surface:'daily',noteId:note.id,date:note.date,selection:{noteId:note.id,revision:1,lineIndex:0,text:'- [ ] 体检'}});
    assert.equal(call,2);
    assert.equal(result.created.title,'- [i] 晚饭后不要吃东西 [[2020-02-27]]');
    assert.equal(store.getNote(note.id).body,'- [ ] 体检\n    - [i] 晚饭后不要吃东西 [[2020-02-27]]');
  } finally { globalThis.fetch=oldFetch; }
});

test('A task linked to another day can be completed from that day', async () => {
  await withModel(async ({ store, ai, set, ask }) => {
    const earlier = await store.createNote({kind:'daily',date:'2020-02-18',body:'- [ ] 16:00 交接 [[2020-02-20]]'});
    set({action:'complete_daily_line',match:'交接',note:'已同步'});
    const result = await ask({surface:'daily',date:'2020-02-20',noteId:null,selection:null});
    assert.equal(result.suggestion.id,earlier.id);
    assert.equal(result.suggestion.lineAfter,'- [x] 16:00 交接 [[2020-02-20]] //已同步');
    await ai.approve(result.approvalNonce,1);
    assert.equal(store.getNote(earlier.id).body,'- [x] 16:00 交接 [[2020-02-20]] //已同步');
  });
});

test('Daily completion refuses ambiguous, missing, already-done and non-todo lines', async () => {
  await withModel(async ({ store, set, ask }) => {
    const note = await store.createNote({kind:'daily',date:'2020-02-20',
      body:'- [ ] 写周报\n- [x] 写周报初稿\n普通行 写周报'});
    const options = {surface:'daily',noteId:note.id,date:note.date,selection:null};
    set({action:'complete_daily_line',match:'写周报'});
    await assert.rejects(ask(options),/多行/);
    set({action:'complete_daily_line',match:'不存在'});
    await assert.rejects(ask(options),/未找到/);
    set({action:'complete_daily_line',match:'写周报初稿'});
    await assert.rejects(ask(options),/已经完成/);
    set({action:'complete_daily_line',match:'普通行'});
    await assert.rejects(ask(options),/不是待办/);
    assert.equal(store.getNote(note.id).body,'- [ ] 写周报\n- [x] 写周报初稿\n普通行 写周报');
  });
});

test('Todo line actions are refused outside the Daily page', async () => {
  await withModel(async ({ set, ask }) => {
    for (const action of ['add_daily_line','complete_daily_line']) {
      set({action,text:'交接',match:'交接'});
      await assert.rejects(ask({surface:'notes',noteId:null}),/仅限 Daily/);
    }
  });
});

test('AI create_task on notes surface attaches to the open note', async () => {
  const store=make(); const note=await store.createNote({title:'商家入口'});
  const oldFetch=globalThis.fetch; globalThis.fetch=async()=>({ok:true,async json(){return {choices:[{message:{content:JSON.stringify({message:'已添加',action:'create_task',title:'补工单页'})}}]};}});
  try {
    const ai=createAiService({workbench:store,credentials:{async resolve(){return {value:'t'};}}});
    const result=await ai.ask('加个任务 补工单页','a2123456-1234-1234-1234-123456789abc',{surface:'notes',noteId:note.id});
    assert.equal(result.created.noteId,note.id);
    assert.deepEqual(store.snapshot().tasks[0].dates,[]);
  } finally { globalThis.fetch=oldFetch; }
});

test('AI create_note adds a note and rejects empty titles', async () => {
  const store=make(); const oldFetch=globalThis.fetch;
  try {
    globalThis.fetch=async()=>({ok:true,async json(){return {choices:[{message:{content:JSON.stringify({message:'已添加',action:'create_note',title:'商家入口调研',body:'咨询入口 + 工单'})}}]};}});
    const ai=createAiService({workbench:store,credentials:{async resolve(){return {value:'test-token'};}}});
    const result=await ai.ask('记一条笔记：商家入口调研','c0123456-1234-1234-1234-123456789abc');
    assert.equal(result.created.kind,'note');
    assert.equal(store.snapshot().notes.length,1);
    globalThis.fetch=async()=>({ok:true,async json(){return {choices:[{message:{content:JSON.stringify({message:'x',action:'create_task',title:'  '})}}]};}});
    await assert.rejects(ai.ask('新增任务','d0123456-1234-1234-1234-123456789abc'),/标题/);
  } finally { globalThis.fetch=oldFetch; }
});


test('AI stakeholder edit is proposed then applied on approval', async () => {
  const store=make(); await store.createNote({ title:'干系人', category:'stakeholders', body:'- 国际物流：生姜' });
  const oldFetch=globalThis.fetch;
  globalThis.fetch=async()=>({ok:true,async json(){return {choices:[{message:{content:JSON.stringify({message:'已调整',action:'update_stakeholders',text:'- 国际物流：生姜\n    - 商家入口：雪砚'})}}]};}});
  try {
    const ai=createAiService({workbench:store,credentials:{async resolve(){return {value:'t'};}}});
    const result=await ai.ask('在国际物流下加商家入口，雪砚负责','a3123456-1234-1234-1234-123456789abc',{surface:'stakeholders'});
    assert.equal(result.suggestion.action,'update_stakeholders');
    assert.equal(store.snapshot().notes[0].body,'- 国际物流：生姜');
    await ai.approve(result.approvalNonce, result.suggestion.revision);
    assert.equal(store.snapshot().notes[0].body,'- 国际物流：生姜\n    - 商家入口：雪砚');
  } finally { globalThis.fetch=oldFetch; }
});


test('AI parses fenced stakeholder JSON and reports truncation', async () => {
  const store=make(); await store.createNote({ title:'干系人', category:'stakeholders', body:'- A：甲' });
  const oldFetch=globalThis.fetch;
  try {
    const payload=JSON.stringify({action:'update_stakeholders',message:'ok',text:'- A：甲\n    - 乙'});
    globalThis.fetch=async()=>({ok:true,async json(){return {choices:[{finish_reason:'stop',message:{content:'```json\n'+payload+'\n```'}}]};}});
    const ai=createAiService({workbench:store,credentials:{async resolve(){return {value:'t'};}}});
    const result=await ai.ask('加乙','b3123456-1234-1234-1234-123456789abc',{surface:'stakeholders'});
    assert.equal(result.suggestion.action,'update_stakeholders');
    assert.match(result.suggestion.text,/乙/);
    globalThis.fetch=async()=>({ok:true,async json(){return {choices:[{finish_reason:'length',message:{content:'{"action":"update_stakeholders"'}}]};}});
    await assert.rejects(ai.ask('再加丙','c3123456-1234-1234-1234-123456789abc',{surface:'stakeholders'}),/截断/);
  } finally { globalThis.fetch=oldFetch; }
});

test('stakeholder fast path sends one outline copy, thinking off and a capped budget', async () => {
  await withModel(async ({ store, requests, set, ask }) => {
    const body = '- 国际物流：生姜\n    - 协议：文无\n' + '- 空组\n'.repeat(20);
    await store.createNote({ title:'干系人', category:'stakeholders', body });
    set({ action:'update_stakeholders', message:'已加', ops:[{ op:'add', parent:'国际物流', text:'商家入口：雪砚' }] });
    const result = await ask({ surface:'stakeholders' }, '在国际物流下加商家入口');
    assert.equal(result.suggestion.kind, 'stakeholders');
    const req = requests[0];
    assert.deepEqual(req.chat_template_kwargs, { enable_thinking: false });
    assert.ok(req.max_tokens < 16000, 'fast mode should not use the thinking budget');
    assert.ok(!req.messages[0].content.includes('国际物流：生姜'), 'the outline must not be duplicated inside the system prompt');
    const ctx = JSON.parse(req.messages[1].content).context;
    assert.match(ctx.stakeholders.text, /国际物流：生姜/);
    assert.ok(!ctx.notes.some((note) => note.title === '干系人'), 'the outline note must not be repeated in context.notes');
  });
});
test('stakeholder prompt scopes the outline to the relevant block (TEMU tech / TEMU non-tech / rest)', () => {
  const tech = ['        - 国际物流：生姜', ...Array.from({ length: 14 }, (_, i) => `        - 技术线业务${i}：甲${i}`)].join('\n');
  const non = ['        - 市场：樱木', ...Array.from({ length: 14 }, (_, i) => `        - 非技术业务${i}：乙${i}`)].join('\n');
  const body = ['- ## TEMU', '    - 技术线：叮当', tech, '    - 非技术线：阿布', non,
    '- ## PDD', '    - 技术线：阿灿', '    - 非技术线：阿布'].join('\n');
  const scoped = stakeOutlineScope(body, '在国际物流下加商家入口');
  assert.equal(scoped.scope, 'partial');
  assert.match(scoped.text, /国际物流：生姜/);
  assert.match(scoped.text, /^- ## TEMU/m);
  assert.ok(!scoped.text.includes('市场：樱木'), 'a question about TEMU tech must not carry the non-tech block');
  assert.ok(!scoped.text.includes('阿灿'));
  // 没有命中任何一块（例如让模型整体重排）就退回整份大纲。
  const all = stakeOutlineScope(body, '帮我整体重排一下');
  assert.equal(all.scope, 'full');
  assert.equal(all.text, body);
});

test('a stakeholder fast-path parse failure retries once with thinking enabled', async () => {
  const oldFetch = globalThis.fetch;
  const store = make();
  await store.createNote({ title:'干系人', category:'stakeholders', body:'- 甲' });
  const ai = createAiService({ workbench: store, credentials: { async resolve() { return { value: 't' }; } } });
  const seen = [];
  globalThis.fetch = async (_url, init) => {
    seen.push(JSON.parse(init.body));
    if (seen.length === 1) return { ok:true, async json() { return { choices: [{ message: { content: 'not json at all' } }] }; } };
    return { ok:true, async json() { return { choices: [{ message: { content: JSON.stringify(
      { message:'已加', action:'update_stakeholders', ops:[{ op:'add', parent:'甲', text:'乙' }] }) } }] }; } };
  };
  try {
    const result = await ai.ask('加乙', 'e1123456-1234-1234-1234-123456789abc', { surface:'stakeholders' });
    assert.equal(seen.length, 2);
    assert.deepEqual(seen[0].chat_template_kwargs, { enable_thinking: false });
    assert.equal(seen[1].chat_template_kwargs, undefined);
    assert.equal(seen[1].max_tokens, 16000);
    assert.equal(result.suggestion.kind, 'stakeholders');
    assert.match(result.suggestion.text, /乙/);
    // A timeout is not retried in thinking mode: that would double the long wait.
    let timeouts = 0;
    globalThis.fetch = async () => { timeouts += 1; const error = new Error('aborted'); error.name = 'TimeoutError'; throw error; };
    await assert.rejects(ai.ask('加丙', 'e2123456-1234-1234-1234-123456789abc', { surface:'stakeholders' }), /超过 120 秒没有返回/);
    assert.equal(timeouts, 1);
  } finally { globalThis.fetch = oldFetch; }
});

test('outline ops edit without rewriting the whole outline', () => {
  const body = '- ## 组A\n    - 甲〔一级〕\n        - 乙〔二级〕\n    - 丙〔一级〕\n';
  let out = applyOutlineOps(body, [{ op:'add', parent:'甲', text:'职责：丁〔三级〕' }]);
  assert.match(out, /^ {8}- 职责：丁〔三级〕$/m);
  out = applyOutlineOps(out, [{ op:'level', match:'乙', level:'三级' }]);
  assert.match(out, /乙〔三级〕/);
  out = applyOutlineOps(out, [{ op:'move', match:'乙', parent:'丙' }]);
  const lines = out.split('\n');
  const bIdx = lines.findIndex((line) => line.includes('乙'));
  assert.equal(lines[bIdx].match(/^ */)[0].length, 8);
  out = applyOutlineOps(out, [{ op:'rename', match:'甲', text:'甲〔顶级〕' }]);
  assert.match(out, /甲〔顶级〕/);
  assert.throws(() => applyOutlineOps(out, [{ op:'add', parent:'不存在', text:'x' }]), /未找到父节点/);
  out = applyOutlineOps(out, [{ op:'remove', match:'丙' }]);
  assert.ok(!out.includes('丙'));
});

test('stakeholder suggestion accepts ops and produces a full outline', () => {
  const snapshot = { notes: [], tasks: [] };
  const context = { stakeholders: { text: '- ## 组A\n    - 甲\n', revision: 3 }, notes: [], tasks: [] };
  const result = validateSuggestion({ action:'update_stakeholders', message:'已加丁', ops:[{ op:'add', parent:'甲', text:'丁〔二级〕' }] }, snapshot, context);
  assert.equal(result.suggestion.kind, 'stakeholders');
  assert.match(result.suggestion.text, /丁〔二级〕/);
  assert.match(result.suggestion.before, /甲/);
});

test('AI cannot mutate until approved; approval is one-time and revision bound', async () => {
  const store=make(); const note=await store.createNote({title:'采购',body:'三台电脑'});
  const oldFetch=globalThis.fetch;
  globalThis.fetch=async()=>({ok:true,async json(){return {choices:[{message:{content:JSON.stringify({message:'建议修改',action:'update_note',id:note.id,patch:{body:'两台电脑'}})}}]};}});
  try {
    const ai=createAiService({workbench:store,credentials:{async resolve(){return {value:'test-token'};}}});
    const nonce='a0123456-1234-1234-1234-123456789abc';
    const result=await ai.ask('采购计划修改成两台电脑',nonce);
    assert.equal(result.suggestion.before.body,'三台电脑');
    assert.equal(store.getNote(note.id).body,'三台电脑');
    await assert.rejects(ai.approve(nonce,2),/修订号/);
    await ai.approve(nonce,1);
    assert.equal(store.getNote(note.id).body,'两台电脑');
    await assert.rejects(ai.approve(nonce,1),/过期/);
  } finally { globalThis.fetch=oldFetch; }
});

test('one prompt naming a task and its subtasks lands as an indented tree', async () => {
  await withModel(async ({ store, set, ask }) => {
    const note = await store.createNote({kind:'daily',date:'2020-02-20',body:'- [ ] 已有任务'});
    set({message:'已添加',action:'add_daily_line',text:'面试-示例候选人',subtasks:['预约时间','面试']});
    const result = await ask({surface:'daily',noteId:note.id,date:note.date,selection:null},
      '新增任务 面试-示例候选人，然后新增两个子任务 1)预约时间 2)面试');
    assert.equal(result.created.title,'- [ ] 面试-示例候选人');
    assert.deepEqual(result.created.extraLines,['- [ ] 预约时间','- [ ] 面试']);
    assert.equal(store.getNote(note.id).body,'- [ ] 已有任务\n- [ ] 面试-示例候选人\n    - [ ] 预约时间\n    - [ ] 面试');
  });
});

test('several subtasks under the selected line are written in one request', async () => {
  await withModel(async ({ store, set, ask }) => {
    const note = await store.createNote({kind:'daily',date:'2020-02-20',body:'- [ ] 面试-示例候选人\n- [ ] 别的'});
    set({action:'add_daily_subtask',text:'预约时间',subtasks:[{text:'面试'}]});
    const result = await ask({surface:'daily',noteId:note.id,date:note.date,
      selection:{noteId:note.id,revision:1,lineIndex:0,text:'- [ ] 面试-示例候选人'}}, '新增两个子任务 1)预约时间 2)面试');
    assert.deepEqual(result.created.extraLines,['- [ ] 面试']);
    assert.equal(store.getNote(note.id).body,'- [ ] 面试-示例候选人\n    - [ ] 预约时间\n    - [ ] 面试\n- [ ] 别的');
  });
});

test('subtasks can attach to an existing line named in the request', async () => {
  await withModel(async ({ store, set, ask }) => {
    const note = await store.createNote({kind:'daily',date:'2020-02-20',body:'- [ ] 面试-示例候选人\n- [ ] 别的'});
    set({action:'add_daily_subtask',parent:'面试-示例候选人',text:'预约时间',subtasks:['面试']});
    const result = await ask({surface:'daily',noteId:note.id,date:note.date,selection:null},
      '给面试-示例候选人加两个子任务：预约时间、面试');
    assert.equal(result.created.parentText,'- [ ] 面试-示例候选人');
    assert.equal(store.getNote(note.id).body,'- [ ] 面试-示例候选人\n    - [ ] 预约时间\n    - [ ] 面试\n- [ ] 别的');
  });
});

test('a hand-edited line keeps its indent, marker and every other byte', () => {
  const body = '- [ ] 父\r\n    - [i] 面试评分：3.0 [[2026-12-01]]\r\n- [x] 别的';
  // 去掉行尾日期（本次要修的就是这种手改）。
  assert.equal(rewriteDailyLineText(body, 1, '面试评分：3.0'),
    '- [ ] 父\r\n    - [i] 面试评分：3.0\r\n- [x] 别的');
  // 整行粘进来也只取内容：缩进与标记由原行决定。
  assert.equal(rewriteDailyLineText(body, 2, '  - [ ] 改过的 内容'),
    '- [ ] 父\r\n    - [i] 面试评分：3.0 [[2026-12-01]]\r\n- [x] 改过的 内容');
  // 没标记的普通行照样能改；空内容清空正文。
  assert.equal(rewriteDailyLineText('标题\n- [ ] x', 0, ''), '\n- [ ] x');
  assert.throws(() => rewriteDailyLineText(body, 0, 'a\nb'), /一行只能写一行字/);
  assert.throws(() => rewriteDailyLineText(body, 9, 'x'), /行号无效/);
  assert.throws(() => rewriteDailyLineText(body, 0, 'x'.repeat(401)), /太长/);
});

test('a record squeezed into one line splits at numbering, not at ordinary punctuation', () => {
  assert.deepEqual(splitPoints('面试评分：3.0；1. 沟通；2. 对 AI 懂'),
    { head: '面试评分：3.0', points: ['沟通', '对 AI 懂'] });
  // 没有编号就整段当一行，不当成要点拆开。
  assert.deepEqual(splitPoints('一句话；接着一句。'), { head: '一句话；接着一句。', points: [] });
});

test('interview record written as points lands one line per point and completes the todo', async () => {
  await withModel(async ({ store, set, ask }) => {
    const note = await store.createNote({kind:'daily',date:'2020-02-20',
      body:'- [ ] 面试-示例候选人 [[2020-02-21]] 20:30\n    - [x] 预约时间\n- [ ] 别的'});
    set({action:'add_daily_reminder',text:'面试评分：3.0',
      points:['1. 沟通还可以，表达项目有结构','2. 对 AI、Agent 比较懂','3. 希望继续从事 AI 相关的事'],markDone:true});
    const result = await ask({surface:'daily',noteId:note.id,date:note.date,
      selection:{noteId:note.id,revision:1,lineIndex:0,text:'- [ ] 面试-示例候选人 [[2020-02-21]] 20:30'}},
      '记录面试评分和评价，然后把这条面试待办完成');
    assert.equal(result.created.title,'- [i] 面试评分：3.0');
    assert.deepEqual(result.created.extraLines,['- [i] 沟通还可以，表达项目有结构','- [i] 对 AI、Agent 比较懂','- [i] 希望继续从事 AI 相关的事']);
    assert.equal(result.created.completed,true);
    assert.equal(result.created.completedText,'- [x] 面试-示例候选人 [[2020-02-21]] 20:30');
    assert.equal(store.getNote(note.id).body,[
      '- [x] 面试-示例候选人 [[2020-02-21]] 20:30',
      '    - [x] 预约时间',
      '    - [i] 面试评分：3.0',
      '    - [i] 沟通还可以，表达项目有结构',
      '    - [i] 对 AI、Agent 比较懂',
      '    - [i] 希望继续从事 AI 相关的事',
      '- [ ] 别的'].join('\n'));
  });
});

test('a record the model squeezed into one line is split into one line per point', async () => {
  await withModel(async ({ store, set, ask }) => {
    const note = await store.createNote({kind:'daily',date:'2020-02-20',body:'- [ ] 面试-示例候选人'});
    // 模型常把父行上的日期抄进记录：记录行不该因此多出 [[日期]]，也不该带时间。
    set({action:'add_daily_reminder',date:'2020-02-21',time:'20:30',
      text:'面试评分和评价：3.0；1. 沟通还可以；2. 对 AI 比较懂；3. 希望继续做 AI'});
    const result = await ask({surface:'daily',noteId:note.id,date:note.date,
      selection:{noteId:note.id,revision:1,lineIndex:0,text:'- [ ] 面试-示例候选人'}},'记一条面试评价');
    assert.equal(result.created.title,'- [i] 面试评分和评价：3.0');
    assert.ok(!JSON.stringify(result.created).includes('[[2020-02-21]]'),'记录行不带日期');
    assert.deepEqual(result.created.extraLines,['- [i] 沟通还可以','- [i] 对 AI 比较懂','- [i] 希望继续做 AI']);
    assert.equal(result.created.completed,false);
    assert.equal(store.getNote(note.id).body,[
      '- [ ] 面试-示例候选人',
      '    - [i] 面试评分和评价：3.0',
      '    - [i] 沟通还可以',
      '    - [i] 对 AI 比较懂',
      '    - [i] 希望继续做 AI'].join('\n'));
  });
});

test('without a selection the record names its parent line and completes it', async () => {
  await withModel(async ({ store, set, ask }) => {
    const note = await store.createNote({kind:'daily',date:'2020-02-20',
      body:'- [ ] 面试-孟瑞 [[2020-02-21]]\n- [ ] 别的'});
    set({action:'add_daily_reminder',parent:'面试-孟瑞',text:'面试评分：4.0',
      points:['表达清楚'],markDone:true});
    await ask({surface:'daily',noteId:note.id,date:note.date,selection:null},
      '孟瑞面完了，评分 4.0，表达清楚');
    assert.equal(store.getNote(note.id).body,[
      '- [x] 面试-孟瑞 [[2020-02-21]]',
      '    - [i] 面试评分：4.0',
      '    - [i] 表达清楚',
      '- [ ] 别的'].join('\n'));
  });
});

test('marking a todo done requires a line: no selection needs a parent name', async () => {
  await withModel(async ({ store, set, ask }) => {
    const note = await store.createNote({kind:'daily',date:'2020-02-20',body:'- [ ] 面试-孟瑞'});
    set({action:'add_daily_reminder',text:'面试评分：4.0',markDone:true});
    await assert.rejects(ask({surface:'daily',noteId:note.id,date:note.date,selection:null},
      '这条做完了'), /点选那一行/);
    assert.equal(store.getNote(note.id).body,'- [ ] 面试-孟瑞');
  });
});

test('notes surface puts the open note in context and carries Obsidian formatting rules', async () => {
  await withModel(async ({ store, requests, set, ask }) => {
    const other = await store.createNote({title:'别的笔记',body:'# 别的'});
    const note = await store.createNote({title:'项目甲',category:'项目事务',
      body:'---\ntags:\n  - project\n---\n\n# 项目甲\n\n见 [[别的笔记]]。'});
    set({action:'answer',message:'好的'});
    const result = await ask({surface:'notes',noteId:note.id}, '看看这篇笔记写了什么');
    const sent = requests[0].messages[0].content;
    const context = JSON.parse(requests[0].messages[1].content).context;
    // 打开的那篇必须整篇可读（含 frontmatter），且排在候选第一位。
    assert.equal(context.notes[0].id, note.id);
    assert.match(context.notes[0].body, /\[\[别的笔记\]\]/);
    assert.equal(context.notes.filter((item) => item.id === note.id).length, 1);
    assert.match(sent, /Obsidian Flavored Markdown/);
    assert.match(sent, /append_note/);
    assert.match(sent, /\[\[笔记标题\|显示文字\]\]/);
    assert.equal(result.suggestion, null);
    assert.ok(other);
  });
});

test('append_note appends markdown only after approval, preserving earlier bytes', async () => {
  await withModel(async ({ store, ai, set, ask }) => {
    const note = await store.createNote({title:'项目甲',body:'## 一\n\n原文。\n'});
    set({action:'append_note',message:'已追加一节',text:'> [!note] 结论\n> 先做基线。'});
    const result = await ask({surface:'notes',noteId:note.id}, '在后面加一节结论');
    assert.equal(result.suggestion.kind,'note-append');
    assert.equal(result.suggestion.id, note.id);
    // 预览阶段还没写库。
    assert.equal(store.getNote(note.id).body,'## 一\n\n原文。\n');
    assert.equal(result.suggestion.patch.body,
      '## 一\n\n原文。\n\n> [!note] 结论\n> 先做基线。');
    await ai.approve(result.approvalNonce,1);
    assert.equal(store.getNote(note.id).body,'## 一\n\n原文。\n\n> [!note] 结论\n> 先做基线。');
  });
});

test('append_note needs an open note and refuses empty content', async () => {
  await withModel(async ({ set, ask }) => {
    set({action:'append_note',text:'随便写点'});
    await assert.rejects(ask({surface:'notes',noteId:null}, '加一段'), /打开一篇笔记/);
    set({action:'append_note',text:'   '});
    await assert.rejects(ask({surface:'notes',noteId:'missing'}, '加一段'), /打开一篇笔记/);
  });
});

test('a pure answer is retried once when the user clearly asks to write the note', async () => {
  const oldFetch = globalThis.fetch;
  const seen = [];
  let round = 0;
  globalThis.fetch = async (_url, init) => {
    seen.push(JSON.parse(init.body));
    round += 1;
    const output = round === 1
      ? { action: 'answer', message: '我可以写' }
      : { action: 'create_note', title: '新笔记', body: '## 小节\n\n内容' };
    return { ok: true, async json() { return { choices: [{ message: { content: JSON.stringify(output) } }] }; } };
  };
  const store = make();
  const ai = createAiService({ workbench: store, credentials: { async resolve() { return { value: 'test' }; } } });
  try {
    const result = await ai.ask('帮我写一篇新笔记', 'c0123456-1234-1234-1234-123456789abc', { surface: 'notes' });
    assert.equal(seen.length, 2);
    assert.match(seen[1].messages[0].content, /不要 answer/);
    assert.equal(result.created.title, '新笔记');
    assert.equal(store.snapshot().notes.filter((note) => note.title === '新笔记')[0].body, '## 小节\n\n内容');
  } finally { globalThis.fetch = oldFetch; }
});

test('a model timeout or unreachable endpoint explains itself', async () => {
  const oldFetch = globalThis.fetch;
  const store = make();
  const ai = createAiService({ workbench: store, credentials: { async resolve() { return { value: 'test' }; } } });
  const note = await store.createNote({ title: '周会安排', body: '' });
  try {
    globalThis.fetch = async () => { const error = new Error('The operation was aborted due to timeout'); error.name = 'TimeoutError'; throw error; };
    await assert.rejects(ai.ask('在文末加一节', 'd1123456-1234-1234-1234-123456789abc', { surface: 'notes', noteId: note.id }),
      /超过 \d+ 秒没有返回/);
    globalThis.fetch = async () => { throw new TypeError('fetch failed'); };
    await assert.rejects(ai.ask('在文末加一节', 'd2123456-1234-1234-1234-123456789abc', { surface: 'notes', noteId: note.id }),
      /连不上 DeskOne Strata/);
    globalThis.fetch = async () => ({ ok: true, async json() { throw new SyntaxError('Unexpected token <'); } });
    await assert.rejects(ai.ask('在文末加一节', 'd3123456-1234-1234-1234-123456789abc', { surface: 'notes', noteId: note.id }),
      /不是 JSON/);
  } finally { globalThis.fetch = oldFetch; }
});

test('a recurring request becomes one rule, and nothing is written before approval', async () => {
  await withModel(async ({ store, ai, requests, set, ask }) => {
    set({ action:'add_dated_lines', text:'小组周会', weekday:0, from:'2026-11-26', to:'2026-12-31', message:'已排好 5 个周日' });
    const result = await ask({ surface:'daily', date:'2026-11-26', noteId:null, selection:null },
      '给从今天到2026年12月31日，每个非节假日的周日，都新增一行待办，小组周会 [[日期]] 这样的格式');
    assert.equal(result.suggestion.kind, 'dated-lines');
    assert.deepEqual(result.suggestion.plan.dates,
      ['2026-11-29','2026-12-06','2026-12-13','2026-12-20','2026-12-27']);
    // The panel gets the plan so it can show exactly which days will be touched.
    assert.deepEqual(result.suggestion.plan.dates, result.suggestion.plan.dates.slice());
    assert.equal(store.snapshot().notes.filter((note) => note.kind === 'daily').length, 0);
    const applied = await ai.approve(result.approvalNonce, 0);
    assert.equal(applied.written, 5);
    const dailies = store.snapshot().notes.filter((note) => note.kind === 'daily');
    assert.equal(dailies.length, 5);
    assert.equal(dailies.find((note) => note.date === '2026-11-29').body, '- [ ] 小组周会 [[2026-11-29]]');
    // The model must be told to give a rule instead of enumerating the dates itself.
    assert.match(requests[0].messages[0].content, /add_dated_lines/);
    assert.match(requests[0].messages[0].content, /不要自己数日期/);
  });
});

test('dated lines can skip holidays, land on one page, and ignore repeats', async () => {
  await withModel(async ({ store, ai, set, ask }) => {
    set({ action:'add_dated_lines', text:'小组周会', weekday:0, from:'2026-11-26', to:'2026-12-31',
      skip:['2026-12-13'], place:'current', message:'ok' });
    const result = await ask({ surface:'daily', date:'2026-11-26', noteId:null, selection:null },
      '每个周日都放到今天这篇，跳过节假日');
    assert.deepEqual(result.suggestion.plan.dates,
      ['2026-11-29','2026-12-06','2026-12-20','2026-12-27']);
    assert.deepEqual(result.suggestion.plan.skip, ['2026-12-13']);
    const applied = await ai.approve(result.approvalNonce, 0);
    assert.equal(applied.place, 'current');
    const today = store.snapshot().notes.find((note) => note.kind === 'daily' && note.date === '2026-11-26');
    assert.equal(today.body.split('\n').length, 4);
    // Confirming the same plan twice must not duplicate the lines.
    set({ action:'add_dated_lines', text:'小组周会', weekday:0, from:'2026-11-26', to:'2026-12-31',
      skip:['2026-12-13'], place:'current' });
    const again = await ask({ surface:'daily', date:'2026-11-26', noteId:null, selection:null }, '每个周日都放到今天这篇');
    const replayed = await ai.approve(again.approvalNonce, 0);
    assert.equal(replayed.written, 0);
    assert.equal(store.snapshot().notes.find((note) => note.kind === 'daily' && note.date === '2026-11-26').body.split('\n').length, 4);
  });
});

test('bulk scheduling refuses runaway ranges and missing rules', async () => {
  await withModel(async ({ set, ask }) => {
    set({ action:'add_dated_lines', text:'x', weekday:0, from:'2026-01-01', to:'2030-01-01' });
    await assert.rejects(ask({ surface:'daily', date:'2026-11-26' }, '每个周日都加'), /分段/);
    set({ action:'add_dated_lines', text:'x' });
    await assert.rejects(ask({ surface:'daily', date:'2026-11-26' }, '每个周日都加'), /星期规则|日期清单/);
  });
});

test('a truncated structured output explains the budget instead of a bare HTTP 502', async () => {
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 502,
    async text() { return JSON.stringify({ error: { type: 'structured_output_failed',
      message: 'structured output was incomplete (finish_reason=length); increase the output budget' } }); } });
  const store = make();
  const ai = createAiService({ workbench: store, credentials: { async resolve() { return { value: 'test' }; } } });
  try {
    await assert.rejects(ai.ask('每个周日都加一行', 'f0123456-1234-1234-1234-123456789abc', { surface: 'daily', date: '2026-11-26' }),
      /超出预算/);
  } finally { globalThis.fetch = oldFetch; }
});

test('the date placeholder is stripped and holidays are skipped from the built-in table', async () => {
  await withModel(async ({ store, ai, set, ask }) => {
    for (const placeholder of ['小组周会 [[日期]] 这样的格式', '小组周会 [[{{date}}]]', '小组周会 ${date}', '小组周会 [日期]']) {
      set({ action:'add_dated_lines', text:placeholder, weekday:0, from:'2026-11-26', to:'2026-12-31',
        skipHolidays:true, message:'ok' });
      const result = await ask({ surface:'daily', date:'2026-11-26', noteId:null, selection:null },
        `每个非节假日的周日都加一行，${placeholder}`);
      assert.equal(result.suggestion.plan.text, '小组周会', `placeholder leaked: ${placeholder}`);
    }
    set({ action:'add_dated_lines', text:'小组周会 [[{{date}}]]', weekday:0,
      from:'2026-11-26', to:'2026-12-31', skipHolidays:true, message:'ok' });
    const result = await ask({ surface:'daily', date:'2026-11-26', noteId:null, selection:null },
      '每个非节假日的周日都加一行，小组周会 [[日期]] 这样的格式');
    assert.equal(result.suggestion.plan.text, '小组周会');
    await ai.approve(result.approvalNonce, 0);
    const first = store.snapshot().notes.find((note) => note.kind === 'daily' && note.date === '2026-11-29');
    assert.equal(first.body, '- [ ] 小组周会 [[2026-11-29]]');
  });
});

test('holiday Sundays are dropped only when the request asks for it', async () => {
  await withModel(async ({ store, ai, set, ask }) => {
    set({ action:'add_dated_lines', text:'小组周会', weekday:0, from:'2027-01-01', to:'2027-03-31', skipHolidays:true });
    const result = await ask({ surface:'daily', date:'2027-01-01', noteId:null, selection:null }, '每个非节假日的周日');
    const dates = result.suggestion.plan.dates;
    assert.ok(!dates.includes('2027-01-03'), 'new-year break Sunday must be skipped');
    assert.ok(!dates.includes('2027-02-07'), 'spring-festival Sunday must be skipped');
    assert.ok(dates.includes('2027-02-14'), 'a normal Sunday must stay');
    assert.deepEqual(result.suggestion.plan.skip, ['2027-01-03', '2027-02-07']);
  });
});

test('a flaky structured-output 502 is retried once before failing', async () => {
  const oldFetch = globalThis.fetch;
  const store = make();
  const ai = createAiService({ workbench: store, credentials: { async resolve() { return { value: 'test' }; } } });
  const note = await store.createNote({ title: '周会', body: '原文' });
  let calls = 0;
  const bad = { ok: false, status: 502, async text() { return JSON.stringify({ error: { type: 'structured_output_failed', message: 'model did not return valid JSON: Unterminated string starting at: line 1 column 13' } }); } };
  const good = (payload) => ({ ok: true, async json() { return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(payload) } }] }; } });
  globalThis.fetch = async () => { calls += 1; return calls === 1 ? bad : good({ action: 'append_note', text: '## 新增\n\n内容', message: 'ok' }); };
  try {
    const result = await ai.ask('在文末加一节', 'a1123456-1234-1234-1234-123456789abc', { surface: 'notes', noteId: note.id });
    assert.equal(calls, 2, 'the first 502 must be retried once');
    assert.equal(result.suggestion.kind, 'note-append');
  } finally { globalThis.fetch = oldFetch; }
});

test('the retry happens only once, then the real reason is reported', async () => {
  const oldFetch = globalThis.fetch;
  const store = make();
  const ai = createAiService({ workbench: store, credentials: { async resolve() { return { value: 'test' }; } } });
  const note = await store.createNote({ title: '周会', body: '原文' });
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; return { ok: false, status: 502,
    async text() { return JSON.stringify({ error: { type: 'structured_output_failed', message: 'structured output was incomplete (finish_reason=length)' } }); } }; };
  try {
    await assert.rejects(ai.ask('在文末加一节', 'a2123456-1234-1234-1234-123456789abc', { surface: 'notes', noteId: note.id }), /超出预算/);
    assert.equal(calls, 2);
  } finally { globalThis.fetch = oldFetch; }
});

test('the notes tab cannot schedule dailies or touch the stakeholder outline', async () => {
  await withModel(async ({ store, requests, set, ask }) => {
    const note = await store.createNote({ title: '项目甲', body: '## 背景\n\n原文' });
    await store.createNote({ title: '干系人', category: 'stakeholders', body: '- 团队：甲' });
    // The model offers a dated batch from the notes page: it must be refused, not written.
    set({ action: 'add_dated_lines', text: '小组周会', weekday: 0, from: '2026-11-26', to: '2026-12-31' });
    await assert.rejects(ask({ surface: 'notes', noteId: note.id }, '每个周日都加一行周会'), /只能在今日页/);
    assert.equal(store.snapshot().notes.filter((item) => item.kind === 'daily').length, 0);
    // 笔记页的提示词只提供「写进笔记」这一种用法，并明确把排待办推回今日页。
    assert.match(requests[0].messages[0].content, /place:"note"/);
    assert.match(requests[0].messages[0].content, /这属于今日页/);
    assert.match(requests[0].messages[0].content, /只能操作笔记本身/);
    // Stakeholder outline edits belong to the stakeholders page.
    set({ action: 'update_stakeholders', text: '- 团队：乙' });
    await assert.rejects(ask({ surface: 'notes', noteId: note.id }, '把团队改成乙'), /干系人页/);
    assert.equal(store.snapshot().notes.find((item) => item.category === 'stakeholders').body, '- 团队：甲');
  });
});

test('the notes tab still writes notes when nothing is open', async () => {
  await withModel(async ({ store, requests, set, ask }) => {
    set({ action: 'create_note', title: '新笔记', body: '## 一节\n\n内容', message: '已新建' });
    const result = await ask({ surface: 'notes', noteId: null }, '记一条笔记：新笔记，内容是…');
    assert.equal(result.created.title, '新笔记');
    assert.match(requests[0].messages[0].content, /没有打开的笔记/);
    assert.equal(store.snapshot().notes.find((note) => note.title === '新笔记').body, '## 一节\n\n内容');
  });
});

test('a recurring request on the notes tab is answered, not redirected into scheduling', async () => {
  await withModel(async ({ store, requests, set, ask }) => {
    const note = await store.createNote({ title: '项目甲', body: '## 背景' });
    set({ action: 'answer', message: '这类排期请到今日页说，我在这里只改笔记。' });
    const result = await ask({ surface: 'notes', noteId: note.id }, '到 2027 年底每个周日都加一行小组周会');
    assert.equal(requests.length, 1, 'no retry nudge on the notes tab');
    assert.equal(result.suggestion, null);
    assert.equal(result.created, null);
    assert.equal(store.snapshot().notes.filter((item) => item.kind === 'daily').length, 0);
  });
});

test('a date list can be written into a named note from the notes tab', async () => {
  await withModel(async ({ store, ai, set, ask }) => {
    const target = await store.createNote({ title: '周会&分享', body: '' });
    const other = await store.createNote({ title: '别的笔记', body: '原文' });
    set({ action: 'add_dated_lines', text: '小组周会', weekday: 0, from: '2026-11-26', to: '2026-12-31',
      skipHolidays: true, place: 'note', title: '周会&分享', message: '好' });
    const result = await ask({ surface: 'notes', noteId: target.id }, '新建一个笔记周会&分享，里面每个周日一行');
    assert.equal(result.suggestion.kind, 'dated-lines');
    assert.equal(result.suggestion.plan.place, 'note');
    assert.equal(result.suggestion.plan.target.title, '周会&分享');
    assert.equal(store.getNote(target.id).body, '', 'nothing written before approval');
    const applied = await ai.approve(result.approvalNonce, 0);
    assert.equal(applied.place, 'note');
    assert.equal(applied.written, 5);
    assert.equal(store.getNote(target.id).body,
      ['2026-11-29','2026-12-06','2026-12-13','2026-12-20','2026-12-27'].map((date) => `- [ ] 小组周会 [[${date}]]`).join('\n'));
    assert.equal(store.getNote(other.id).body, '原文');
    assert.equal(store.snapshot().notes.filter((note) => note.kind === 'daily').length, 0);
  });
});

test('a date list creates the note when the title does not exist yet', async () => {
  await withModel(async ({ store, ai, set, ask }) => {
    set({ action: 'add_dated_lines', text: '小组周会', dates: ['2027-01-10', '2027-01-17'], place: 'note', title: '新清单' });
    const result = await ask({ surface: 'other' }, '建个笔记新清单，列出这两个日期');
    assert.equal(result.suggestion.plan.place, 'note');
    const applied = await ai.approve(result.approvalNonce, 0);
    assert.equal(applied.written, 2);
    const created = store.snapshot().notes.find((note) => note.title === '新清单');
    assert.equal(created.body, '- [ ] 小组周会 [[2027-01-10]]\n- [ ] 小组周会 [[2027-01-17]]');
  });
});

test('writing into Daily dailies is still refused outside the daily tab', async () => {
  await withModel(async ({ store, set, ask }) => {
    const note = await store.createNote({ title: '项目甲', body: '## 背景' });
    set({ action: 'add_dated_lines', text: '小组周会', weekday: 0, from: '2026-11-26', to: '2026-12-31', place: 'own' });
    await assert.rejects(ask({ surface: 'notes', noteId: note.id }, '每个周日加一行'), /只能在今日页使用/);
    assert.equal(store.snapshot().notes.filter((item) => item.kind === 'daily').length, 0);
  });
});

test('prompt rewriting targets each image model with its own conventions', async () => {
  const oldFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    seen.push(body);
    return { ok: true, async json() { return { choices: [{ message: { content: '```\n一幅窗边的猫，逆光，85mm\n```' } }] }; } };
  };
  const store = make();
  const ai = createAiService({ workbench: store, credentials: { async resolve() { return { value: 'test' }; } } });
  try {
    const qwen = await ai.rewritePrompt('一只猫在窗边', 'qwen-image');
    assert.equal(qwen.label, 'Qwen-Image 2.1');
    assert.equal(qwen.prompt, '一幅窗边的猫，逆光，85mm', 'code fences and stray quotes must be stripped');
    const moss = await ai.rewritePrompt('a cat by the window', 'moss');
    assert.equal(moss.label, 'MOSS-Image');
    // 每个目标带自己的规范，且不套 JSON 模式（避免长 JSON 被截断成 502）
    assert.match(seen[0].messages[0].content, /Qwen-Image 2\.1/);
    assert.match(seen[1].messages[0].content, /MOSS-Image/);
    assert.match(seen[1].messages[0].content, /Quality → Score → Meta/);
    assert.equal(seen[0].response_format, undefined);
    // 默认关思考：短平快，900 token 够写完一条提示词
    assert.equal(seen[0].max_tokens, 900);
    assert.deepEqual(seen[0].chat_template_kwargs, { enable_thinking: false });
    assert.equal(seen[0].temperature, 0.45);
    // 目标规范要带上工作流的固定参数，避免把采样参数写进提示词
    assert.match(seen[0].messages[0].content, /28 步/);
    // 用户输入原样作为 user message，不做上下文注入
    assert.equal(seen[0].messages[1].content, '一只猫在窗边');
    // 可选思考：预算与温度一起抬，结果里带回 thinking 标记
    const deep = await ai.rewritePrompt('a cat by the window', 'moss', { thinking: true });
    assert.equal(deep.thinking, true);
    assert.equal(seen[2].max_tokens, 2600);
    assert.deepEqual(seen[2].chat_template_kwargs, { enable_thinking: true });
    assert.equal(seen[2].temperature, 0.6);
    await assert.rejects(ai.rewritePrompt('', 'qwen-image'), /1–2000/);
    await assert.rejects(ai.rewritePrompt('x', 'midjourney'), /不支持的目标模型/);
  } finally { globalThis.fetch = oldFetch; }
});

test('prompt rewriting reports an exhausted thinking budget instead of an empty prompt', async () => {
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, async json() {
    return { choices: [{ message: { content: '', reasoning_content: '想了很多但没落笔' } }] };
  } });
  const ai = createAiService({ workbench: make(), credentials: { async resolve() { return { value: 'test' }; } } });
  try {
    await assert.rejects(ai.rewritePrompt('一只猫', 'qwen-image', { thinking: true }), /思考占了全部输出预算/);
  } finally { globalThis.fetch = oldFetch; }
});

// ---- 项目 / 分支 / 时间线 ---------------------------------------------------
test('projects support nested branches and dated timeline entries', async () => {
  const store = make();
  const project = await store.createProject({ title: '国际物流改版', color: 'teal' });
  assert.equal(project.status, 'active');
  const rootA = await store.createBranch({ projectId: project.id, title: '服务商接入' });
  const rootB = await store.createBranch({ projectId: project.id, title: '协议' });
  assert.equal(rootA.parentId, null);
  assert.ok(rootB.order > rootA.order, 'sibling order follows creation');
  const sub = await store.createBranch({ projectId: project.id, parentId: rootA.id, title: '报价' });
  const subsub = await store.createBranch({ projectId: project.id, parentId: sub.id, title: '海运报价' });
  assert.equal(sub.parentId, rootA.id);
  assert.equal(subsub.parentId, sub.id);

  const entry = await store.createEntry({ projectId: project.id, branchId: subsub.id, title: '首版报价确认',
    date: '2026-12-01', time: '14:30', kind: 'milestone', note: '和供应商对齐' });
  assert.equal(entry.status, 'open');
  assert.equal(entry.time, '14:30');
  const snapshot = store.snapshot();
  assert.equal(snapshot.projects.length, 1);
  assert.equal(snapshot.branches.length, 4);
  assert.equal(snapshot.entries.length, 1);
  assert.equal(snapshot.entries[0].branchId, subsub.id);
});

test('timeline entries validate dates, time, kind and project-owned branches', async () => {
  const store = make();
  const one = await store.createProject({ title: 'A' });
  const two = await store.createProject({ title: 'B' });
  const foreign = await store.createBranch({ projectId: two.id, title: '别家的分支' });
  await rejectsCode(store.createEntry({ projectId: one.id, title: 'x', date: '2026-02-30' }), 'bad-date');
  await rejectsCode(store.createEntry({ projectId: one.id, title: 'x', date: '2026-03-01', time: '25:00' }), 'bad-time');
  await rejectsCode(store.createEntry({ projectId: one.id, title: 'x', date: '2026-03-01', branchId: foreign.id }), 'bad-branch');
  await rejectsCode(store.createEntry({ projectId: one.id, title: '  ', date: '2026-03-01' }), 'bad-title');
  const ok = await store.createEntry({ projectId: one.id, title: '发布', date: '2026-03-01', kind: 'note' });
  assert.equal(ok.kind, 'note');
  await rejectsCode(store.updateEntry(ok.id, 1, { kind: 'weird' }), 'bad-kind');
  const done = await store.updateEntry(ok.id, 1, { status: 'done' });
  assert.equal(done.status, 'done');
  assert.ok(done.completedAt);
});

test('deleting a branch removes its subtree but keeps entries on the project timeline', async () => {
  const store = make();
  const project = await store.createProject({ title: 'P' });
  const root = await store.createBranch({ projectId: project.id, title: '根' });
  const child = await store.createBranch({ projectId: project.id, parentId: root.id, title: '子' });
  const sibling = await store.createBranch({ projectId: project.id, title: '另一支' });
  const attached = await store.createEntry({ projectId: project.id, branchId: child.id, title: '挂在子分支', date: '2026-04-01' });
  await store.deleteBranch(root.id, 1);
  const snapshot = store.snapshot();
  assert.deepEqual(snapshot.branches.map((branch) => branch.title).sort(), ['另一支']);
  assert.equal(snapshot.entries.length, 1, 'entry survives its branch');
  assert.equal(snapshot.entries[0].branchId, null);
  assert.ok(snapshot.entries[0].revision > attached.revision);
  assert.equal(store.trash().branches.length, 2);
  const restored = await store.restoreBranch(child.id, 2);
  assert.equal(restored.parentId, null, 'a restored child whose parent is gone becomes a root');
});

test('projects can be archived without losing their tree or timeline', async () => {
  const store = make();
  const project = await store.createProject({ title: '归档我', color: 'red' });
  await store.createBranch({ projectId: project.id, title: '分支' });
  await store.createEntry({ projectId: project.id, title: '节点', date: '2026-05-05' });
  const archived = await store.updateProject(project.id, 1, { status: 'archived', title: '归档项目' });
  assert.equal(archived.status, 'archived');
  assert.equal(archived.color, 'red');
  const snapshot = store.snapshot();
  assert.equal(snapshot.projects[0].title, '归档项目');
  assert.equal(snapshot.branches.length, 1);
  assert.equal(snapshot.entries.length, 1);
  await rejectsCode(store.updateProject(project.id, 1, { title: '旧修订' }), 'conflict');
  await rejectsCode(store.updateProject(project.id, 2, { color: 'neon' }), 'bad-color');
});

test('project page AI builds a project tree and timeline in one go', async () => {
  await withModel(async ({ store, set, ask }) => {
    set({action:'create_project', message:'已建项目', title:'网站改版', summary:'Q4 上线', color:'green'});
    const made = await ask({surface:'projects', projectId:null}, '新建项目 网站改版，Q4 上线');
    assert.equal(made.created.kind,'project');
    const project = store.snapshot().projects[0];
    assert.equal(project.title,'网站改版');
    assert.equal(project.summary,'Q4 上线');
    assert.equal(project.color,'green');

    set({action:'create_branch', title:'前端'});
    const branch = await ask({surface:'projects', projectId:project.id}, '加个根分支 前端');
    assert.equal(branch.created.kind,'branch');
    const root = store.snapshot().branches.find((row) => row.title === '前端');

    set({action:'create_branch', title:'首页', parent:'前端'});
    await ask({surface:'projects', projectId:project.id}, '前端下面加子分支 首页');
    const child = store.snapshot().branches.find((row) => row.title === '首页');
    assert.equal(child.parentId, root.id);

    set({action:'create_entry', title:'首页改版上线', date:'2026-12-20', time:'18:00', kind:'milestone', branch:'首页'});
    const entry = await ask({surface:'projects', projectId:project.id}, '12月20日 18:00 首页改版上线，里程碑，挂首页分支');
    assert.equal(entry.created.kind,'entries');
    assert.equal(entry.created.items.length,1);
    const row = store.snapshot().entries[0];
    assert.equal(row.date,'2026-12-20');
    assert.equal(row.time,'18:00');
    assert.equal(row.kind,'milestone');
    assert.equal(row.branchId,child.id);
  });
});

test('several timeline entries can come from one request', async () => {
  await withModel(async ({ store, set, ask }) => {
    const project = await store.createProject({title:'网站改版'});
    set({action:'create_entry', entries:[{title:'需求评审',date:'2026-12-01'},{title:'上线',date:'2026-12-20',kind:'milestone'}]});
    const result = await ask({surface:'projects', projectId:project.id}, '加两个时间点：12月1日需求评审，12月20日上线里程碑');
    assert.deepEqual(result.created.items.map((item) => item.title),['需求评审','上线']);
    assert.deepEqual(store.snapshot().entries.map((row) => row.kind).sort(),['milestone','plan']);
  });
});

test('editing a timeline entry needs approval and leaves the record alone until then', async () => {
  await withModel(async ({ store, ai, set, ask }) => {
    const project = await store.createProject({title:'网站改版'});
    const entry = await store.createEntry({projectId:project.id, title:'上线', date:'2026-12-20'});
    set({action:'update_entry', id:entry.id, patch:{date:'2026-12-27', status:'done'}});
    const result = await ask({surface:'projects', projectId:project.id}, '上线改到12月27日并标记完成');
    assert.equal(result.suggestion.action,'update_entry');
    assert.deepEqual(result.suggestion.patch,{date:'2026-12-27',status:'done'});
    assert.equal(store.snapshot().entries[0].date,'2026-12-20');
    await ai.approve(result.approvalNonce, entry.revision);
    assert.equal(store.snapshot().entries[0].date,'2026-12-27');
    assert.equal(store.snapshot().entries[0].status,'done');
  });
});

test('deleting a timeline entry goes through the same preview', async () => {
  await withModel(async ({ store, ai, set, ask }) => {
    const project = await store.createProject({title:'网站改版'});
    const entry = await store.createEntry({projectId:project.id, title:'旧计划', date:'2026-12-01'});
    set({action:'delete_entry', id:entry.id});
    const result = await ask({surface:'projects', projectId:project.id}, '删掉旧计划这个时间点');
    assert.equal(result.suggestion.action,'delete_entry');
    assert.equal(store.snapshot().entries.length,1);
    await ai.approve(result.approvalNonce, entry.revision);
    assert.equal(store.snapshot().entries.length,0);
  });
});

test('project actions are refused outside the project page, and entries need a real date', async () => {
  await withModel(async ({ store, set, ask }) => {
    const project = await store.createProject({title:'网站改版'});
    set({action:'create_project', title:'别的项目'});
    await assert.rejects(ask({surface:'notes', noteId:null}, '新建项目 别的项目'), /项目管理页/);
    set({action:'create_entry', title:'没有日期的时间点'});
    await assert.rejects(ask({surface:'projects', projectId:project.id}, '加个时间点 没有日期'), /日期/);
    assert.equal(store.snapshot().entries.length,0);
  });
});

test('project context exposes the selected branch and entry', () => {
  const ctx = projectContextOf({
    projects: [{ id:'p1', title:'商家支持', summary:'', status:'active', revision:2, deletedAt:null }],
    branches: [{ id:'b1', projectId:'p1', parentId:null, title:'外包招聘', revision:3, deletedAt:null }],
    entries: [{ id:'e1', projectId:'p1', branchId:'b1', title:'上线', date:'2026-12-20', time:null, kind:'milestone', status:'open', revision:4, deletedAt:null }],
    notes: [], tasks: [],
  }, 'p1', 'b1', 'e1');
  assert.equal(ctx.current.title,'商家支持');
  assert.equal(ctx.currentBranch.title,'外包招聘');
  assert.equal(ctx.currentEntry.title,'上线');
  assert.equal(ctx.currentEntry.kind,'milestone');
});

test('with an entry selected, "改成某天" hits that entry without an id', async () => {
  await withModel(async ({ store, ai, set, ask }) => {
    const project = await store.createProject({ title:'商家支持' });
    const entry = await store.createEntry({ projectId:project.id, title:'上线', date:'2026-12-20', kind:'milestone' });
    set({ action:'update_entry', patch:{ date:'2026-12-27' } });
    const result = await ask({ surface:'projects', projectId:project.id, entryId:entry.id }, '改到12月27日');
    assert.equal(result.suggestion.action,'update_entry');
    assert.equal(result.suggestion.id, entry.id);
    await ai.approve(result.approvalNonce, entry.revision);
    assert.equal(store.snapshot().entries[0].date,'2026-12-27');
  });
});

test('with a branch selected, renaming and deleting act on that branch', async () => {
  await withModel(async ({ store, ai, set, ask }) => {
    const project = await store.createProject({ title:'商家支持' });
    const branch = await store.createBranch({ projectId:project.id, title:'外包招聘' });

    set({ action:'update_branch', patch:{ title:'外包招聘（一期）' } });
    const rename = await ask({ surface:'projects', projectId:project.id, branchId:branch.id }, '改名叫外包招聘（一期）');
    assert.equal(rename.suggestion.action,'update_branch');
    assert.equal(rename.suggestion.id, branch.id);
    await ai.approve(rename.approvalNonce, branch.revision);
    assert.equal(store.snapshot().branches[0].title,'外包招聘（一期）');

    const fresh = store.snapshot().branches[0];
    set({ action:'delete_branch' });
    const removal = await ask({ surface:'projects', projectId:project.id, branchId:fresh.id }, '删掉这个分支');
    assert.equal(removal.suggestion.action,'delete_branch');
    await ai.approve(removal.approvalNonce, fresh.revision);
    assert.equal(store.snapshot().branches.length,0);
  });
});

test('a new entry inherits the selected branch when the model omits it', async () => {
  await withModel(async ({ store, set, ask }) => {
    const project = await store.createProject({ title:'商家支持' });
    const branch = await store.createBranch({ projectId:project.id, title:'知识库梳理' });
    set({ action:'create_entry', title:'需求评审', date:'2026-12-05' });
    await ask({ surface:'projects', projectId:project.id, branchId:branch.id }, '加个时间点：12月5日需求评审');
    assert.equal(store.snapshot().entries[0].branchId, branch.id);
  });
});

test('a project can carry a start and end date, and the range is validated', async () => {
  const store = make();
  const created = await store.createProject({ title:'商家支持', startDate:'2026-12-01', endDate:'2027-01-31' });
  assert.equal(created.startDate,'2026-12-01');
  assert.equal(created.endDate,'2027-01-31');
  const updated = await store.updateProject(created.id, created.revision, { endDate:'2027-02-28' });
  assert.equal(updated.endDate,'2027-02-28');
  assert.equal(store.snapshot().projects[0].startDate,'2026-12-01');
  await rejectsCode(store.updateProject(created.id, updated.revision, { startDate:'2027-03-01' }), 'bad-range');
  await rejectsCode(store.createProject({ title:'倒过来的项目', startDate:'2027-03-01', endDate:'2027-01-01' }), 'bad-range');
});

test('projects saved before the span existed still read back with null dates', async () => {
  const domain = memoryDomain();
  const store = createWorkbench(domain);
  // 老记录：没有 startDate / endDate 这两个键
  await domain.table('projects').put('old', { id:'old', title:'老项目', summary:'', color:'blue', status:'active',
    createdAt:'2026-11-01T00:00:00.000Z', updatedAt:'2026-11-01T00:00:00.000Z', deletedAt:null, revision:1 });
  const project = store.snapshot().projects[0];
  assert.equal(project.startDate, null);
  assert.equal(project.endDate, null);
});

test('project page AI can set the project span through the preview', async () => {
  await withModel(async ({ store, ai, set, ask }) => {
    const project = await store.createProject({ title:'商家支持' });
    set({ action:'update_project', patch:{ startDate:'2026-12-01', endDate:'2027-01-31' } });
    const result = await ask({ surface:'projects', projectId:project.id }, '项目从12月1日到1月31日');
    assert.equal(result.suggestion.action,'update_project');
    await ai.approve(result.approvalNonce, project.revision);
    assert.equal(store.snapshot().projects[0].startDate,'2026-12-01');
    assert.equal(store.snapshot().projects[0].endDate,'2027-01-31');
  });
});

test('project page AI can create a project with a span', async () => {
  await withModel(async ({ store, set, ask }) => {
    set({ action:'create_project', title:'数据平台', startDate:'2027-01-01', endDate:'2027-03-31' });
    const result = await ask({ surface:'projects', projectId:null }, '新建项目 数据平台，从1月1日到3月31日');
    assert.equal(result.created.kind,'project');
    assert.equal(store.snapshot().projects[0].startDate,'2027-01-01');
    assert.equal(store.snapshot().projects[0].endDate,'2027-03-31');
  });
});

test('an entry can depend on other entries of the same project', async () => {
  const store = make();
  const project = await store.createProject({ title:'商家支持' });
  const a = await store.createEntry({ projectId:project.id, title:'需求评审', date:'2026-12-05' });
  const b = await store.createEntry({ projectId:project.id, title:'上线', date:'2026-12-20', deps:[a.id] });
  assert.deepEqual(b.deps, [a.id]);
  assert.deepEqual(store.snapshot().entries.find((row) => row.id === b.id).deps, [a.id]);
});

test('dependencies reject self, foreign, unknown and cycles', async () => {
  const store = make();
  const project = await store.createProject({ title:'商家支持' });
  const other = await store.createProject({ title:'别的项目' });
  const a = await store.createEntry({ projectId:project.id, title:'A', date:'2026-12-01' });
  const foreign = await store.createEntry({ projectId:other.id, title:'B', date:'2026-12-02' });
  await rejectsCode(store.createEntry({ projectId:project.id, title:'C', date:'2026-12-03', deps:[foreign.id] }), 'bad-deps');
  await rejectsCode(store.createEntry({ projectId:project.id, title:'C', date:'2026-12-03', deps:['nope'] }), 'bad-deps');
  await rejectsCode(store.updateEntry(a.id, a.revision, { deps:[a.id] }), 'bad-deps');
  const c = await store.createEntry({ projectId:project.id, title:'C', date:'2026-12-03', deps:[a.id] });
  // A 再依赖 C 就成环
  await rejectsCode(store.updateEntry(a.id, store.snapshot().entries.find((row) => row.id === a.id).revision, { deps:[c.id] }), 'bad-deps');
});

test('deleting an entry drops it from other entries dependencies', async () => {
  const store = make();
  const project = await store.createProject({ title:'商家支持' });
  const a = await store.createEntry({ projectId:project.id, title:'需求评审', date:'2026-12-05' });
  const b = await store.createEntry({ projectId:project.id, title:'上线', date:'2026-12-20', deps:[a.id] });
  await store.deleteEntry(a.id, a.revision);
  assert.deepEqual(store.snapshot().entries.find((row) => row.id === b.id).deps, []);
});

test('entries saved before dependencies existed read back with an empty list', async () => {
  const domain = memoryDomain();
  const store = createWorkbench(domain);
  await domain.table('projects').put('p', { id:'p', title:'P', summary:'', color:'blue', status:'active',
    startDate:null, endDate:null, createdAt:'2026-11-01T00:00:00.000Z', updatedAt:'2026-11-01T00:00:00.000Z', deletedAt:null, revision:1 });
  await domain.table('project_entries').put('e', { id:'e', projectId:'p', branchId:null, title:'老事项', note:'', date:'2026-12-01',
    time:null, kind:'plan', status:'open', createdAt:'2026-11-01T00:00:00.000Z', updatedAt:'2026-11-01T00:00:00.000Z',
    completedAt:null, deletedAt:null, revision:1 });
  assert.deepEqual(store.snapshot().entries[0].deps, []);
});

test('project page AI resolves dependency titles and sets them through the preview', async () => {
  await withModel(async ({ store, ai, set, ask }) => {
    const project = await store.createProject({ title:'商家支持' });
    const review = await store.createEntry({ projectId:project.id, title:'需求评审', date:'2026-12-05' });

    set({ action:'create_entry', title:'上线', date:'2026-12-20', dependsOn:['需求评审'] });
    const created = await ask({ surface:'projects', projectId:project.id }, '12月20日上线，要等需求评审做完');
    assert.equal(created.created.kind,'entries');
    const online = store.snapshot().entries.find((row) => row.title === '上线');
    assert.deepEqual(online.deps, [review.id]);

    set({ action:'update_entry', id:online.id, patch:{ deps:[] } });
    const cleared = await ask({ surface:'projects', projectId:project.id }, '上线不再依赖需求评审');
    assert.equal(cleared.suggestion.action,'update_entry');
    await ai.approve(cleared.approvalNonce, store.snapshot().entries.find((row) => row.id === online.id).revision);
    assert.deepEqual(store.snapshot().entries.find((row) => row.id === online.id).deps, []);
  });
});

test('an entry can name its owner from the roster and reads back null for legacy rows', async () => {
  const store = make();
  const project = await store.createProject({ title:'商家支持' });
  const entry = await store.createEntry({ projectId:project.id, title:'上线', date:'2026-12-20', assignee:'@雪砚' });
  assert.equal(entry.assignee,'雪砚');
  const updated = await store.updateEntry(entry.id, entry.revision, { assignee:'猫本' });
  assert.equal(updated.assignee,'猫本');
  const cleared = await store.updateEntry(entry.id, updated.revision, { assignee:'' });
  assert.equal(cleared.assignee, null);
  assert.equal(store.snapshot().entries[0].assignee, null);
});

test('project page AI resolves the owner from stakeholders and rejects unknown names', async () => {
  await withModel(async ({ store, set, ask }) => {
    const project = await store.createProject({ title:'商家支持' });
    await store.createNote({ kind:'note', title:'干系人', category:'stakeholders', body:'- ## 团队：叮当\n    - 前端：雪砚\n    - 后端：菜森' });

    set({ action:'create_entry', title:'上线', date:'2026-12-20', assignee:'雪砚' });
    await ask({ surface:'projects', projectId:project.id }, '12月20日上线，雪砚负责');
    assert.equal(store.snapshot().entries[0].assignee,'雪砚');

    set({ action:'create_entry', title:'灰度', date:'2026-12-28', assignee:'不存在的人' });
    await assert.rejects(ask({ surface:'projects', projectId:project.id }, '12月28日灰度，不存在的人负责'), /干系人里没有/);
  });
});

test('an entry can span several days, and milestones cannot', async () => {
  const store = make();
  const project = await store.createProject({ title:'商家支持' });
  const span = await store.createEntry({ projectId:project.id, title:'联调', date:'2026-12-05', endDate:'2026-12-08' });
  assert.equal(span.endDate,'2026-12-08');
  const same = await store.createEntry({ projectId:project.id, title:'当天', date:'2026-12-05', endDate:'2026-12-05' });
  assert.equal(same.endDate, null);
  await rejectsCode(store.createEntry({ projectId:project.id, title:'倒序', date:'2026-12-08', endDate:'2026-12-05' }), 'bad-range');
  await rejectsCode(store.createEntry({ projectId:project.id, title:'里程碑', date:'2026-12-05', endDate:'2026-12-08', kind:'milestone' }), 'bad-range');
  const updated = await store.updateEntry(span.id, span.revision, { endDate:'2026-12-10' });
  assert.equal(updated.endDate,'2026-12-10');
  await rejectsCode(store.updateEntry(span.id, updated.revision, { endDate:'2026-12-01' }), 'bad-range');
  assert.equal(store.snapshot().entries.find((row) => row.id === span.id).endDate,'2026-12-10');
});

test('entries saved before end dates existed read back with null', async () => {
  const domain = memoryDomain();
  const store = createWorkbench(domain);
  await domain.table('projects').put('p', { id:'p', title:'P', summary:'', color:'blue', status:'active', startDate:null, endDate:null,
    createdAt:'2026-11-01T00:00:00.000Z', updatedAt:'2026-11-01T00:00:00.000Z', deletedAt:null, revision:1 });
  await domain.table('project_entries').put('e', { id:'e', projectId:'p', branchId:null, title:'老事项', note:'', date:'2026-12-01',
    time:null, kind:'plan', status:'open', createdAt:'2026-11-01T00:00:00.000Z', updatedAt:'2026-11-01T00:00:00.000Z',
    completedAt:null, deletedAt:null, revision:1 });
  assert.equal(store.snapshot().entries[0].endDate, null);
});

test('project page AI sets a span from "X 号到 Y 号"', async () => {
  await withModel(async ({ store, set, ask }) => {
    const project = await store.createProject({ title:'商家支持' });
    set({ action:'create_entry', title:'联调', date:'2026-12-05', endDate:'2026-12-08' });
    await ask({ surface:'projects', projectId:project.id }, '12月5日到8日做联调');
    assert.equal(store.snapshot().entries[0].endDate,'2026-12-08');
    set({ action:'create_entry', title:'里程碑', date:'2026-12-05', endDate:'2026-12-08', kind:'milestone' });
    await assert.rejects(ask({ surface:'projects', projectId:project.id }, '12月5日到8日里程碑'), /里程碑不能跨天/);
  });
});

test('project page AI can plan a whole dependency chain in one preview', async () => {
  await withModel(async ({ store, ai, set, ask }) => {
    const project = await store.createProject({ title:'外包招聘' });
    const a = await store.createEntry({ projectId:project.id, title:'服务商投标', date:'2026-11-25' });
    const b = await store.createEntry({ projectId:project.id, title:'拆标', date:'2026-11-27' });
    set({ action:'plan_dependencies', plan:[{ title:'拆标', dependsOn:['服务商投标'] }] });
    const result = await ask({ surface:'projects', projectId:project.id }, '按常规流程把依赖补齐');
    assert.equal(result.suggestion.kind,'dep-plan');
    assert.equal(result.suggestion.plan.length,1);
    assert.equal(result.suggestion.plan[0].id, b.id);
    await ai.approve(result.approvalNonce, 0);
    assert.deepEqual(store.snapshot().entries.find((row) => row.id === b.id).deps, [a.id]);
  });
});

test('branches carry their own start/end dates', async () => {
  {
    const store = make();
    const project = await store.createProject({ title:'分支周期', startDate:'2026-11-01', endDate:'2027-02-01' });
    const branch = await store.createBranch({ projectId:project.id, title:'外包招聘', startDate:'2026-12-01', endDate:'2026-12-20' });
    assert.equal(branch.startDate, '2026-12-01');
    assert.equal(branch.endDate, '2026-12-20');
    const later = await store.updateBranch(branch.id, branch.revision, { startDate:'2026-12-05', endDate:'2026-12-30' });
    assert.equal(later.startDate, '2026-12-05');
    assert.equal(later.endDate, '2026-12-30');
    const cleared = await store.updateBranch(branch.id, later.revision, { startDate:'', endDate:null });
    assert.equal(cleared.startDate, null);
    assert.equal(cleared.endDate, null);
    await assert.rejects(() => store.updateBranch(branch.id, cleared.revision, { startDate:'2026-12-20', endDate:'2026-12-01' }), /不能晚于/);
    const plain = await store.createBranch({ projectId:project.id, title:'不填日期' });
    assert.equal(plain.startDate, null);
    assert.equal(plain.endDate, null);
  }
});
