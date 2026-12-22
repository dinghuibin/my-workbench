/** One process-wide (per host) model gate: every completion runs serially. */
export function createModelGate() {
  let tail = Promise.resolve();
  const state = { active: 0, queued: 0 };
  const enqueue = (fn, { signal } = {}) => {
    if (signal?.aborted) return Promise.reject(signal.reason ?? Object.assign(new Error("已取消"), { name: "AbortError" }));
    state.queued += 1;
    const run = tail.then(async () => {
      state.queued -= 1;
      if (signal?.aborted) throw signal.reason ?? Object.assign(new Error("已取消"), { name: "AbortError" });
      state.active += 1;
      try { return await fn(); } finally { state.active -= 1; }
    });
    tail = run.then(() => {}, () => {});
    return run;
  };
  return {
    run: enqueue,
    /** Run only when the model is idle; keeps long background calls uninterrupted. */
    runIdle: (fn, options) => {
      if (state.active || state.queued) {
        return Promise.reject(Object.assign(new Error("本地模型正在处理别的任务"), { code: "busy" }));
      }
      return enqueue(fn, options);
    },
    status: () => ({ active: state.active, queued: state.queued }),
  };
}
