import test from "node:test";
import assert from "node:assert/strict";
import {promises as fs} from "node:fs";
import os from "node:os";
import path from "node:path";
import {createStore} from "./store.mjs";

async function root(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "donggong-page-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  for (const d of ["notes", "bodies"]) await fs.mkdir(path.join(dir, d));
  return dir;
}

test("body files carry a YAML header and round-trip the text", async (t) => {
  const dir = await root(t);
  const store = createStore(dir);
  const made = await store.create({ title: "页面格式", text: "正文第一行\n正文第二行", tags: ["测试"] });
  const file = path.join(dir, "bodies", made.note.bodyFile);
  const raw = await fs.readFile(file, "utf8");
  assert.match(raw, /^---\n/);
  assert.match(raw, /title: "页面格式"/);
  assert.match(raw, /tags: \["测试"\]/);
  assert.match(raw, /\n---\n\n正文第一行/);
  const note = await store.get(made.note.id);
  assert.equal(note.text, "正文第一行\n正文第二行");
  assert.deepEqual(note.tags, ["测试"]);
  await store.update(made.note.id, { text: "改写后", expectedRev: 1 });
  const nextFile = path.join(dir, "bodies", (await store.get(made.note.id)).bodyFile);
  const after = await fs.readFile(nextFile, "utf8");
  assert.match(after, /rev: 2/);
  assert.match(after, /改写后/);
});

test("_index.md is generated with links and a YAML header", async (t) => {
  const dir = await root(t);
  const store = createStore(dir);
  await store.create({ title: "索引条目甲", text: "甲" });
  await store.reindex();
  const index = await fs.readFile(path.join(dir, "_index.md"), "utf8");
  assert.match(index, /^---\ntype: "index"/);
  assert.match(index, /\[\[索引条目甲\]\]/);
});

test("split keeps every page under the cap and links neighbours", async (t) => {
  const dir = await root(t);
  const store = createStore(dir);
  const body = Array.from({ length: 120 }, (_, i) => `第 ${i + 1} 行：一些用于填充的中文内容`).join("\n");
  const made = await store.create({ title: "长页面", text: body });
  const result = await store.split(made.note.id, { maxBytes: 2000 });
  assert.ok(result.parts.length >= 2);
  for (const part of result.parts) {
    const raw = await fs.readFile(path.join(dir, "bodies", (await store.get(part.id)).bodyFile), "utf8");
    assert.ok(Buffer.byteLength(raw, "utf8") <= 2000, `${part.title} 超过上限`);
  }
  const first = await store.get(result.parts[0].id);
  assert.match(first.title, /· 1\//);
  assert.match(first.text, new RegExp(`\\[\\[${result.parts[1].title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\]\\]`));
  const last = await store.get(result.parts.at(-1).id);
  assert.match(last.text, /回到开头/);
});

test("an oversized write is refused with a split hint", async (t) => {
  const dir = await root(t);
  const store = createStore(dir);
  const big = "字".repeat(40000);
  await assert.rejects(store.create({ title: "太大", text: big }), { code: "too-large" });
});
