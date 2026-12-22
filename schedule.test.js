import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
const source = readFileSync(new URL('./client.js', import.meta.url), 'utf8');
const sandbox = { window:{ __ModuleLoader__:{load(){}} } };
vm.runInNewContext(source, sandbox);
const schedule = (body, tasks=[], date='2026-11-23', dailies=[]) => JSON.parse(JSON.stringify(sandbox.workbenchSchedule({kind:'daily',id:'own',date:'2026-11-23',body}, tasks, date, dailies)));
test('timed Daily lines sort chronologically, default to 30 minutes, untimed lines stay out',()=>{
  const rows=schedule('- 下午4点 工作A\n- 09:15 工作B\n- 普通工作\n- 四点半 工作C');
  assert.deepEqual(rows.map(r=>[r.start,r.end]),[[270,300],[555,585],[960,990]]);
});
test('explicit duration, Chinese minutes, periods and overnight intervals',()=>{
  assert.deepEqual(schedule('下午四点到五点 开会\n上午九点一刻 检查\n23:50 收尾\n晚上十一点至凌晨一点 值班').map(r=>[r.start,r.end]),[[555,585],[960,1020],[1380,1500],[1430,1460]]);
});
test('selected date isolates Daily and scheduled task records',()=>{
  const tasks=[{id:'a',title:'16:00 A',body:'',dates:['2026-11-24'],status:'open'},
    {id:'b',title:'10:00 B',dates:['2026-11-23'],status:'done'},
    {id:'c',title:'11:00 C',dates:['2026-11-23'],status:'open'}];
  assert.deepEqual(schedule('12:00 Daily',tasks).map(r=>r.key),['task:c','line:own:0']);
  assert.deepEqual(schedule('12:00 Daily',tasks,'2026-11-24').map(r=>r.key),['task:a']);
});
test('a task linked to another day shows that day, not the day it was written',()=>{
  const dailies=[{kind:'daily',id:'tomorrow-note',date:'2026-11-24',body:'- [ ] 16:00 交接 [[2026-11-24]]\n- [ ] 08:00 只属于这天'}];
  assert.deepEqual(schedule('',[],'2026-11-24',dailies).map(r=>r.start),[480,960]);
  assert.deepEqual(schedule('- [ ] 16:00 交接 [[2026-11-24]]',[],'2026-11-23',[]).map(r=>r.start),[]);
  assert.deepEqual(schedule('- [ ] 16:00 交接 [[2026-11-24]]',[],'2026-11-24',[]).map(r=>r.start),[960]);
});
test('invalid times are skipped; only [[date]] links move a line to another day',()=>{
  assert.equal(schedule('24:00 无效\n09:99 无效\n16:00 [[2026-11-24]] 另一天\n3.14 版本\n下午3点半 正常').length,1);
  assert.equal(schedule('16:00 交接 [[2026-11-23]] //2026-11-24 备注').length,1);
});
test('noon and midnight stay distinct; invalid explicit end is not defaulted',()=>{
  assert.deepEqual(schedule('上午12点 午餐\n晚上12点 收尾\n凌晨12点 值班').map(r=>r.start),[0,0,720]);
  assert.equal(schedule('10:00-25:00 无效结束').length,0);
});
test('todo lines feed the agenda and completed ones stay, flagged done',()=>{
  const body='- [ ] 16:00 交接排班表 [[2026-11-23]] @雪砚 from猫本 //已同步飞书\n- [x] 09:00 已完成 [[2026-11-23]]';
  const rows=schedule(body);
  assert.deepEqual(rows.map(r=>[r.start,r.end,r.done]),[[540,570,true],[960,990,false]]);
  assert.ok(rows[1].text.includes('@雪砚 from猫本 //已同步飞书'));
  assert.ok(!rows[1].text.includes('[[2026-11-23]]'));
});
test('reminder lines show their text without the marker and never read as done',()=>{
  const rows=schedule('- [i] 20:00 晚饭后不要吃东西');
  assert.deepEqual(rows.map(r=>[r.text,r.done]),[['晚饭后不要吃东西',false]]);
  assert.equal(schedule('- [i] 晚饭后不要吃东西').length,0);
});
test('projection preserves source data and renders text as data',()=>{
  const tasks=[{id:'a',title:'16:00 <script>test</script>',dates:['2026-11-23'],status:'open'}];
  const before=JSON.stringify(tasks); const result=schedule('',tasks);
  assert.equal(JSON.stringify(tasks),before); assert.ok(result[0].text.includes('<script>'));
});
