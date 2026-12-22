import {test} from "node:test";
import assert from "node:assert/strict";
import {createLocalRequest,createDispatch,apply} from "./index.js";
import {promises as fs} from "node:fs";
import os from "node:os";
import path from "node:path";
import {Readable} from "node:stream";

test("local request never redirects and discovers the active Strata model",async()=>{
  assert.throws(()=>createLocalRequest(null,{baseURL:"https://example.com/"}),/仅允许/);
  const seen=[];
  const request=createLocalRequest({resolve:async()=>({value:"test-key"})},{fetcher:async(u,options)=>{
    seen.push([u.pathname,options]);
    return Response.json(u.pathname==="/health" ? {model:"live-model"} : {choices:[{message:{content:"ok"}}]});
  }});
  assert.equal(await request([{role:"user",content:"question"}]),"ok");
  assert.equal(seen[0][1].headers,undefined);
  assert.equal(JSON.parse(seen[1][1].body).model,"live-model");
  assert.equal(seen[1][1].redirect,"error");
});

test("host dispatch validates private operations and does not expose writes",async()=>{
  const s={get:async(id)=>({id}),list:async()=>({total:0})};
  const a={ask:async(q)=>({q})};
  const dispatch=createDispatch(s,a);
  const id="a".repeat(32);
  await assert.rejects(dispatch({action:"get",id:"../../x"}),{status:400});
  await assert.rejects(dispatch({action:"write",id}),{status:400});
  await assert.rejects(dispatch({action:"queue",ids:[id,id]}),{status:400});
});

test("home and tags summarize layers and pass the tag filter through",async()=>{
  const seen=[];
  const id="b".repeat(32);
  const store={
    list:async(options={})=>{seen.push(options); return {items:[{id,title:"甲",tags:["运维"],modified:"2026-01-02T03:04:05.000Z"}],total:5};},
    tagCounts:async()=>[{name:"运维",count:2},{name:"显卡",count:1}],
  };
  const curated={list:async()=>({items:[],total:1})};
  const dispatch=createDispatch(store,{ask:async()=>({})},undefined,null,null,null,curated);
  const home=await dispatch({action:"home"});
  assert.equal(home.counts.raw,5);
  assert.equal(home.counts.curated,1);
  assert.equal(home.recent[0].layer,"raw");
  assert.deepEqual(home.tags[0],{name:"运维",count:2});
  assert.equal(home.tagTotal,2);
  assert.equal((await dispatch({action:"tags",layer:"curated"})).items.length,0);
  assert.equal((await dispatch({action:"tags",layer:"raw"})).total,2);
  await dispatch({action:"list",layer:"raw",tag:"运维"});
  assert.equal(seen.at(-1).tag,"运维");
  await assert.rejects(dispatch({action:"list",tag:5}),{status:400});
});

test("route accepts only authenticated, same-origin browser peers",async t=>{
  const dataRoot=await fs.mkdtemp(path.join(os.tmpdir(),"donggong-host-"));
  const cleanup=[], routes=[];
  apply({effect:start=>cleanup.push(start()),webServer:{register:route=>{routes.push(route); return ()=>{};}},tools:{register:()=>()=>{}},provide:()=>()=>{}},{dataRoot});
  t.after(async()=>{for (const close of cleanup.reverse()) await close(); await fs.rm(dataRoot,{recursive:true,force:true});});
  const api=routes.find(r=>r.path==="/donggong-wiki/api");
  assert.equal(api.auth,"required");
  const invoke = async (headers={},peer={interactions:"answer"})=>{
    const req=Readable.from([Buffer.from(JSON.stringify({action:"list"}))]);
    req.headers={"content-type":"application/json",origin:"http://wiki.test",host:"wiki.test","x-requested-with":"donggong-wiki",...headers};
    req.method="POST";
    let code, value;
    await api.handler(req,{writeHead:c=>{code=c;},end:raw=>{value=JSON.parse(raw);}},peer);
    return [code,value];
  };
  assert.equal((await invoke({origin:"https://elsewhere.test"}))[0],403);
  assert.equal((await invoke({"x-requested-with":"other"}))[0],403);
  assert.equal((await invoke({},{interactions:"none"}))[0],403);
  assert.deepEqual(await invoke(),[200,{items:[],total:0,wikis:[],skipped:0,counts:{raw:0,curated:0}}]);
});

test("wiki exposes its advanced tool catalog for workbench_tools and has no separate gateway", async t => {
  const dataRoot=await fs.mkdtemp(path.join(os.tmpdir(),"donggong-tool-catalog-"));
  const cleanup=[], tools=new Map();
  const wiki=apply({
    effect:start=>cleanup.push(start()),
    agents:{list:()=>[]},
    on:()=>()=>{},
    tools:{register:tool=>{tools.set(tool.name,tool); return ()=>tools.delete(tool.name);}},
    webServer:{register:()=>()=>{}}, provide:()=>()=>{},
  },{dataRoot});
  t.after(async()=>{for (const close of cleanup.reverse()) await close(); await fs.rm(dataRoot,{recursive:true,force:true});});
  assert.equal(wiki.toolCatalog.length,12);
  assert.ok(wiki.toolCatalog.every(item=>item.group==="wiki" && item.name.startsWith("workbench_wiki_")));
  assert.equal(tools.has("workbench_wiki_tools"),false);
  assert.equal([...tools.keys()].filter(name=>name.startsWith("workbench_wiki_")).length,16);
  const listed=wiki.toolCatalog.map(item=>item.name).sort();
  assert.equal(listed.includes("workbench_wiki_search"),false);
  assert.ok(listed.includes("workbench_wiki_history"));
});
