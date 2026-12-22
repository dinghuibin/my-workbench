import test from "node:test";
import assert from "node:assert/strict";
import {promises as fs} from "node:fs";
import os from "node:os";
import path from "node:path";
import {createStore} from "./store.mjs";
import {apply} from "./index.js";

async function root(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "donggong-ver-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  for (const d of ["notes", "bodies"]) await fs.mkdir(path.join(dir, d));
  return dir;
}

test("every overwrite stores the previous version and revert is undoable", async (t) => {
  const dir = await root(t);
  const store = createStore(dir);
  const made = await store.create({ title: "版本测试", text: "第一版" });
  const id = made.note.id;
  await store.update(id, { text: "第二版" });
  await store.update(id, { text: "第三版" });
  await store.append(id, { text: "追加一段" });
  const history = await store.history(id);
  assert.ok(history.items.length >= 3);
  assert.equal(history.items[0].rev, 3);
  const first = await store.version(id, 1);
  assert.equal(first.text, "第一版");
  const reverted = await store.revert(id, 1);
  assert.equal(reverted.text, "第一版");
  assert.ok(reverted.rev > 4);
  assert.equal((await store.get(id)).text, "第一版");
  const beforeRevert = await store.version(id, 4);
  assert.match(beforeRevert.text, /追加一段/);
  await store.remove(id);
  const afterDelete = await store.history(id);
  assert.equal(afterDelete.items[0].reason, "deleted");
  assert.equal(afterDelete.items[0].rev, reverted.rev);
});

test("tag-only versions are flagged and no-op writes leave no snapshot", async (t) => {
  const dir = await root(t);
  const store = createStore(dir);
  const made = await store.create({ title: "标签版", text: "第一版", tags: ["甲"] });
  const id = made.note.id;
  await store.update(id, { text: "第二版" });
  await store.update(id, { tags: ["乙"] });
  const during = await store.history(id);
  // 只改标签的版本：正文和当前一致，界面必须能说明白，否则看起来就是「几个版本内容一样」。
  assert.equal(during.items[0].sameBodyAsCurrent, true);
  await store.update(id, { text: "第三版" });
  const items = (await store.history(id)).items;
  assert.deepEqual(items[0].rev, 3);
  assert.equal(items[0].sameBodyAsPrev, true);
  assert.deepEqual(items[0].tagDiff, { added: ["乙"], removed: ["甲"] });
  const before = items.length;
  const noop = await store.update(id, { text: "第三版", tags: ["乙"] });
  assert.equal((await store.history(id)).items.length, before);
  assert.equal(noop.rev, 4);
});

test("rename keeps a version with the old title", async (t) => {
  const dir = await root(t);
  const store = createStore(dir);
  const made = await store.create({ title: "旧名", text: "正文" });
  await store.rename(made.note.id, { title: "新名" });
  const history = await store.history(made.note.id);
  assert.equal(history.items[0].title, "旧名");
});

test("host exposes history and revert tools", async (t) => {
  const dir = await root(t);
  const tools = new Map(); const cleanups = [];
  const ctx = {
    logger: { warn() {} },
    effect(fn) { const out = fn(); if (typeof out === "function") cleanups.push(out); return () => {}; },
    tools: { register(entry) { tools.set(entry.name, entry); return () => {}; } },
    credentials: { async resolve() { return { value: "k" }; } },
    webServer: { register() { return () => {}; } },
    provide() { return () => {}; },
  };
  apply(ctx, { dataRoot: dir });
  t.after(async () => { for (const fn of cleanups.reverse()) await fn(); });
  const exec = { agent: { id: "session-v" } };
  const call = (name, args) => tools.get(name).execute(args, exec);
  const made = await call("workbench_wiki_write", { title: "工具版本", text: "甲" });
  await call("workbench_wiki_write", { id: made.id, text: "乙", expectedRev: made.rev });
  const history = await call("workbench_wiki_history", { id: made.id });
  assert.equal(history.items[0].rev, 1);
  const old = await call("workbench_wiki_history", { id: made.id, rev: 1 });
  assert.equal(old.text, "甲");
  const reverted = await call("workbench_wiki_revert", { id: made.id, rev: 1 });
  assert.equal(reverted.revertedTo, 1);
  assert.equal((await call("workbench_wiki_get", { id: made.id })).text, "甲");
});
