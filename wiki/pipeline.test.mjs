import test from "node:test";
import assert from "node:assert/strict";
import {promises as fs} from "node:fs";
import os from "node:os";
import path from "node:path";
import {createStore} from "./store.mjs";
import {createPipeline} from "./pipeline.mjs";

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "donggong-pipe-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  for (const d of ["notes", "bodies"]) await fs.mkdir(path.join(dir, d));
  const store = createStore(dir);
  const a = await store.create({ title: "显卡轮换", text: "DeskOne 只有一张 16GB 显卡。Strata 常驻占用 14GB，ComfyUI 需要 15GB，两者只能轮换。" });
  const b = await store.create({ title: "轮换命令", text: "gpu-switch comfyui 会先停 Strata 再启动 ComfyUI。轮换一次约 40–50 秒。" });
  return { dir, store, ids: [a.note.id, b.note.id] };
}

const respond = async (messages) => {
  const system = messages[0].content;
  const user = messages[1]?.content ?? "";
  if (system.includes("抽取器")) return JSON.stringify({ facts: [{ claim: "只有一张 16GB 显卡", quote: "只有一张 16GB 显卡", asOf: "2026-11" }, { claim: "轮换一次约 40–50 秒", quote: "轮换一次约 40–50 秒", asOf: "2026-11" }], openQuestions: ["轮换的自动触发条件是什么？"] });
  if (system.includes("补缺者")) return JSON.stringify({ answer: "没有找到自动触发条件。", resolved: false });
  if (system.includes("核对者")) { const items = JSON.parse(user).items; return JSON.stringify({ items: items.map((x) => ({ index: x.index, verdict: "supported", reason: "原文逐字支持" })) }); }
  return "# 显卡轮换\n\n只有一张 16GB 显卡 [1]。轮换一次约 40–50 秒 [2]。\n\n## 未解决\n\n- 轮换的自动触发条件是什么？";
};

test("pipeline runs four stages serially and publishes a topic page", async (t) => {
  const { dir, store, ids } = await fixture(t);
  const pipeline = createPipeline({ dataRoot: dir, store, request: respond, intervalMs: 1 });
  const created = await pipeline.create({ title: "显卡轮换主题", ids, maxGaps: 2 });
  assert.equal(created.status, "queued");
  let status;
  for (let i = 0; i < 40; i += 1) { await pipeline.tick(); status = await pipeline.status(created.id); if (status.status === "ready") break; }
  assert.equal(status.status, "ready");
  assert.equal(status.progress.notes, 2);
  assert.ok(status.progress.facts >= 2);
  assert.equal(status.progress.verified, status.progress.facts);
  assert.match(status.page, /\[1\]/);
  assert.match(status.page, /未解决/);
  const published = await pipeline.publish(created.id);
  assert.equal(published.action, "published");
  const note = await store.get(published.noteId);
  assert.equal(note.title, "显卡轮换主题");
  assert.deepEqual(note.tags, ["主题页"]);
  assert.match(note.text, /\[2\]/);
  await pipeline.close();
});

test("pipeline state survives restart", async (t) => {
  const { dir, store, ids } = await fixture(t);
  const pipeline = createPipeline({ dataRoot: dir, store, request: respond, intervalMs: 1 });
  const run = await pipeline.create({ title: "同名主题", ids });
  for (let i = 0; i < 40; i += 1) { await pipeline.tick(); const s = await pipeline.status(run.id); if (s.status === "ready") break; }
  await pipeline.close();
  const reopened = createPipeline({ dataRoot: dir, store, request: respond, intervalMs: 1 });
  const status = await reopened.status(run.id);
  assert.equal(status.status, "ready");
  const first = await reopened.publish(run.id);
  assert.equal(first.action, "published");
  await reopened.close();
});

test("pipeline defers while the local model is busy", async (t) => {
  const { dir, store, ids } = await fixture(t);
  let calls = 0;
  const pipeline = createPipeline({ dataRoot: dir, store, request: async (...args) => { calls += 1; return respond(...args); }, isBusy: async () => true, intervalMs: 1 });
  const run = await pipeline.create({ title: "忙碌测试", ids });
  const result = await pipeline.tick();
  assert.equal(result.stage, "extracting");
  assert.equal(calls, 0);
  assert.equal((await pipeline.status(run.id)).status, "extracting");
  const blocked = await pipeline.tick();
  assert.equal(blocked.skipped, "busy");
  assert.equal(calls, 0);
  await pipeline.close();
});
