import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync, promises as fs} from "node:fs";
import {fileURLToPath} from "node:url";
import os from "node:os";
import path from "node:path";
import {createStore} from "./store.mjs";
import {createDispatch} from "./index.js";

// 客户端的查询块解析器夹在标记里，抽出来单跑；改签名要同步这里。
const source = readFileSync(fileURLToPath(new URL("../client.wiki.js", import.meta.url)), "utf8");
const begin = source.indexOf("// <query-spec:begin>");
const end = source.indexOf("// </query-spec:end>");

test("client.js 保留查询块解析器与标记", () => {
  assert.ok(begin > 0 && end > begin, "找不到 <query-spec:begin>/<query-spec:end> 标记");
});

const block = source.slice(source.indexOf("\n", begin) + 1, end);
const {parseQuerySpec} = new Function(block + "\nreturn { parseQuerySpec };")();

test("查询块：默认值", () => {
  const spec = parseQuerySpec("");
  assert.deepEqual(spec.tags, []);
  assert.deepEqual(spec.columns, ["title", "author", "category"]);
  assert.equal(spec.sort, "title");
  assert.equal(spec.limit, 500);
  assert.equal(spec.display, "table");
  assert.equal(spec.errors.length, 1);
});

test("查询块：标签可重复、可用逗号和中文逗号", () => {
  const spec = parseQuerySpec("tag: Book*\ntags: Planning，completed\nnotag: Book/书单");
  assert.deepEqual(spec.tags, ["Book*", "Planning", "completed"]);
  assert.deepEqual(spec.notTags, ["Book/书单"]);
});

test("查询块：分组、中文列名、排序与上限", () => {
  const spec = parseQuerySpec(["group: Planning=待读, Completed=读完", "columns: 书名, 作者, 豆瓣", "sort: updated", "limit: 80"].join("\n"));
  assert.deepEqual(spec.group, [{tag: "Planning", label: "待读"}, {tag: "Completed", label: "读完"}]);
  assert.deepEqual(spec.columns, ["title", "author", "link"]);
  assert.equal(spec.sort, "updated");
  assert.equal(spec.limit, 80);
});

test("查询块：语法错误包含行号，不会被当成无条件查询", () => {
  const spec = parseQuerySpec(["# 注释", "tga: Book*", "field: author", "links-to: @self", "sort: nope", "limit: 2x"].join("\n"));
  assert.deepEqual(spec.errors.map(error => error.slice(0, 4)), ["第 2 ", "第 3 ", "第 4 ", "第 5 ", "第 6 "]);
  assert.equal(spec.limit, 500);
});

test("查询块：组合标签、多个目标和字段，@self 用当前笔记标题", () => {
  const spec = parseQuerySpec(["tag: Book*", "notag: Completed", "links-to: @self", "links-to: 标题，含逗号", "field: author=A=B", "has-field: isbn"].join("\n"), "当前页");
  assert.deepEqual(spec.errors, []);
  assert.deepEqual(spec.tags, ["Book*"]);
  assert.deepEqual(spec.notTags, ["Completed"]);
  assert.deepEqual(spec.linksTo, ["当前页", "标题，含逗号"]);
  assert.deepEqual(spec.fields, [{name:"author", value:"A=B"}, {name:"isbn"}]);
});

test("store.query：标签族、排除、排序与作者回填", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "donggong-query-"));
  try {
    const store = createStore(root);
    await store.create({title: "《甲》", text: "- 作者：张三\n\n正文", tags: ["Book", "Planning"]});
    await store.create({title: "《乙》", text: "没有作者字段", tags: ["Book/传记"]});
    await store.create({title: "书单", text: "列表", tags: ["Book/书单"]});
    await store.create({title: "无关", text: "x", tags: ["Other"]});
    const page = await store.query({tags: ["Book*"], notTags: ["Book/书单"]});
    assert.equal(page.total, 2);
    assert.deepEqual(page.items.map(item => item.title), ["《甲》", "《乙》"]);
    assert.equal(page.items[0].fields.author, "张三");
    assert.equal(page.items[1].fields.author, "");
    const exact = await store.query({tags: ["Book"]});
    assert.equal(exact.total, 1);
    const limited = await store.query({tags: ["Book*"], limit: 1});
    assert.equal(limited.items.length, 1);
    assert.equal(limited.total, 3);
    const none = await store.query({tags: ["Book*"], notTags: ["Book*"]});
    assert.equal(none.total, 0);
  } finally { await fs.rm(root, {recursive: true, force: true}); }
});

test("查询块：display 支持列表模式", () => {
  assert.equal(parseQuerySpec("display: list").display, "list");
  assert.equal(parseQuerySpec("展示: 列表").display, "list");
  assert.equal(parseQuerySpec("display: table").display, "table");
  assert.equal(parseQuerySpec("display: nope").display, "table");
  assert.equal(parseQuerySpec("display: inline").display, "inline");
  assert.equal(parseQuerySpec("展示: 横排").display, "inline");
  assert.equal(parseQuerySpec("label: 读书方法").label, "读书方法");
});
test("store.query：按最近保存时间倒序", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "donggong-query-updated-"));
  try {
    const store = createStore(root);
    await store.create({title: "《先建》", text: "a", tags: ["Book"]});
    await new Promise(resolve => setTimeout(resolve, 15));
    await store.create({title: "《后建》", text: "b", tags: ["Book"]});
    const first = await store.query({tags: ["Book*"], sort: "updated"});
    assert.equal(first.items[0].title, "《后建》");
    const older = await store.resolve("《先建》");
    await new Promise(resolve => setTimeout(resolve, 15));
    await store.update(older.id, {text: "c"});
    const again = await store.query({tags: ["Book*"], sort: "updated"});
    assert.equal(again.items[0].title, "《先建》");
    assert.equal(again.items.length, 2);
  } finally { await fs.rm(root, {recursive: true, force: true}); }
});
test("dispatch.query：参数校验并透传", async () => {
  const seen = [];
  const store = {query: async options => { seen.push(options); return {total: 0, items: []}; }};
  const dispatch = createDispatch(store, {ask: async () => ({})});
  const filters = {tags:["Book"], notTags:["Book/书单"], linksTo:["某人物"], fields:[{name:"author",value:"  张三  "}], sort:"updated", limit:10, offset:1};
  await dispatch({action:"query", ...filters});
  assert.deepEqual(seen.at(-1), {...filters, fields:[{name:"author",value:"张三"}]});
  await assert.rejects(dispatch({action: "query", tags: [5]}), {status: 400});
  await assert.rejects(dispatch({action: "query", tags: ["x".repeat(200)]}), {status: 400});
  await assert.rejects(dispatch({action:"query"}), {status:400});
  await assert.rejects(dispatch({action:"query", fields:[{name:"bad name"}]}), {status:400});
  await assert.rejects(dispatch({action:"query", linksTo:[" "]}), {status:400});
});

test("查询取真正的反链与字段交集，分页在筛选之后", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "donggong-query-combined-"));
  t.after(() => fs.rm(dir,{recursive:true,force:true}));
  const store = createStore(dir);
  const create = (title,tags,text) => store.create({title,tags,text});
  const author = "- 作者：张三\n";
  const {note:target} = await create("某人物", ["Book"], author + "[[某人物]]");
  await create("A 传记",["Book/传记"],author + "见 [[俗称|某人物#生平]] 和 [[历史]]。");
  await create("B 传记",["Book"],author + "见 [[某人物]]。");
  await create("C 排除",["Book","Completed"],author + "[[某人物]]");
  await create("D 非双链",["Book"],author + "某人物 / `[[某人物]]`\n```query\nlinks-to: [[某人物]]\n```");
  await create("E 不同作者",["Book"],"- 作者：张三丰\n[[某人物]]");
  await create("F 不同标签",["Howto"],author + "[[某人物]]");
  const query = {tags:["Book*"],notTags:["Completed"],linksTo:["某人物"],fields:[{name:"author",value:"张三"},{name:"created"}]};
  const {total,items} = await store.query({...query,offset:1,limit:1});
  assert.equal(total,2);
  assert.deepEqual(items.map(note => note.title),["B 传记"]);
  assert.ok(!Object.hasOwn(items[0],"text"));
  assert.deepEqual((await store.query({...query,linksTo:["某人物","历史"]})).items.map(n => n.title),["A 传记"]);
  assert.ok(!(await store.backlinks(target.id)).items.some(n => ["D 非双链", "某人物"].includes(n.title)));
  const b = await store.resolve("B 传记");
  await store.update(b.id,{text:author + "不再引用"});
  assert.equal((await store.query(query)).total,1);
});
