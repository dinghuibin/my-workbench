import test from "node:test";
import assert from "node:assert/strict";
import {promises as fs} from "node:fs";
import os from "node:os";
import path from "node:path";
import {createStore} from "./store.mjs";
import {createActivity} from "./activity.mjs";
import {apply,createDispatch} from "./index.js";

async function root(t){const dir=await fs.mkdtemp(path.join(os.tmpdir(),"donggong-notes-"));t.after(()=>fs.rm(dir,{recursive:true,force:true}));await fs.mkdir(path.join(dir,"notes"));await fs.mkdir(path.join(dir,"bodies"));return dir;}

test("create, update with revision guard, append, delete and restore",async t=>{
  const dir=await root(t); const store=createStore(dir);
  const made=await store.create({title:"显卡轮换",text:"初稿",tags:["运维"]});
  const id=made.note.id;
  assert.match(id,/^[a-f0-9]{32}$/);
  assert.equal((await store.get(id)).text,"初稿");
  const same=await store.create({title:"显卡轮换",text:"初稿",tags:["运维"]});
  assert.equal(same.reused,true);
  await assert.rejects(store.create({title:"显卡轮换",text:"另一份正文"}),{code:"conflict"});
  const updated=await store.update(id,{text:"第二版",expectedRev:1});
  assert.equal(updated.rev,2);
  await assert.rejects(store.update(id,{text:"旧版本写入",expectedRev:1}),{code:"conflict"});
  const appended=await store.append(id,{text:"补充一句",heading:"风险"});
  assert.match((await store.get(id)).text,/## 风险\n\n补充一句/);
  assert.equal(appended.rev,3);
  const removed=await store.remove(id,{expectedRev:3});
  assert.equal(await store.get(id),null);
  assert.equal((await store.trash()).items.length,1);
  const restored=await store.restore(id);
  assert.equal(restored.title,"显卡轮换");
  assert.match((await store.get(id)).text,/补充一句/);
  assert.equal((await store.search("显卡轮换")).length,1);
});

test("session activity records and filters by session",async t=>{
  const dir=await root(t); const log=createActivity(dir);
  await log.record({sessionId:"s1",action:"created",id:"a".repeat(32),title:"甲"});
  await log.record({sessionId:"s2",action:"read",id:"b".repeat(32),title:"乙"});
  await log.record({sessionId:"s1",action:"searched",title:"显卡"});
  const result=await log.list("s1");
  assert.deepEqual(result.counts,{created:1,read:0,searched:1,deleted:0});
  assert.equal(result.items.length,2);
  assert.equal(result.items[0].title,"显卡");
});

test("agent tools write, read, append and delete through the host",async t=>{
  const dir=await root(t); const tools=new Map(); const cleanups=[];
  const ctx={
    logger:{warn(){}},
    effect(fn){const out=fn(); if(typeof out==="function")cleanups.push(out); return ()=>{};},
    tools:{register(entry){tools.set(entry.name,entry);return ()=>{};}},
    credentials:{async resolve(){return {value:"test-key"};}},
    webServer:{register(){return ()=>{};}},
    provide(){ return ()=>{}; },
  };
  apply(ctx,{dataRoot:dir});
  t.after(async()=>{for(const fn of cleanups.reverse())await fn();});
  const exec={agent:{id:"session-a"}};
  const call=(name,args)=>tools.get(name).execute(args,exec);
  const created=await call("workbench_wiki_write",{title:"测试写入",text:"# 标题\n\n正文"});
  assert.equal(created.action,"created");
  const read=await call("workbench_wiki_get",{id:created.id});
  assert.equal(read.title,"测试写入");
  assert.match(read.text,/正文/);
  const updated=await call("workbench_wiki_write",{id:created.id,title:"测试写入",text:"改写后",expectedRev:read.rev});
  assert.equal(updated.action,"updated");
  await assert.rejects(call("workbench_wiki_write",{id:created.id,text:"过期写入",expectedRev:1}),{code:"conflict"});
  const found=await call("workbench_wiki_search",{query:"改写后"});
  assert.equal(found.results[0].id,created.id);
  const appended=await call("workbench_wiki_append",{id:created.id,text:"追加"});
  assert.ok(appended.rev>updated.rev);
  const removed=await call("workbench_wiki_delete",{id:created.id});
  assert.ok(removed.deletedAt);
  const activity=await createDispatch(createStore(dir),{status:async()=>({}),start:async()=>({}),pause:async()=>({}),ask:async()=>({}),draft:async()=>null,enrollLibrary:async()=>({})},()=>Promise.resolve(),createActivity(dir)).call(null,{action:"sessionActivity",session:"session-a"});
  assert.equal(activity.counts.created,3);
  assert.equal(activity.counts.deleted,1);
});

test("agent query uses the same filters as query blocks and returns the next page", async t=>{
  const dir=await root(t), tools=new Map(), cleanups=[];
  const ctx={
    effect(fn){const out=fn(); if(typeof out==="function") cleanups.push(out);},
    tools:{register(entry){tools.set(entry.name,entry);}},
    credentials:{async resolve(){return {value:"test-key"};}},
    webServer:{register(){}},provide(){},
  };
  apply(ctx,{dataRoot:dir});
  t.after(async()=>{for(const fn of cleanups.reverse())await fn();});
  const store=createStore(dir);
  for (const title of ["A", "B"]) await store.create({title,tags:["Book"],text:"- 作者：张三\n[[人物#出处]]"});
  const tool = tools.get("workbench_wiki_query");
  const params={tags:["Book*"],linksTo:["人物"],fields:[{name:"author",value:"张三"}],limit:1};
  const first = await tool.execute(params);
  assert.deepEqual(first.items,(await createDispatch(store,{})({action:"query",...params})).items);
  assert.deepEqual([first.items[0].title,first.total,first.nextOffset],["A",2,1]);
  const last = await tool.execute({...params,offset:first.nextOffset});
  assert.deepEqual([last.items[0].title,last.total,last.nextOffset],["B",2,null]);
  await assert.rejects(tool.execute({}),{status:400});
});

test("rename rewrites wiki links, trash lists and restores, backlinks reports referrers",async t=>{
  const dir=await root(t); const store=createStore(dir);
  const target=await store.create({title:"旧标题",text:"# 正文"});
  const plain=await store.create({title:"直接引用",text:"见 [[旧标题]] 一处"});
  const shown=await store.create({title:"带显示名",text:"见 [[另一说法|旧标题#小节]] 与 [[无关注释]]"});
  const renamed=await store.rename(target.note.id,{title:"新标题"});
  assert.equal(renamed.title,"新标题");
  assert.equal(renamed.refsUpdated,2);
  assert.equal((await store.get(plain.note.id)).text,"见 [[新标题]] 一处");
  assert.equal((await store.get(shown.note.id)).text,"见 [[另一说法|新标题#小节]] 与 [[无关注释]]");
  assert.equal((await store.backlinks(target.note.id)).items.length,2);
  await assert.rejects(store.rename(target.note.id,{title:"直接引用"}),{code:"conflict"});
  await store.remove(target.note.id);
  assert.equal((await store.trash()).items.length,1);
  const restored=await store.restore(target.note.id);
  assert.equal(restored.title,"新标题");
  assert.equal((await store.get(target.note.id)).title,"新标题");
});

test("host exposes trash, rename and backlinks tools",async t=>{
  const dir=await root(t); const tools=new Map(); const cleanups=[];
  const ctx={logger:{warn(){}},effect(fn){const out=fn(); if(typeof out==="function")cleanups.push(out); return ()=>{};},
    tools:{register(entry){tools.set(entry.name,entry);return ()=>{};}},credentials:{async resolve(){return {value:"k"};}},webServer:{register(){return ()=>{};}},provide:()=>()=>{}};
  apply(ctx,{dataRoot:dir});
  t.after(async()=>{for(const fn of cleanups.reverse())await fn();});
  const exec={agent:{id:"session-b"}};
  const call=(name,args)=>tools.get(name).execute(args,exec);
  const a=await call("workbench_wiki_write",{title:"甲",text:"根"});
  const b=await call("workbench_wiki_write",{title:"乙",text:"引用 [[甲]]"});
  const links=await call("workbench_wiki_backlinks",{id:a.id});
  assert.deepEqual(links.items.map(x=>x.id),[b.id]);
  const renamed=await call("workbench_wiki_rename",{id:a.id,title:"甲改"});
  assert.equal(renamed.refsUpdated,1);
  assert.match((await call("workbench_wiki_get",{id:b.id})).text,/\[\[甲改\]\]/);
  await call("workbench_wiki_delete",{id:a.id});
  const listed=await call("workbench_wiki_trash",{action:"list"});
  assert.equal(listed.items.length,1);
  const back=await call("workbench_wiki_trash",{action:"restore",id:a.id});
  assert.equal(back.title,"甲改");
  assert.equal((await call("workbench_wiki_get",{id:a.id})).title,"甲改");
});
