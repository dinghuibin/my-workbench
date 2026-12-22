import test from "node:test";
import assert from "node:assert/strict";
import {createModelGate} from "./gate.mjs";

test("gate serializes completions and never runs two at once", async () => {
  const gate = createModelGate();
  let active = 0; let peak = 0; const order = [];
  const call = (name, delay) => gate.run(async () => {
    active += 1; peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, delay));
    order.push(name); active -= 1;
    return name;
  });
  const results = await Promise.all([call("a", 30), call("b", 5), call("c", 1)]);
  assert.deepEqual(results, ["a", "b", "c"]);
  assert.deepEqual(order, ["a", "b", "c"]);
  assert.equal(peak, 1);
  assert.deepEqual(gate.status(), { active: 0, queued: 0 });
});

test("runIdle refuses to queue behind a running completion", async () => {
  const gate = createModelGate();
  let release;
  const blocker = gate.run(() => new Promise((resolve) => { release = resolve; }));
  await assert.rejects(gate.runIdle(async () => "pipeline"), { code: "busy" });
  release("done");
  await blocker;
  assert.equal(await gate.runIdle(async () => "pipeline"), "pipeline");
});

test("an aborted signal is rejected before running", async () => {
  const gate = createModelGate();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(gate.run(async () => "never", { signal: controller.signal }));
});
