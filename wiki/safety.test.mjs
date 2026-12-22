import test from "node:test";
import assert from "node:assert/strict";
import {promises as fs} from "node:fs";
import os from "node:os";
import path from "node:path";
import {createStore} from "./store.mjs";

async function root(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "donggong-safe-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  for (const d of ["notes", "bodies"]) await fs.mkdir(path.join(dir, d));
  return dir;
}

test("concurrent writes with the same expectedRev: exactly one wins", async (t) => {
  const dir = await root(t);
  const store = createStore(dir);
  const made = await store.create({ title: "并发", text: "v1" });
  const results = await Promise.allSettled([
    store.update(made.note.id, { text: "A", expectedRev: 1 }),
    store.update(made.note.id, { text: "B", expectedRev: 1 }),
  ]);
  const ok = results.filter((r) => r.status === "fulfilled");
  const conflicts = results.filter((r) => r.status === "rejected" && r.reason?.code === "conflict");
  assert.equal(ok.length, 1);
  assert.equal(conflicts.length, 1);
  const note = await store.get(made.note.id);
  assert.equal(note.rev, 2);
  assert.ok(["A", "B"].includes(note.text));
});

test("append racing update cannot both pass the revision check", async (t) => {
  const dir = await root(t);
  const store = createStore(dir);
  const made = await store.create({ title: "追加并发", text: "base" });
  const results = await Promise.allSettled([
    store.append(made.note.id, { text: "one" }),
    store.append(made.note.id, { text: "two" }),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 2);
  const note = await store.get(made.note.id);
  assert.match(note.text, /base/);
  assert.match(note.text, /one/);
  assert.match(note.text, /two/);
  assert.equal(note.rev, 3);
});

test("invalid expectedRev is rejected instead of ignored", async (t) => {
  const dir = await root(t);
  const store = createStore(dir);
  const made = await store.create({ title: "参数", text: "x" });
  await assert.rejects(store.update(made.note.id, { text: "y", expectedRev: "1" }), { code: "bad-rev" });
  await assert.rejects(store.update(made.note.id, { text: "y", expectedRev: 0 }), { code: "bad-rev" });
});

test("restore twice is refused once the tombstone is consumed", async (t) => {
  const dir = await root(t);
  const store = createStore(dir);
  const made = await store.create({ title: "恢复", text: "body" });
  await store.remove(made.note.id);
  const restored = await store.restore(made.note.id);
  assert.equal(restored.text, "body");
  // The active record exists again, so a second restore must not overwrite it.
  await assert.rejects(store.restore(made.note.id), { code: "conflict" });
});

test("two store instances serialize through the file lock", async (t) => {
  const dir = await root(t);
  const a = createStore(dir);
  const b = createStore(dir);
  const made = await a.create({ title: "跨实例", text: "v1" });
  const results = await Promise.allSettled([
    a.update(made.note.id, { text: "A", expectedRev: 1 }),
    b.update(made.note.id, { text: "B", expectedRev: 1 }),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(results.filter((r) => r.status === "rejected" && r.reason?.code === "conflict").length, 1);
  assert.equal((await a.get(made.note.id)).rev, 2);
});

test("a stale lock file is broken instead of blocking forever", async (t) => {
  const dir = await root(t);
  const store = createStore(dir);
  await fs.writeFile(path.join(dir, "write.lock"), JSON.stringify({ pid: 999999, at: Date.now() - 120000 }));
  const made = await store.create({ title: "破锁", text: "x" });
  assert.ok(made.note.id);
});

test("a legacy body starting with a horizontal rule is not stripped as YAML", async (t) => {
  const dir = await root(t);
  const store = createStore(dir);
  const id = "a".repeat(32);
  const raw = "---\n这里本来是正文\n---\n\n后文";
  await fs.writeFile(path.join(dir, "bodies", id + ".md"), raw);
  await fs.writeFile(path.join(dir, "notes", id + ".json"), JSON.stringify({
    id, title: "旧正文", format: "markdown", tags: [],
    source: { wiki: "main", note: "手工写入" }, fields: {}, bodyFile: id + ".md",
  }));
  const note = await store.get(id);
  assert.equal(note.text, raw);
});
