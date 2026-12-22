import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Test the shipped parser by recording its output nodes, without mounting the UI.
const source = readFileSync(new URL("../client.wiki.js", import.meta.url), "utf8");
const begin = source.indexOf("// <markup:begin>");
const end = source.indexOf("// <markup:end>");
assert.ok(begin >= 0 && end > begin);
const h = (tag, props, ...children) => ({ tag, props, children: children.flat() });
const { inline, renderBlocks, cells, activityExcerpt } = new Function("h", "ReactFragment",
  source.slice(begin, end) + "return { inline, renderBlocks, cells, activityExcerpt };")(h, Symbol("fragment"));

test("legacy flat task snippets regain line breaks without rewriting new Markdown excerpts", () => {
  const excerpt = "- [x] 小组周会 [[2026-11-29]] - [ ] 小组周会 [[2026-12-06]]";
  const legacy = activityExcerpt({ excerpt });
  assert.equal(legacy.split(String.fromCharCode(10)).length, 2);
  const [tasks] = renderBlocks(legacy, undefined, "markdown", undefined, { staticPreview: true });
  assert.deepEqual(tasks.children.map(item => item.children[0].children[0].props.checked), [true, false]);
  assert.equal(activityExcerpt({ excerpt, markdown: true }), excerpt);
  assert.equal(activityExcerpt({ excerpt: "前言 - [x] 小组周会" }), "前言 - [x] 小组周会");
});

test("bold table wiki links navigate without dropping adjacent cells", () => {
  const opened = [];
  const [wrapper] = renderBlocks([
    "| 方式 | 资料 |",
    "| --- | --- |",
    "| **[[9610]] 零售直发** | 清单 |",
    "| **[[B2B 直发|9710]]** | 订单 |",
  ].join("\n"), title => opened.push(title), "markdown");
  const [, body] = wrapper.children[0].children;
  for (const [i, label, rest, neighbor] of [[0, "9610", " 零售直发", "清单"], [1, "B2B 直发", undefined, "订单"]]) {
    const [cell, nextCell] = body.children[i].children;
    const [strong] = cell.children;
    const [button, suffix] = strong.children;
    assert.equal(strong.tag, "strong");
    assert.equal(button.tag, "button");
    assert.deepEqual(button.children, [label]);
    assert.equal(suffix, rest);
    assert.deepEqual(nextCell.children, [neighbor]);
    button.props.onClick();
  }
  assert.deepEqual(opened, ["9610", "9710"]);
});

test("inline code stays literal inside emphasis", () => {
  const [strong] = inline("**`[[9610]]`**", () => assert.fail("code is not a link"));
  assert.equal(strong.tag, "strong");
  assert.equal(strong.children[0].tag, "code");
  assert.deepEqual(strong.children[0].children, ["[[9610]]"]);
});

test("table splitting keeps empty cells, escaped pipes and unclosed wiki links", () => {
  assert.deepEqual(cells("| a\\|b | | [[broken | c |"), ["a|b", "", "[[broken", "c"]);
});

test("private session previews render Daily tasks and Markdown without loading images or live queries", () => {
  const blocks = renderBlocks([
    "- [x] 站会",
    "- [ ] **整理材料**",
    "",
    "![独占图片](https://example.test/block.png)",
    "说明：**![行内图片](https://example.test/inline.png)**",
    "",
    "```query",
    "tag: Book",
    "```",
  ].join(String.fromCharCode(10)), undefined, "markdown", undefined, { staticPreview: true });
  const visit = tree => Array.isArray(tree) ? tree.flatMap(visit) : tree && typeof tree === "object"
    ? [tree, ...visit(tree.children)] : [];
  const nodes = visit(blocks);
  const taskRows = nodes.filter(node => node.props?.className === "dgw-task-row");
  assert.deepEqual(taskRows.map(row => row.children.map(child => child.tag)), [["input", "span"], ["input", "span"]]);
  assert.deepEqual(nodes.filter(node => node.tag === "input").map(node => [node.props.checked, node.props.disabled]), [[true, true], [false, true]]);
  assert.ok(nodes.some(node => node.tag === "strong" && node.children.includes("整理材料")));
  assert.ok(nodes.some(node => node.tag === "code" && node.children.includes("tag: Book")));
  assert.ok(!nodes.some(node => node.tag === "img"));
  assert.ok(!JSON.stringify(blocks).includes("https://example.test"));
});
