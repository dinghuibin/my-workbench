import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";

// 解析函数单独夹在浏览器 chunk 的一对标记里，抽出来跑。
const source = readFileSync(fileURLToPath(new URL("../client.wiki.js", import.meta.url)), "utf8");
const begin = source.indexOf("// <deep-link:begin>");
const end = source.indexOf("// <deep-link:end>");

test("client.js 保留深链接解析块", () => {
  assert.ok(begin > 0 && end > begin, "找不到 <deep-link:begin>/<deep-link:end> 标记");
});

const block = source.slice(source.indexOf("\n", begin) + 1, end);
const {parseDeepLink} = new Function(block + "\nreturn { parseDeepLink };")();

test("按 id 打开", () => {
  assert.deepEqual(parseDeepLink("donggong-wiki:note/8756a2d334066089d2ab03a6f2054a59"), {id: "8756a2d334066089d2ab03a6f2054a59"});
  assert.deepEqual(parseDeepLink("donggong-wiki:id/abc123"), {id: "abc123"});
});

test("按标题打开：百分号编码与中文原文都收", () => {
  const title = "learnbuffett.com：巴菲特致股东信中文知识库";
  assert.deepEqual(parseDeepLink("donggong-wiki:title/" + encodeURIComponent(title)), {title});
  assert.deepEqual(parseDeepLink("donggong-wiki:title/" + title), {title});
  // 百分号转义不完整时按原文用，不能让整个点击静默失效。
  assert.deepEqual(parseDeepLink("donggong-wiki:title/100%"), {title: "100%"});
});

test("容忍大小写、双斜杠、片段与查询串", () => {
  assert.deepEqual(parseDeepLink("DONGGONG-WIKI:note/abc"), {id: "abc"});
  assert.deepEqual(parseDeepLink("donggong-wiki://note/abc"), {id: "abc"});
  assert.deepEqual(parseDeepLink("donggong-wiki:note/abc#L12"), {id: "abc"});
  assert.deepEqual(parseDeepLink("donggong-wiki:note/abc?from=chat"), {id: "abc"});
  assert.deepEqual(parseDeepLink("  donggong-wiki:note/abc  "), {id: "abc"});
});

test("不是深链接就放行给浏览器 / 调用方", () => {
  for (const value of [
    "", "  ", null, undefined,
    "donggong-wiki:", "donggong-wiki:note", "donggong-wiki:note/", "donggong-wiki:note/   ",
    "donggong-wiki:other/abc",
    "https://example.com", "/example/workspace", "donggong-wiki-note/abc",
  ]) assert.equal(parseDeepLink(value), null, JSON.stringify(value));
});

test("id 里出现的斜杠原样保留", () => {
  assert.deepEqual(parseDeepLink("donggong-wiki:note/a/b"), {id: "a/b"});
});
