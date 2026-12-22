import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";

// workbench-note 深链解析函数单独夹在浏览器 chunk 的一对标记里，抽出来跑。
const source = readFileSync(fileURLToPath(new URL("./client.js", import.meta.url)), "utf8");
const begin = source.indexOf("// <note-deep-link:begin>");
const end = source.indexOf("// <note-deep-link:end>");

test("client.js 保留工作台笔记深链接解析块与右栏页签接线", () => {
  assert.ok(begin > 0 && end > begin, "找不到 <note-deep-link:begin>/<note-deep-link:end> 标记");
  assert.ok(source.includes("sidebarRightTabs.register"), "缺少右栏 tab 类型注册");
  assert.ok(source.includes("sidebar.right.pane.tab"), "缺少右栏正文 slot");
  assert.ok(source.includes("sidebar.right.pane.tab.title"), "缺少右栏标题 slot");
});

const block = source.slice(source.indexOf("\n", begin) + 1, end);
const {parseWorkbenchNoteLink} = new Function(block + "\nreturn { parseWorkbenchNoteLink };")();

test("工作台笔记深链按 id 打开", () => {
  assert.deepEqual(parseWorkbenchNoteLink("workbench-note:note/8756a2d334066089d2ab03a6f2054a59"), {id: "8756a2d334066089d2ab03a6f2054a59"});
  assert.deepEqual(parseWorkbenchNoteLink("workbench-note:id/abc123"), {id: "abc123"});
});

test("工作台笔记深链按标题打开：百分号编码与中文原文都收", () => {
  const title = "管理能力的两个基本功：理解人，把事讲清楚";
  assert.deepEqual(parseWorkbenchNoteLink("workbench-note:title/" + encodeURIComponent(title)), {title});
  assert.deepEqual(parseWorkbenchNoteLink("workbench-note:title/" + title), {title});
  assert.deepEqual(parseWorkbenchNoteLink("workbench-note:title/100%"), {title: "100%"});
});

test("工作台笔记深链容忍大小写、双斜杠、片段与查询串", () => {
  assert.deepEqual(parseWorkbenchNoteLink("WORKBENCH-NOTE:note/abc"), {id: "abc"});
  assert.deepEqual(parseWorkbenchNoteLink("workbench-note://note/abc"), {id: "abc"});
  assert.deepEqual(parseWorkbenchNoteLink("workbench-note:note/abc#L12"), {id: "abc"});
  assert.deepEqual(parseWorkbenchNoteLink("workbench-note:note/abc?from=chat"), {id: "abc"});
  assert.deepEqual(parseWorkbenchNoteLink("  workbench-note:note/abc  "), {id: "abc"});
});

test("不是工作台笔记深链就放行", () => {
  for (const value of [
    "", "  ", null, undefined,
    "workbench-note:", "workbench-note:note", "workbench-note:note/", "workbench-note:note/   ",
    "workbench-note:other/abc",
    "https://example.com", "/example/workspace", "donggong-wiki:note/abc",
  ]) assert.equal(parseWorkbenchNoteLink(value), null, JSON.stringify(value));
});

test("工作台笔记 id 里出现的斜杠原样保留", () => {
  assert.deepEqual(parseWorkbenchNoteLink("workbench-note:note/a/b"), {id: "a/b"});
});
