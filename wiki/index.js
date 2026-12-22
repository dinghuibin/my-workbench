import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { pipeline as streamPipeline } from "node:stream/promises";
import { createStore } from "./store.mjs";
import { createAi } from "./ai.mjs";
import { createActivity } from "./activity.mjs";
import { createPipeline } from "./pipeline.mjs";
import { createLayered } from "./layered.mjs";
import { createModelGate } from "./gate.mjs";
import { upsertBookNote } from "./books.mjs";

const ROOT = fileURLToPath(new URL("../../my-workbench-data/wiki/", import.meta.url));
// 图片一律放 COS，Wiki 正文只存外链；上传脚本来自 tencent-cos-uploader 技能。
const COS_UPLOADER = path.join(os.homedir(), ".agents", "skills", "tencent-cos-uploader", "scripts", "upload_file.py");
const execFileAsync = promisify(execFile);
const API = "/donggong-wiki/api";
const ASSET = "/donggong-wiki/asset/";
const URL_DEFAULT = process.env.MY_WORKBENCH_STRATA_BASE_URL || "http://127.0.0.1:8099/v1/";
const MODEL_DEFAULT = "qwen3.8-flash-next-iq2_xs";
const KEY_REF = "DESKONE_STRATA_API_KEY";
const BROWSER_PEER = "answer";
export const inject = ["webServer", "credentials", "tools", "agents"];
const idRE = /^[a-f0-9]{32}$/;
// 图片 key 必须内容寻址：历史版本里存的是链接，链接指向的对象一旦被覆盖，
// 旧版本就会显示新图（Kyy 的 10.jpg 就是这么被顶掉的）。自定义 key 也补上内容哈希。
export const assetKey = (key, hash, ext) => {
  const suffix = path.extname(key).toLowerCase() || ext;
  const base = suffix && key.toLowerCase().endsWith(suffix) ? key.slice(0, -suffix.length) : key;
  if (base.endsWith(`-${hash.slice(0, 8)}`)) return key;
  return `${base}-${hash.slice(0, 8)}${suffix}`;
};
const supported = new Set(["list","tags","home","query","get","resolve","backlinks","ask","sessionActivity",
  "history","version","revert",
  "pipelineList","pipelineStatus","pipelineCreate","pipelineStart","pipelinePause","pipelinePublish"]);
const failure = (message, status) => Object.assign(new Error(message), {status});
const wikiToolCatalog = new Map(Object.entries({
  query: "按标签、字段或反链筛选原始笔记",
  backlinks: "查引用此笔记的页面",
  ask: "基于 Wiki 笔记回答并标注出处",
  upload_image: "上传图片到 COS 并生成 Markdown 外链",
  rename: "改名并更新双链",
  delete: "将笔记移入回收站",
  trash: "查看回收站或恢复已删除笔记",
  history: "查看修订历史或读取旧版本",
  revert: "回退到指定版本",
  split: "拆分超长笔记",
  pipeline: "生成或管理整理层主题页",
  index_status: "查看索引数量或检测本地模型",
}).map(([name, summary]) => [`workbench_wiki_${name}`, summary]));

const json = (res,status,value) => {
  res.writeHead(status,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store","X-Content-Type-Options":"nosniff"});
  res.end(JSON.stringify(value));
};
const text = (value, max, optional=false) => {
  if (optional && value == null) return undefined;
  if (typeof value !== "string" || value.length > max || (!optional && !value.trim())) throw failure("文字参数无效",400);
  return value;
};
const fieldName = /^[\p{L}\p{M}\p{N}_.-]{1,64}$/u;
const queryArray = (value, name, parse) => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 16) throw failure(`${name} 必须是最多 16 条的列表`, 400);
  return value.map(parse);
};
const queryArgs = (body) => {
  const tags = queryArray(body.tags, "tags", value => text(value,120).trim());
  const notTags = queryArray(body.notTags, "notTags", value => text(value,120).trim());
  const linksTo = queryArray(body.linksTo, "linksTo", value => text(value,800).trim());
  const fields = queryArray(body.fields, "fields", item => {
    if (!item || typeof item.name !== "string" || !fieldName.test(item.name)) throw failure("字段名无效", 400);
    return item.value === undefined ? {name:item.name} : {name:item.name,value:text(item.value,400).trim()};
  });
  if (!tags.length && !notTags.length && !linksTo.length && !fields.length) throw failure("查询至少需要一个筛选条件", 400);
  if (body.sort !== undefined && !["title", "updated"].includes(body.sort)) throw failure("排序只支持 title 或 updated", 400);
  if (body.offset !== undefined && (!Number.isSafeInteger(body.offset) || body.offset < 0)) throw failure("offset 必须是非负整数", 400);
  if (body.limit !== undefined && (!Number.isSafeInteger(body.limit) || body.limit < 1 || body.limit > 2000)) throw failure("limit 必须是 1 到 2000 的整数", 400);
  return {tags,notTags,linksTo,fields,sort:body.sort ?? "title",limit:body.limit ?? 500,offset:body.offset ?? 0};
};
const id = value => {if (typeof value !== "string" || !idRE.test(value)) throw failure("条目编号无效",400); return value;};
const runIdOf = value => {if (typeof value !== "string" || !/^[0-9a-f-]{8,40}$/.test(value)) throw failure("流水线编号无效",400); return value;};
const trustedBrowser = (req, peer) => {
  if (peer?.interactions !== BROWSER_PEER || req.headers["sec-fetch-site"] === "cross-site" || req.headers["x-requested-with"] !== "donggong-wiki") return false;
  try {const origin = new URL(req.headers.origin); return ["http:","https:"].includes(origin.protocol) && origin.host === req.headers.host;} catch {return false;}
};
const bodyOf = async req => {
  if (req.headers["content-type"]?.split(";")[0].trim() !== "application/json") throw failure("仅接受 JSON",415);
  let length = 0; const chunks = [];
  for await (const chunk of req) { length += chunk.length; if (length > 16384) throw failure("请求过大",413); chunks.push(chunk); }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw failure("请求不是有效 JSON",400); }
  if (!body || typeof body !== "object" || Array.isArray(body) || !supported.has(body.action)) throw failure("未知操作",400);
  return body;
};

export function createLocalRequest(credentials, {baseURL=URL_DEFAULT,model,fetcher=fetch}={}) {
  const base = new URL(baseURL);
  if (!["http:","https:"].includes(base.protocol) || ![new URL(URL_DEFAULT).hostname,"127.0.0.1","[::1]","localhost"].includes(base.hostname) || base.username || base.password || base.search || base.hash) throw new Error("仅允许 DeskOne 或回环模型地址");
  const url = new URL("chat/completions",base.href.replace(/\/?$/, "/"));
  const health = new URL("/health",base);
  let cachedModel, expires=0;
  const activeModel = async (signal, refresh=false) => {
    if (model) return model;
    if (!refresh && Date.now()<expires) return cachedModel;
    const timeout = AbortSignal.timeout(2400);
    try {
      const res = await fetcher(health,{redirect:"error",signal:signal?AbortSignal.any([signal,timeout]):timeout});
      const info = res.ok ? await res.json() : (await res.body?.cancel(), null);
      if (typeof info?.model === "string" && /^[a-z0-9._/-]{1,180}$/i.test(info.model)) {
        cachedModel = info.model; expires=Date.now()+30_000;
      }
    } catch { /* A short health check is advisory; actual generation stays on the same host. */ }
    return cachedModel || MODEL_DEFAULT;
  };
  return async (messages,{signal,maxTokens}={}) => {
    const credential = (await credentials?.resolve?.(KEY_REF))?.value;
    if (!credential) throw failure("未配置 DeskOne Strata 凭据",503);
    const deadline = AbortSignal.timeout(65_000);
    const combined = signal?AbortSignal.any([deadline,signal]):deadline;
    const send = name => fetcher(url,{method:"POST",redirect:"error",signal:combined,
      headers:{"Content-Type":"application/json",Authorization:`Bearer ${credential}`},
      body:JSON.stringify({model:name,stream:false,temperature:0.15,max_tokens:Math.min(8000,Math.max(256,Number.isSafeInteger(maxTokens)?maxTokens:1600)),chat_template_kwargs:{enable_thinking:false},messages})});
    let res;
    try {
      const selected = await activeModel(combined);
      res = await send(selected);
      if (res.status===404 && !model) {
        const next = await activeModel(combined,true);
        if (next!==selected) { await res.body?.cancel(); res = await send(next); }
      }
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      throw failure(deadline.aborted?"本地模型请求超时":"本地 Strata 暂不可用",503);
    }
    if (!res.ok) {await res.body?.cancel(); throw failure(`本地 Strata 请求失败（HTTP ${res.status}）`,503);}
    const data = await res.json().catch(()=>null);
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== "string" || !content.trim()) throw failure("本地模型没有返回文本",502);
    return content;
  };
}

export function createDispatch(store,ai,prepare=()=>{},activity=null,pipeline=null,layered=null,curated=null) {
  const curatedStore = curated ?? null;
  // TiddlyWiki 已停用：不再生成指向 /dsh-tiddlywiki/tw/ 的原条目链接（那条路由随插件一起消失）。
  const withOriginal = note => note;
  // 取值可能是 TiddlyWiki 的 20261119121551364 时间戳，也可能是 ISO；统一成可比字符串。
  const stampText = value => {
    const text = typeof value === "string" ? value.trim() : "";
    const m = /^(\d{4})(\d{2})(\d{2})(?:(\d{2})(\d{2})(\d{2}))?/.exec(text);
    if (m) return `${m[1]}-${m[2]}-${m[3]}T${m[4] ?? "00"}:${m[5] ?? "00"}:${m[6] ?? "00"}Z`;
    const at = Date.parse(text);
    return Number.isNaN(at) ? "" : new Date(at).toISOString();
  };
  const noteModified = n => stampText(n.fields?.modified ?? n.source?.modified ?? n.updatedAt ?? n.fields?.created ?? n.source?.created);
  // 「浏览」页是一份去重后的合并视图：同名两层合成一条，筛选时看两层里任意一层命中。
  const listAll = async ({ query, wiki, tag, offset, limit } = {}) => {
    const counts = await layerCounts();
    const all = await (layered ?? store).allNotes();
    const groups = new Map();
    for (const n of all) {
      const group = groups.get(n.title) ?? { raw: null, curated: null };
      if (n.layer === "curated") group.curated = n; else group.raw = n;
      groups.set(n.title, group);
    }
    const q = query ? String(query).toLowerCase() : "";
    const hit = n => !!n
      && (!tag || (n.tags ?? []).some(t => t === tag || t.startsWith(tag + "/")))
      && (!wiki || (n.source?.wiki ?? "") === wiki)
      && (!q || n.title.toLowerCase().includes(q) || String(n.text ?? "").toLowerCase().includes(q) || (n.tags ?? []).join(" ").toLowerCase().includes(q));
    const rows = [];
    for (const group of groups.values()) {
      const rawHit = hit(group.raw), curatedHit = hit(group.curated);
      if (!rawHit && !curatedHit) continue;
      // 两层都命中或只有整理层命中就展示整理层；只有原稿命中时展示原稿，免得筛出来的和看到的不一致。
      rows.push(curatedHit && group.curated ? group.curated : group.raw);
    }
    rows.sort((a, b) => noteModified(b).localeCompare(noteModified(a)) || a.title.localeCompare(b.title, "zh-CN"));
    const size = Math.min(Number.isSafeInteger(limit) && limit > 0 ? limit : 35, 100);
    const start = Math.max(0, Number.isSafeInteger(offset) ? offset : 0);
    const items = rows.slice(start, start + size).map(n => ({
      id: n.id, title: n.title, format: n.format, tags: n.tags ?? [], layer: n.layer,
      source: { wiki: n.source?.wiki ?? "" },
      modified: noteModified(n),
      excerpt: String(n.text ?? "").slice(0, 180),
      ...(n.attachment ? { attachment: { mime: n.attachment.mime, size: n.attachment.size } } : {}),
    }));
    return { items, total: rows.length, counts, wikis: [...new Set(all.map(n => n.source?.wiki).filter(Boolean))], skipped: 0 };
  };
  const withAlternates = async note => {
    if (!note || !curatedStore) return note;
    const other = note.layer === "curated"
      ? await store.resolve(note.title, note.source?.wiki)
      : await curatedStore.resolve(note.title, note.source?.wiki);
    if (!other || other.id === note.id) return note;
    return { ...note, alternates: [{ id: other.id, title: other.title, layer: note.layer === "curated" ? "raw" : "curated", rev: other.rev ?? 1 }] };
  };
  const storeFor = async (noteId) => (curatedStore && await curatedStore.get(noteId)) ? curatedStore : store;
  const layerCounts = async () => {
    const [rawPage, curatedPage] = await Promise.all([store.list({limit:1}), curatedStore ? curatedStore.list({limit:1}) : {total:0}]);
    return { raw: rawPage.total, curated: curatedPage.total };
  };
  const listByLayer = async (layerName, options) => {
    const counts = await layerCounts();
    if (layerName === "curated" && curatedStore) {
      const page = await curatedStore.list(options);
      return { ...page, items: page.items.map(item => ({ ...item, layer: "curated" })), counts };
    }
    if (layerName === "raw" || !curatedStore) {
      const page = await store.list(options);
      return { ...page, items: page.items.map(item => ({ ...item, layer: "raw" })), counts };
    }
    const page = await (layered ?? store).list(options);
    return { ...page, counts };
  };
  const tagList = async (layerName) => {
    const source = layerName === "curated" ? curatedStore : store;
    if (!source || typeof source.tagCounts !== "function") return { layer: layerName, items: [], total: 0 };
    const items = await source.tagCounts();
    // 父标签计数按与列表一致的口径去重重算：一篇笔记挂多个子标签只算一次。
    const notes = typeof source.allNotes === "function" ? await source.allNotes() : [];
    const rolled = new Map();
    for (const note of notes) {
      const roots = new Set();
      for (const tag of note.tags ?? []) roots.add(tag.includes("/") ? tag.slice(0, tag.indexOf("/")) : tag);
      for (const root of roots) rolled.set(root, (rolled.get(root) ?? 0) + 1);
    }
    const merged = items.map(item => ({ ...item, count: rolled.get(item.name) ?? item.count }));
    for (const [name, count] of rolled) if (!merged.some(item => item.name === name)) merged.push({ name, count });
    merged.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, "zh-CN"));
    return { layer: layerName, items: merged, total: merged.length };
  };
  const homeSnapshot = async () => {
    const [rawPage, curatedPage, tags] = await Promise.all([
      store.list({ limit: 12 }),
      curatedStore ? curatedStore.list({ limit: 6 }) : { items: [], total: 0 },
      typeof store.tagCounts === "function" ? store.tagCounts() : [],
    ]);
    return {
      counts: { raw: rawPage.total, curated: curatedPage.total },
      recent: rawPage.items.map(item => ({ ...item, layer: "raw" })),
      curated: curatedPage.items.map(item => ({ ...item, layer: "curated" })),
      tags: tags.slice(0, 80),
      tagTotal: tags.length,
      updatedAt: rawPage.items[0]?.modified ?? "",
    };
  };
  return async (body) => {
    switch(body.action) {
      case "list": return body.layer === "curated" || body.layer === "raw"
        ? listByLayer(body.layer, {query:text(body.query,400,true),wiki:text(body.wiki,180,true),tag:text(body.tag,120,true),offset:body.offset,limit:body.limit})
        : listAll({query:text(body.query,400,true),wiki:text(body.wiki,180,true),tag:text(body.tag,120,true),offset:body.offset,limit:body.limit});
      case "tags": return tagList(body.layer === "curated" ? "curated" : "raw");
      // The Markdown block and the agent tool use the same predicates.
      case "query": return (body.layer === "curated" && curatedStore ? curatedStore : store).query(queryArgs(body));
      case "home": return homeSnapshot();
      case "get": return withAlternates(await (layered ?? store).get(id(body.id)));
      case "resolve": return withAlternates(await (layered ?? store).resolve(text(body.title,800),text(body.wiki,180,true)));
      case "backlinks": return (layered ?? store).backlinks(id(body.id));
      case "history": return (await storeFor(body.id)).history(id(body.id));
      case "version": return (await storeFor(body.id)).version(id(body.id), Number(body.rev));
      case "revert": {
        const target = await storeFor(body.id);
        if (target !== store) throw failure("整理层只由流水线更新，不能直接回滚", 403);
        return withOriginal(await store.revert(id(body.id), Number(body.rev), body.expectedRev === undefined ? undefined : Number(body.expectedRev)));
      }
      case "ask": return ai.ask(text(body.question,2000));
      case "sessionActivity":
        if (!activity) throw failure("本会话记录暂不可用",503);
        return activity.list(text(body.session,200));
      case "pipelineList": return pipeline ? pipeline.list() : { runs: [] };
      case "pipelineStatus": return pipeline ? pipeline.status(body.id ? runIdOf(body.id) : undefined) : null;
      case "pipelineCreate": return pipeline ? pipeline.create({ title: text(body.title,120), query: text(body.query,200,true), ids: body.ids, maxNotes: body.maxNotes, maxGaps: body.maxGaps }) : Promise.reject(failure("流水线不可用",503));
      case "pipelineStart": if (!pipeline) throw failure("流水线不可用",503); return pipeline.start(body.id ? runIdOf(body.id) : undefined);
      case "pipelinePause": if (!pipeline) throw failure("流水线不可用",503); return pipeline.pause();
      case "pipelinePublish": if (!pipeline) throw failure("流水线不可用",503); return pipeline.publish(runIdOf(body.id));
      default: throw failure("未知操作",400);
    }
  };
}

export function apply(ctx,config={}) {
  const root = path.resolve(config.dataRoot || process.env.DONGGONG_WIKI_DATA || ROOT);
  const store = createStore(root);
  const curated = createStore(path.join(root, "curated"));
  const layered = createLayered({ raw: store, curated });
  const activity = createActivity(root);
  const request = createLocalRequest(ctx.credentials,{baseURL:config.baseURL || process.env.DONGGONG_WIKI_STRATA_URL || URL_DEFAULT,model:config.model || process.env.DONGGONG_WIKI_STRATA_MODEL});
  const gate = createModelGate();
  const aiRequest = (messages, options) => gate.run(() => request(messages, options), options);
  const pipelineRequest = (messages, options) => gate.runIdle(() => request(messages, options), options);
  const aiStore = { get: (id) => store.get(id), allNotes: () => store.allNotes(), search: (query, options) => layered.search(query, options) };
  const ai = createAi({dataRoot:root,store:aiStore,request:aiRequest});
  const pipeline = createPipeline({ dataRoot: root, store, curated, request: pipelineRequest, isBusy: async () => { const s = gate.status(); return s.active > 0 || s.queued > 0; } });
  const dispatch = createDispatch(store,ai,undefined,activity,pipeline,layered,curated);
  // 对外服务：别的插件（「我的书架」）要把书落进 Wiki 时调用这里，
  // 走的是同一份 store——版本历史、索引页、标签统计都和手写笔记一致。
  ctx.effect(() => ctx.provide("donggongWiki", {
    importBook: (book) => upsertBookNote(store, book),
  }), "donggong-wiki: service");
  ctx.effect(() => () => ai.close(), "donggong-wiki: stop background queue");
  ctx.effect(() => () => pipeline.close(), "donggong-wiki: stop pipeline");
  ctx.effect(() => ctx.webServer.register({kind:"exact",auth:"required",path:API,async handler(req,res,peer) {
    if (!trustedBrowser(req,peer)) return json(res,403,{ok:false,error:"仅限同源 Wiki 页面"});
    if (req.method !== "POST") return json(res,405,{ok:false,error:"仅支持 POST"});
    try { json(res,200,await dispatch(await bodyOf(req))); }
    catch (error) {
      const code = Number.isInteger(error?.status) && error.status>=400 && error.status<=599 ? error.status : 500;
      if (code===500) ctx.logger?.warn?.("donggong-wiki: %s",error?.code ?? error?.name ?? "error");
      json(res,code,{ok:false,error:code===500?"Wiki 操作失败，请重试":error.message});
    }
  }}), "donggong-wiki: API");
  ctx.effect(() => ctx.webServer.register({kind:"prefix",auth:"required",path:ASSET.slice(0, -1),async handler(req,res,peer) {
    if (peer?.interactions !== BROWSER_PEER || req.headers["sec-fetch-site"] === "cross-site") return json(res,403,{ok:false,error:"仅限 Wiki 浏览器"});
    if (req.method !== "GET") return json(res,405,{ok:false,error:"仅支持 GET"});
    const pathname = String(req.url ?? "").split("?")[0];
    const key = pathname.slice(ASSET.length);
    if (!pathname.startsWith(ASSET) || !idRE.test(key)) return json(res,404,{ok:false,error:"附件不存在"});
    let asset;
    try {
      asset = await store.asset(key);
      if (!asset) return json(res,404,{ok:false,error:"附件不存在"});
      const name = encodeURIComponent(asset.title.toWellFormed()).replace(/['()*]/g,c=>"%"+c.charCodeAt(0).toString(16));
      res.writeHead(200,{"Content-Type":"application/octet-stream","Content-Disposition":`attachment; filename*=UTF-8''${name}`,"Content-Length":asset.stat.size,"Cache-Control":"no-store","X-Content-Type-Options":"nosniff","Content-Security-Policy":"sandbox"});
      await streamPipeline(asset.handle.createReadStream(),res);
    } catch { if (!res.headersSent) json(res,500,{ok:false,error:"附件读取失败"}); else if (!res.destroyed) res.destroy(); }
    finally { await asset?.handle.close().catch(()=>{}); }
  }}), "donggong-wiki: attachments");
  const sessionOf = exec => {
    const value = exec?.agent?.id;
    return typeof value === "string" && value ? value.slice(0,200) : undefined;
  };
  const noteTool = (name, description, parameters, run, schema) => ctx.effect(() => ctx.tools.register({
    name, description, parameters,
    output: { schema, render(_args, result) { return [{ type: "text", text: JSON.stringify(result) }]; } },
    async execute(args, exec) { return run(args ?? {}, sessionOf(exec), exec?.agent); },
  }), `donggong-wiki: ${name}`);

  const writingStyle = "默认写作风格：结论或定义先行，按内容分节（从 ## 开始，不重复页头标题，短文不硬凑章节）。语言简洁，删掉重复和套话，保留适用条件、例外、来源和不确定性。";
  const queryStrings = (description, maxLength) => ({type:"array", description, maxItems:16, items:{type:"string",minLength:1,maxLength}});
  noteTool("workbench_wiki_query",
    "Filter original Wiki notes by tags, field values, or backlinks. All conditions must match; set at least one filter. Returns a page and its total. Link titles as `[标题](donggong-wiki:note/<id>)`.",
    {type:"object", additionalProperties:false, properties:{
      tags:queryStrings("Required tags. Append * to include descendants (Book*).",120),
      notTags:queryStrings("Any matching tag excludes the note; * includes descendants.",120),
      linksTo:queryStrings("Titles these notes must explicitly link to with a Wiki double link.",800),
      fields:{type:"array",maxItems:16,items:{type:"object",required:["name"],additionalProperties:false,properties:{
        name:{type:"string",maxLength:64},value:{type:"string",maxLength:400,description:"Exact whole value, ignoring case. Omit to require a non-empty field."},
      }}},
      sort:{enum:["title","updated"]}, offset:{type:"integer",minimum:0,description:"Start at 0; use nextOffset for the next page."},
      limit:{type:"integer",minimum:1,maximum:100,description:"Results per page; defaults to 20."},
    }},
    async args => {
      const offset = args.offset ?? 0, limit = args.limit ?? 20;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw failure("limit 必须是 1 到 100 的整数", 400);
      const {items,total} = await dispatch({...args,action:"query",layer:"raw",offset,limit});
      return {items,total,nextOffset:offset + items.length < total ? offset + items.length : null};
    },
    {type:"object",required:["items","total","nextOffset"],properties:{
      items:{type:"array",items:{type:"object",required:["id","title"],properties:{id:{type:"string"},title:{type:"string"}}}},
      total:{type:"integer"},nextOffset:{oneOf:[{type:"integer"},{type:"null"}]},
    }});

  noteTool("workbench_wiki_search",
    "Search the local 东宫 Wiki — the reusable, objective, impersonal knowledge library — by title, tags and body. Returns matching note ids, titles, tags and excerpts. Not the user's personal work/projects/plans/todos (those are My Workbench notes: workbench_notes). Use this instead of TiddlyWiki for 东宫 Wiki.向用户回报结果时，标题写成可点开的深链接 `[标题](donggong-wiki:note/<id>)`，不要给 `/...` 文件路径。",
    { type: "object", properties: { query: { type: "string", maxLength: 400 }, limit: { type: "number" } }, required: ["query"], additionalProperties: false },
    async (args, sessionId) => {
      const found = await layered.search(args.query, { limit: args.limit });
      await activity.record({ sessionId, action: "searched", id: "", title: String(args.query).slice(0, 120) });
      return { results: found.map(n => ({ id: n.id, title: n.title, layer: n.layer, tags: n.tags ?? [], excerpt: String(n.excerpt ?? "").slice(0, 500) })) };
    },
    { type: "object", properties: { results: { type: "array", items: { type: "object", properties: { id: { type: "string" }, title: { type: "string" }, layer: { type: "string" }, tags: { type: "array", items: { type: "string" } }, excerpt: { type: "string" } }, required: ["id", "title"], additionalProperties: false } } }, required: ["results"], additionalProperties: false });

  noteTool("workbench_wiki_get",
    "Read one 东宫 Wiki note by id or exact title, including its Markdown body, tags, revision and source.向用户回报时，标题写成可点开的深链接 `[标题](donggong-wiki:note/<id>)`，不要给 `/...` 文件路径。",
    { type: "object", properties: { id: { type: "string" }, title: { type: "string" }, maxChars: { type: "number" } }, additionalProperties: false },
    async (args, sessionId) => {
      const note = args.id ? await layered.get(args.id) : await layered.resolve(String(args.title ?? ""));
      if (!note) throw failure("没有找到这篇笔记", 404);
      const limit = Number.isSafeInteger(args.maxChars) ? Math.min(120000, Math.max(200, args.maxChars)) : 12000;
      await activity.record({ sessionId, action: "read", id: note.id, title: note.title });
      return { id: note.id, title: note.title, layer: note.layer, tags: note.tags ?? [], rev: note.rev ?? 1, format: note.format, source: note.source,
        text: note.text.slice(0, limit), truncated: note.text.length > limit };
    },
    { type: "object", properties: { id: { type: "string" }, title: { type: "string" }, layer: { type: "string" }, tags: { type: "array", items: { type: "string" } }, rev: { type: "number" }, format: { type: "string" }, text: { type: "string" }, truncated: { type: "boolean" }, source: { type: "object" } }, required: ["id", "title", "rev", "text"], additionalProperties: true });

  noteTool("workbench_wiki_write",
    "新建或替换东宫 Wiki 笔记。新建时同名同内容复用，不同内容拒绝；更新传 id 和上次读到的 expectedRev。" + writingStyle + " 只收可复用、客观、去个人化的知识（概念、书、调研、方案、约定、决策）；我的工作、项目、计划、待办、时间线、复盘和个人想法写「我的工作台 → 笔记」（workbench_note_create / workbench_notes / workbench_note_update），不要写进 Wiki。日记去 Trilium Journal。标签用 1–2 个主题（用了子标签就不挂父标签）和 ws/<当前工作区>，细则用 get 查《东宫 Wiki 标签约定》。实体用 [[双链]]；图片先按需加载 workbench_wiki_upload_image 生成 HTTPS 外链。回复用 [标题](donggong-wiki:note/<id>)。",
    { type: "object", properties: { id: { type: "string" }, title: { type: "string" }, text: { type: "string", maxLength: 200000 }, tags: { type: "array", items: { type: "string" } }, expectedRev: { type: "number" } }, required: ["text"], additionalProperties: false },
    async (args, sessionId) => {
      if (args.id) {
        const updated = await store.update(args.id, { title: args.title, text: args.text, tags: args.tags, expectedRev: args.expectedRev });
        await activity.record({ sessionId, action: "updated", id: updated.id, title: updated.title });
        return { id: updated.id, title: updated.title, rev: updated.rev ?? 1, action: "updated" };
      }
      const result = await store.create({ title: args.title, text: args.text, tags: args.tags, source: "会话新建" });
      await activity.record({ sessionId, action: "created", id: result.note.id, title: result.note.title });
      return { id: result.note.id, title: result.note.title, rev: result.note.rev ?? 1, action: result.reused ? "unchanged" : "created" };
    },
    { type: "object", properties: { id: { type: "string" }, title: { type: "string" }, rev: { type: "number" }, action: { type: "string", enum: ["created", "updated", "unchanged"] } }, required: ["id", "title", "rev", "action"], additionalProperties: false });

  noteTool("workbench_wiki_upload_image",
    "把一张本地图片上传到腾讯云 COS，返回可直接写进正文的 Markdown。Wiki 正文只存外链，不保存二进制；写笔记时先调这个再贴返回值。key 一定是内容寻址的（自定义 key 也会补上内容哈希），所以同一个 key 的图片永远不会被改写、历史版本不会串图。",
    { type: "object", properties: {
      path: { type: "string", maxLength: 1024, description: "本机图片的绝对路径（png/jpg/webp/gif）" },
      key: { type: "string", maxLength: 300, description: "可选：自定义 COS object key（会自动追加内容哈希，如 wiki/models/Kyy/10-3f2a1b9c.jpg）；默认 wiki/img/<hash>.<ext>" },
    }, required: ["path"], additionalProperties: false },
    async (args) => {
      const file = path.resolve(String(args.path ?? ""));
      const stat = await fs.promises.stat(file).catch(() => null);
      if (!stat?.isFile()) throw new Error("不是可读的文件");
      if (stat.size > 50 * 1024 * 1024) throw new Error("图片超过 50MB，先压缩");
      const hash = createHash("sha1").update(await fs.promises.readFile(file)).digest("hex").slice(0, 16);
      const ext = (path.extname(file) || ".png").toLowerCase();
      const key = args.key ? assetKey(String(args.key), hash, ext) : `wiki/img/${hash}${ext}`;
      const { stdout } = await execFileAsync("python3", [COS_UPLOADER, file, "--key", key], { timeout: 180000, maxBuffer: 4 * 1024 * 1024 });
      const line = String(stdout).split("\n").map((row) => row.trim()).find((row) => row.includes("\t"));
      if (!line) throw new Error("上传脚本没有返回结果");
      const [status, objectKey, url] = line.split("\t");
      if (!/^https?:\/\//.test(url ?? "")) throw new Error("上传脚本返回的地址无效");
      return { url, key: objectKey, status, markdown: `![](${url})` };
    },
    { type: "object", properties: { url: { type: "string" }, key: { type: "string" }, status: { type: "string" }, markdown: { type: "string" } }, required: ["url", "key", "status", "markdown"], additionalProperties: false });

  noteTool("workbench_wiki_append",
    "Append Markdown to an existing 东宫 Wiki note (reusable, objective, impersonal knowledge; not the user's personal work, plans or todos — those go to My Workbench notes via workbench_note_update). Optionally insert at the end of a heading section. " + writingStyle + " 追加时沿用原文结构，不重写无关段落。",
    { type: "object", properties: { id: { type: "string" }, text: { type: "string", maxLength: 200000 }, heading: { type: "string" } }, required: ["id", "text"], additionalProperties: false },
    async (args, sessionId) => {
      const updated = await store.append(args.id, { text: args.text, heading: args.heading });
      await activity.record({ sessionId, action: "appended", id: updated.id, title: updated.title });
      return { id: updated.id, title: updated.title, rev: updated.rev ?? 1 };
    },
    { type: "object", properties: { id: { type: "string" }, title: { type: "string" }, rev: { type: "number" } }, required: ["id", "title", "rev"], additionalProperties: false });

  noteTool("workbench_wiki_delete",
    "Move a 东宫 Wiki note to the local trash (recoverable). Requires its id; pass expectedRev to avoid deleting a note someone just changed.",
    { type: "object", properties: { id: { type: "string" }, expectedRev: { type: "number" } }, required: ["id"], additionalProperties: false },
    async (args, sessionId) => {
      const removed = await store.remove(args.id, { expectedRev: args.expectedRev });
      await activity.record({ sessionId, action: "deleted", id: removed.id, title: removed.title });
      return { id: removed.id, title: removed.title, deletedAt: removed.deletedAt };
    },
    { type: "object", properties: { id: { type: "string" }, title: { type: "string" }, deletedAt: { type: "string" } }, required: ["id", "title", "deletedAt"], additionalProperties: false });

  noteTool("workbench_wiki_trash",
    "List the local trash or restore a deleted note by id. Restoring brings back its Markdown body and tags.",
    { type: "object", properties: { action: { type: "string", enum: ["list", "restore"] }, id: { type: "string" }, limit: { type: "number" } }, required: ["action"], additionalProperties: false },
    async (args, sessionId) => {
      if (args.action === "restore") {
        const note = await store.restore(id(args.id));
        await activity.record({ sessionId, action: "restored", id: note.id, title: note.title });
        return { action: "restored", id: note.id, title: note.title, rev: note.rev ?? 1 };
      }
      const limit = Number.isSafeInteger(args.limit) ? Math.min(200, Math.max(1, args.limit)) : 50;
      const { items } = await store.trash();
      return { action: "list", items: items.slice(0, limit) };
    },
    { type: "object", properties: { action: { type: "string" }, id: { type: "string" }, title: { type: "string" }, rev: { type: "number" }, items: { type: "array", items: { type: "object" } } }, required: ["action"], additionalProperties: true });

  noteTool("workbench_wiki_rename",
    "Rename a 东宫 Wiki note and, by default, update [[wiki links]] that point at its old title. Refuses a title already used by another note.",
    { type: "object", properties: { id: { type: "string" }, title: { type: "string" }, updateRefs: { type: "boolean" } }, required: ["id", "title"], additionalProperties: false },
    async (args, sessionId) => {
      const result = await store.rename(args.id, { title: args.title, updateRefs: args.updateRefs !== false });
      await activity.record({ sessionId, action: "renamed", id: result.id, title: result.title });
      return result;
    },
    { type: "object", properties: { id: { type: "string" }, title: { type: "string" }, rev: { type: "number" }, refsUpdated: { type: "number" }, refsSkipped: { type: "number" } }, required: ["id", "title"], additionalProperties: false });

  noteTool("workbench_wiki_backlinks",
    "List notes that link to a 东宫 Wiki note via [[title]] or [[display|title]], so you can see what a rename or merge would affect.",
    { type: "object", properties: { id: { type: "string" }, title: { type: "string" }, limit: { type: "number" } }, additionalProperties: false },
    async (args, sessionId) => {
      const note = args.id ? await layered.get(args.id) : await layered.resolve(String(args.title ?? ""));
      if (!note) throw failure("没有找到这篇笔记", 404);
      const { items } = await layered.backlinks(note.id);
      const limit = Number.isSafeInteger(args.limit) ? Math.min(50, Math.max(1, args.limit)) : 20;
      await activity.record({ sessionId, action: "read", id: note.id, title: note.title });
      return { id: note.id, title: note.title, items: items.slice(0, limit).map(({ id: noteId, title: noteTitle, source }) => ({ id: noteId, title: noteTitle, wiki: source?.wiki })) };
    },
    { type: "object", properties: { id: { type: "string" }, title: { type: "string" }, items: { type: "array", items: { type: "object" } } }, required: ["id", "title", "items"], additionalProperties: false });

  ctx.effect(() => ctx.tools.register({
    name: "workbench_wiki_pipeline",
    description: "Build a topic page with the local single-threaded pipeline (extract facts → resolve gaps → verify against sources → organize). The finished page is written straight into the curated layer (整理层) tagged 主题页, with no human gate; rerunning republishes the same page. Actions: create (title, optional query/ids), list, status, start, pause, publish.",
    parameters: { type: "object", properties: {
      action: { type: "string", enum: ["create", "list", "status", "start", "pause", "publish"] },
      id: { type: "string" }, title: { type: "string" }, query: { type: "string" },
      ids: { type: "array", items: { type: "string" } }, maxNotes: { type: "number" }, maxGaps: { type: "number" },
    }, required: ["action"], additionalProperties: false },
    output: { schema: { type: "object", additionalProperties: true }, render(_args, result) { return [{ type: "text", text: JSON.stringify(result) }]; } },
    async execute(args) {
      const action = args?.action;
      if (action === "create") return pipeline.create({ title: args.title, query: args.query, ids: args.ids, maxNotes: args.maxNotes, maxGaps: args.maxGaps });
      if (action === "list") return pipeline.list();
      if (action === "status") return pipeline.status(args?.id);
      if (action === "start") return pipeline.start(args?.id);
      if (action === "pause") return pipeline.pause();
      if (action === "publish") return pipeline.publish(args?.id);
      throw failure("未知的流水线操作", 400);
    },
  }), "donggong-wiki: pipeline tool");

  noteTool("workbench_wiki_ask",
    "Ask the local wiki a question. The local model answers only from retrieved notes (curated layer first), with numbered citations.",
    { type: "object", properties: { question: { type: "string" } }, required: ["question"], additionalProperties: false },
    async (args, sessionId) => {
      const question = String(args.question ?? "").trim();
      if (!question) throw failure("请输入问题", 400);
      const result = await ai.ask(question);
      await activity.record({ sessionId, action: "searched", id: result.sources[0]?.id ?? "", title: question.slice(0, 120) });
      return { answer: result.answer, sources: result.sources.map((source) => ({ id: source.id, title: source.title, wiki: source.wiki ?? null, excerpt: source.excerpt })) };
    },
    { type: "object", properties: { answer: { type: "string" }, sources: { type: "array", items: { type: "object" } } }, required: ["answer", "sources"], additionalProperties: false });

  noteTool("workbench_wiki_split",
    "Split an oversized 东宫 Wiki note (>100KB) into linked pages at line boundaries. Each part stays under the page cap and links to its neighbours; the original becomes part 1.",
    { type: "object", properties: { id: { type: "string" }, maxBytes: { type: "number" } }, required: ["id"], additionalProperties: false },
    async (args, sessionId) => {
      const result = await store.split(args.id, Number.isSafeInteger(args.maxBytes) ? { maxBytes: args.maxBytes } : {});
      await activity.record({ sessionId, action: "updated", id: result.originalId, title: result.parts[0]?.title ?? args.id });
      return result;
    },
    { type: "object", properties: { originalId: { type: "string" }, parts: { type: "array", items: { type: "object" } } }, required: ["originalId", "parts"], additionalProperties: false });

 noteTool("workbench_wiki_history",
    "List a 东宫 Wiki note's saved versions (newest first), or pass rev to read one version's full text. Every overwrite, append, rename and delete stores the previous content first.",
    { type: "object", properties: { id: { type: "string" }, rev: { type: "number" } }, required: ["id"], additionalProperties: false },
    async (args, sessionId) => {
      const note = await store.get(args.id);
      if (Number.isSafeInteger(args.rev) && args.rev > 0) {
        const version = await store.version(args.id, args.rev);
        if (!version) throw failure("没有这个历史版本", 404);
        await activity.record({ sessionId, action: "read", id: args.id, title: version.title });
        return { id: args.id, rev: version.rev, title: version.title, savedAt: version.savedAt, reason: version.reason, text: version.text };
      }
      const { items } = await store.history(args.id);
      await activity.record({ sessionId, action: "read", id: args.id, title: note?.title ?? args.id });
      return { id: args.id, title: note?.title ?? "", currentRev: note?.rev ?? null, items };
    },
    { type: "object", properties: { id: { type: "string" }, title: { type: "string" }, currentRev: { type: "number" }, rev: { type: "number" }, savedAt: { type: "string" }, reason: { type: "string" }, text: { type: "string" }, items: { type: "array", items: { type: "object" } } }, required: ["id"], additionalProperties: false });

  noteTool("workbench_wiki_revert",
    "Restore a previous version of a 东宫 Wiki note. The current content is saved as a new version first, so reverting is itself undoable.",
    { type: "object", properties: { id: { type: "string" }, rev: { type: "number" }, expectedRev: { type: "number" } }, required: ["id", "rev"], additionalProperties: false },
    async (args, sessionId) => {
      if (!Number.isSafeInteger(args.rev) || args.rev < 1) throw failure("版本号无效", 400);
      const reverted = await store.revert(args.id, args.rev, Number.isSafeInteger(args.expectedRev) ? args.expectedRev : undefined);
      await activity.record({ sessionId, action: "updated", id: reverted.id, title: reverted.title });
      return { id: reverted.id, title: reverted.title, rev: reverted.rev ?? 1, revertedTo: args.rev };
    },
    { type: "object", properties: { id: { type: "string" }, title: { type: "string" }, rev: { type: "number" }, revertedTo: { type: "number" } }, required: ["id", "title", "rev", "revertedTo"], additionalProperties: false });

  let probe, lastProbe;
  ctx.effect(() => ctx.tools.register({
    name:"workbench_wiki_index_status",
    description:"Get Wiki note counts for both layers, and optionally test the private-LAN model using a fixed synthetic prompt. No Wiki content or model text is returned.",
    parameters:{type:"object",properties:{checkModel:{type:"boolean",description:"Run one synthetic Strata smoke test when the model is idle."}},additionalProperties:false},
    output:{schema:{type:"object",properties:{notes:{type:"number"},curated:{type:"number"},modelCheck:{type:"string",enum:["ok","unavailable","busy"]}},required:["notes","curated"],additionalProperties:false},render(_args,result){return [{type:"text",text:JSON.stringify(result)}];}},
    async execute(args){
      const [list,curatedList]=await Promise.all([store.list({limit:1}),curated.list({limit:1})]);
      const counts={notes:list.total,curated:curatedList.total};
      if (!args?.checkModel) return counts;
      if (gate.status().active > 0) return {...counts,modelCheck:"busy"};
      if (lastProbe && Date.now()-lastProbe.time<30_000) return {...counts,modelCheck:lastProbe.result};
      probe ??= request([{role:"user",content:"这是连通性测试。只回复 WIKI-LOCAL-OK，不需要解释。"}])
        .then(response=>response.includes("WIKI-LOCAL-OK")?"ok":"unavailable",()=>"unavailable")
        .then(result=>{lastProbe={time:Date.now(),result};return result;}).finally(()=>{probe=undefined;});
      return {...counts,modelCheck:await probe};
    },
  }), "donggong-wiki: status tool");
  return { activity, getNote: id => layered.get(id), toolCatalog: [...wikiToolCatalog].map(([name, summary]) => ({ name, summary, group: "wiki" })) };
}
