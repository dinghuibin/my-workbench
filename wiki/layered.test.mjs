import test from "node:test";
import assert from "node:assert/strict";
import {promises as fs} from "node:fs";
import os from "node:os";
import path from "node:path";
import {createStore} from "./store.mjs";
import {createLayered} from "./layered.mjs";
import {createPipeline} from "./pipeline.mjs";

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "donggong-layer-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  for (const d of ["notes", "bodies"]) await fs.mkdir(path.join(dir, d));
  const raw = createStore(dir);
  const curated = createStore(path.join(dir, "curated"));
  const a = await raw.create({ title: "显卡轮换", text: "DeskOne 只有一张 16GB 显卡。Strata 常驻占用 14GB，ComfyUI 需要 15GB，两者只能轮换。" });
  return { dir, raw, curated, ids: [a.note.id] };
}

const respond = async (messages) => {
  const system = messages[0].content;
  const user = messages[1]?.content ?? "";
  if (system.includes("抽取器")) return JSON.stringify({ facts: [{ claim: "只有一张 16GB 显卡", quote: "只有一张 16GB 显卡", asOf: "2026-11" }], openQuestions: [] });
  if (system.includes("补缺者")) return JSON.stringify({ answer: "材料里没有更多信息。", resolved: false });
  if (system.includes("核对者")) { const items = JSON.parse(user).items; return JSON.stringify({ items: items.map((x) => ({ index: x.index, verdict: "supported", reason: "原文支持" })) }); }
  return "# 显卡轮换\n\n只有一张 16GB 显卡 [1]。";
};

test("pipeline writes straight into the curated layer", async (t) => {
  const { dir, raw, curated, ids } = await fixture(t);
  const pipeline = createPipeline({ dataRoot: dir, store: raw, curated, request: respond, intervalMs: 1 });
  const run = await pipeline.create({ title: "显卡轮换主题", ids });
  let status;
  for (let i = 0; i < 40; i += 1) { await pipeline.tick(); status = await pipeline.status(run.id); if (status.status === "published") break; }
  assert.equal(status.status, "published");
  assert.ok(status.pageNoteId);
  const page = await curated.get(status.pageNoteId);
  assert.deepEqual(page.tags, ["主题页"]);
  assert.match(page.text, /\[1\]/);
  assert.equal(page.derivedFrom[0].id, ids[0]);
  assert.equal(await raw.get(status.pageNoteId), null);
  await pipeline.close();
});

test("reads prefer curated and fall back to raw", async (t) => {
  const { dir, raw, curated } = await fixture(t);
  const layered = createLayered({ raw, curated });
  const page = await curated.create({ title: "显卡轮换主题", text: "整理后的结论：显卡只能轮换。", tags: ["主题页"] });
  const hits = await layered.search("轮换");
  assert.equal(hits[0].layer, "curated");
  assert.equal(hits[0].id, page.note.id);
  const rawHits = await layered.search("ComfyUI");
  assert.ok(rawHits.some((hit) => hit.layer === "raw"));
  const rawNote = await raw.create({ title: "原始条目", text: "原始正文" });
  const fetched = await layered.get(rawNote.note.id);
  assert.equal(fetched.layer, "raw");
  assert.equal(fetched.text, "原始正文");
  const curatedFetched = await layered.get(page.note.id);
  assert.equal(curatedFetched.layer, "curated");
  const resolved = await layered.resolve("显卡轮换主题");
  assert.equal(resolved.id, page.note.id);
  assert.equal((await layered.list({ limit: 10 })).items.some((item) => item.layer === "curated"), true);
});

test("merged pagination covers every entry exactly once", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "donggong-page-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  for (const d of ["notes", "bodies", "curated/notes", "curated/bodies"]) await fs.mkdir(path.join(dir, d), { recursive: true });
  const raw = createStore(dir);
  const curated = createStore(path.join(dir, "curated"));
  for (let i = 0; i < 30; i += 1) await raw.create({ title: `raw-${String(i).padStart(2, "0")}`, text: "x" });
  for (let i = 0; i < 2; i += 1) await curated.create({ title: `cur-${i}`, text: "y" });
  const layered = createLayered({ raw, curated });
  const seen = [];
  for (let offset = 0; offset < 32; offset += 10) {
    const page = await layered.list({ offset, limit: 10 });
    seen.push(...page.items.map((item) => item.title));
  }
  assert.equal(seen.length, 32);
  assert.equal(new Set(seen).size, 32);
  assert.deepEqual(seen.slice(0, 2), ["cur-0", "cur-1"]);
});
