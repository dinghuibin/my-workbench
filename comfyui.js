import { randomUUID, randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';

// One render backend, independent from prompt rewriting. Workflows and editable nodes are
// server-owned: the browser never submits graph JSON or arbitrary URLs/filenames.
//
// Backend is the DeskOne gateway: the first request moves the 16GB card from the resident
// Strata model to ComfyUI (~30s), so submits wait rather than fail, and the gate flips back
// after ~180s idle. MY_WORKBENCH_COMFYUI overrides the address for a different box.
const BASE = String(process.env.MY_WORKBENCH_COMFYUI || 'http://127.0.0.1:8288').replace(/\/+$/, '');
const REGISTRY = JSON.parse(readFileSync(new URL('./workflows/index.json', import.meta.url), 'utf8'));
const MAX_JOBS = 32;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const EXPIRES_MS = 24 * 60 * 60 * 1000;
// 一条 queued 记录超过这么久还没结果、ComfyUI 的 history 与 /queue 也都没有它，就是彻底
// 失联了：页面关掉/宿主重启之后没人再取结果，网关也把这次任务丢了。判定失联前的宽限期，
// 同时也是「开始收尾」的门槛（刚开始跑的任务别去问 /queue，每 4 秒一次的轮询要轻）。
const LOST_GRACE_MS = 2 * 60 * 1000;
// 收尾探测用的超时：列图库时不能因为后端冷/不通而卡住列表。
const SETTLE_TIMEOUT_MS = 6000;
const SETTLE_EVERY_MS = 20 * 1000;
const SETTLE_MAX = 5;
// The gateway holds the first request while it swaps the card; 30s is typical, 180s is a slow cold start.
const SUBMIT_TIMEOUT_MS = 180000;
const HISTORY_TIMEOUT_MS = 30000;
const HEALTH_TIMEOUT_MS = 8000;
const fail = (code, message) => Object.assign(new Error(message), { code, expose: true });
const validId = (value) => typeof value === 'string' && /^[0-9a-f-]{36}$/i.test(value);
const textInput = (value, max, label) => {
  if (typeof value !== 'string' || value.length > max || /\u0000/.test(value)) throw fail('bad-image-input', `${label}过长或格式无效`);
  return value.trim();
};
const responseJson = async (response) => {
  try { return await response.json(); }
  catch { throw fail('comfy-error', 'ComfyUI 返回的数据格式无效'); }
};
const copy = (value) => JSON.parse(JSON.stringify(value));
const safeImage = (image) => image && typeof image.filename === 'string' && /^[^/\\\u0000-\u001f]{1,240}\.(png|jpe?g|webp)$/i.test(image.filename)
  && typeof image.subfolder === 'string' && (image.subfolder === '' || image.subfolder.split('/').every((part) => /^[\w.-]+$/.test(part) && part !== '.' && part !== '..'))
  && image.type === 'output';
const toPublic = (job) => ({ id: job.id, workflow: job.workflow, workflowName: job.workflowName,
  tier: job.tier, tierLabel: job.tierLabel, steps: job.steps, seed: job.seed ?? null,
  status: job.status, prompt: job.prompt,
  negative: job.negative, createdAt: job.createdAt, images: job.images.map((_, index) => ({ index })),
  ...(job.error ? { error: job.error } : {}) });

// Graphs are read once; a missing or malformed file is a startup error, not a per-request surprise.
const graphs = new Map();
const graphOf = (file) => {
  const name = file || 'moss.api.json';
  if (!graphs.has(name)) graphs.set(name, JSON.parse(readFileSync(new URL(`./workflows/${name}`, import.meta.url), 'utf8')));
  return graphs.get(name);
};
export function createImageService({ fetchImpl, gallery = null, attachments = null, onWarn = null,
  base = BASE, registry = REGISTRY, providerLabel = null, getCustomWorkflows = () => [] } = {}) {
  // 同一个适配器服务多个后端：本地 DeskOne 网关（默认）与局域网那台 MacBook。图结构与工作流
  // 白名单都跟着 registry 走，客户端仍然不能提交整图或任意地址。
  const builtins = registry.workflows || [];
  const listWorkflows = async () => [...builtins, ...(await getCustomWorkflows())
    .filter((item) => !builtins.some((builtin) => builtin.id === item.id))];
  const queue = new Map();
  const warn = (message, error) => { try { onWarn?.(message, error); } catch { /* logging never breaks a render */ } };
  const prune = () => {
    const now = Date.now();
    for (const [id, job] of queue) if (now - Date.parse(job.createdAt) > EXPIRES_MS && job.status !== 'queued') queue.delete(id);
    if (queue.size >= MAX_JOBS) {
      for (const [id, job] of queue) {
        if (queue.size < MAX_JOBS) break;
        if (job.status !== 'queued') queue.delete(id);
      }
    }
  };
  // fetchImpl is injectable for isolated tests; production uses the configured gateway.
  const request = async (uri, options = {}, timeout = 10000) => {
    const call = fetchImpl || fetch;
    // 追「谁在探网关」：每次到 8288 都记一行（方法、路径、调用栈前两帧）。探活会把显卡从
    // Strata 切走 ~3 分钟，出问题时 grep dsh-web.err.log 就能看到是 health 还是 submit。
    if (!fetchImpl) {
      try {
        const caller = (new Error().stack || '').split('\n').slice(2, 4).map((line) => line.trim().replace(/^at\s+/, '')).join(' | ');
        process.stderr.write('[my-workbench] comfyui ' + (options.method || 'GET') + ' ' + uri + ' <- ' + caller + '\n');
      } catch { /* logging must never break a request */ }
    }
    let response;
    try { response = await call(base + uri, { ...options, signal: AbortSignal.timeout(timeout) }); }
    catch (error) { throw fail('comfy-unavailable', `连不上 ComfyUI (${base})：${error?.message || '连接失败'}`); }
    if (!response.ok) throw fail('comfy-error', `ComfyUI 请求失败（HTTP ${response.status}）`);
    return response;
  };
  // One place that knows how to pull bytes out of ComfyUI (and how to refuse a bad answer).
  const fetchComfyImage = async (image) => {
    const params = new URLSearchParams({ filename: image.filename, subfolder: image.subfolder, type: image.type });
    const response = await request(`/view?${params}`, {}, 120000);
    const contentType = response.headers.get('content-type')?.split(';')[0]?.toLowerCase();
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(contentType)) throw fail('comfy-error', 'ComfyUI 返回的不是受支持的图片');
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES) throw fail('image-limit', '图片超过 20 MB 限制');
    const parts = []; let length = 0;
    for await (const chunk of response.body) {
      length += chunk.byteLength;
      if (length > MAX_IMAGE_BYTES) throw fail('image-limit', '图片超过 20 MB 限制');
      parts.push(Buffer.from(chunk));
    }
    if (!length) throw fail('comfy-error', 'ComfyUI 返回了空图片');
    return { bytes: Buffer.concat(parts, length), contentType };
  };
  const readLoras = async () => {
    const info = await responseJson(await request('/object_info/LoraLoaderModelOnly', {}, 8000));
    const options = info?.LoraLoaderModelOnly?.input?.required?.lora_name?.[0];
    return Array.isArray(options) ? options : null;
  };
  const tierView = (workflow, tier, loras) => {
    const missing = tier.requiresLora && Array.isArray(loras) && !loras.includes(tier.requiresLora);
    return { id: tier.id, label: tier.label, steps: tier.steps, negative: tier.negative !== false,
      note: tier.note || '', available: !missing,
      ...(missing ? { unavailableReason: `ComfyUI 上没有 ${tier.requiresLora}` } : {}) };
  };
  // 这台适配器在记录里写下的 provider 值（本地是网关地址，MacBook 是 'macbook'）：收尾时只碰自己的记录。
  const provider = providerLabel || base;
  let settledAt = 0;
  // ComfyUI 的队列项是 [序号, prompt_id, …]；只看 id。
  const queuedIds = (info) => new Set([...(info?.queue_running || []), ...(info?.queue_pending || [])]
    .map((item) => (Array.isArray(item) ? item[1] : null)).filter(validId));
  // 把 ComfyUI 的 history 条目落成最终状态：状态、图片、本机副本。status() 与收尾共用这一处，
  // 免得两条路径对「成功/失败」的判断走偏。
  const finish = async (job, entry) => {
    if (entry.status?.status_str === 'error' || entry.status?.status_str === 'interrupted') {
      job.status = 'failed'; job.error = 'ComfyUI 执行失败，请检查工作流与模型';
      return job;
    }
    job.images = Object.values(entry.outputs || {}).flatMap((value) => Array.isArray(value?.images) ? value.images : []).filter(safeImage);
    job.status = job.images.length ? 'completed' : 'failed';
    if (!job.images.length) job.error = '工作流完成，但没有可读取的输出图片';
    if (job.status !== 'completed' || !attachments) return job;
    // 交付时就落一份本机副本：之后看图不再依赖 ComfyUI，也不依赖那台机器的输出目录。
    const saved = [];
    for (const image of job.images) {
      try {
        const fetched = await fetchComfyImage(image);
        const ref = await attachments.saveImage({ data: fetched.bytes, mediaType: fetched.contentType, name: image.filename });
        saved.push({ attachmentId: ref.attachmentId, mediaType: ref.mediaType ?? fetched.contentType,
          bytes: ref.bytes ?? fetched.bytes.length, width: ref.width ?? null, height: ref.height ?? null });
      } catch (error) {
        saved.push(null);
        warn('image cache failed (gallery keeps the filename)', error);
      }
    }
    job.saved = saved;
    return job;
  };
  // 回写图库：出图成功时连本机副本一起写，其余只写状态与原因。
  // 必须能 await：图库的写是串行队列（gallery.js 里的 serial），不落完就 list() 会读到旧状态。
  const persist = (job) => {
    if (!gallery?.enabled) return Promise.resolve();
    // finishedAt 只在 caller 明确给了原值时才带：gallery.update() 缺省会把缺失的完成时间补成「现在」，
    // 补本机副本这种事后写入不能把历史记录的完成时间改掉。
    const patch = job.status === 'completed' && attachments
      ? { status: job.status, images: job.images, saved: job.saved ?? [], error: job.error || null }
      : { status: job.status, images: job.images, error: job.error || null };
    if (job.finishedAt) patch.finishedAt = job.finishedAt;
    return Promise.resolve(gallery.update(job.id, patch)).catch(() => {});
  };
  // 回源取图成功后顺手补一份本机副本：只补一次，之后看图彻底不依赖 ComfyUI。
  // 缓存失败过、或历史上手工补回的那几条记录，靠的就是这条路径自愈。
  const cacheCopy = async (record, index, image, fetched) => {
    if (!attachments || !gallery?.enabled || record.status !== 'completed') return;
    const saved = Array.isArray(record.saved) ? [...record.saved] : [];
    if (saved[index]?.attachmentId) return;
    try {
      const ref = await attachments.saveImage({ data: fetched.bytes, mediaType: fetched.contentType, name: image.filename });
      while (saved.length <= index) saved.push(null);
      saved[index] = { attachmentId: ref.attachmentId, mediaType: ref.mediaType ?? fetched.contentType,
        bytes: ref.bytes ?? fetched.bytes.length, width: ref.width ?? null, height: ref.height ?? null };
      await persist({ ...record, saved });
    } catch (error) { warn('image cache failed (gallery keeps the filename)', error); }
  };
  // 一个 queued 任务只在这两种情况下还值得等：history 里有结果，或者它还排在 /queue 里。
  // 都没有、又过了宽限期，就是失联了——落 failed 并写明原因，而不是让它永远「排队中」。
  const resolve = async (job, timeout = HISTORY_TIMEOUT_MS) => {
    const history = await responseJson(await request(`/history/${encodeURIComponent(job.id)}`, {}, timeout));
    const entry = history?.[job.id];
    if (entry) { await finish(job, entry); return job; }
    // 刚提交的任务查不到 history 是正常的，别再多问一次 /queue。
    if (Date.now() - Date.parse(job.createdAt) < LOST_GRACE_MS) return job;
    let running;
    try { running = queuedIds(await responseJson(await request('/queue', {}, timeout))).has(job.id); }
    catch { return job; } // 问不出来就先不下结论，下一轮再看
    if (running) return job;
    job.status = 'failed';
    job.error = '任务已失联：没人继续取结果，ComfyUI 的 history 里也查不到这次任务（ComfyUI 一重启 history 就清空；图片可能还留在它的输出目录里，可按时间去找）';
    return job;
  };
  // 把图库里一条没结束的记录接回内存：之后 status() 的轮询就能替它收尾。
  const adopt = (id) => {
    if (queue.size >= MAX_JOBS) return null;
    const row = gallery?.detail?.(id);
    if (!row || row.status !== 'queued') return null;
    // 另一个后端的记录不能拿这台网关去查（MacBook 的 prompt_id 在本地是没有的）。
    if (row.provider && row.provider !== provider) return null;
    const job = { ...row, images: [], saved: Array.isArray(row.saved) ? row.saved : [], error: '' };
    queue.set(job.id, job);
    return job;
  };
  // 列图库时收尾：页面关掉、宿主重启、换过算力来源之后，图库里那些 queued 记录没人回写了。
  // 每次最多 SETTLE_MAX 条、SETTLE_EVERY_MS 一次，后端一不通就收手——不能因为收尾把列表拖住。
  const settle = async () => {
    if (!gallery?.enabled) return;
    const now = Date.now();
    if (now - settledAt < SETTLE_EVERY_MS) return;
    settledAt = now;
    let rows;
    try { rows = gallery.list({ limit: 300 }); } catch { return; }
    const stale = rows.filter((row) => row?.status === 'queued' && row.provider === provider
      && now - Date.parse(row.createdAt) > LOST_GRACE_MS).slice(0, SETTLE_MAX);
    for (const row of stale) {
      const job = queue.get(row.id) || { ...row, images: [], saved: [], error: '' };
      try { await resolve(job, SETTLE_TIMEOUT_MS); } catch { return; }
      if (job.status !== 'queued') await persist(job);
    }
  };
  return {
    // The page drives its dropdown and tier chips from this; LoRA-gated tiers are marked
    // unavailable here instead of failing at submit time.
    async workflows() {
      let loras = null;
      try { loras = await readLoras(); } catch { /* backend cold/down: the health probe says so */ }
      return {
        provider: { id: registry.provider?.id || 'custom', name: registry.provider?.name || 'ComfyUI', url: base },
        defaultWorkflow: registry.defaultWorkflow,
        defaultTier: registry.defaultTier,
        workflows: (await listWorkflows()).map((workflow) => ({
          id: workflow.id, name: workflow.name, note: workflow.note || '',
          defaultNegative: workflow.defaultNegative || '',
          tiers: (workflow.tiers || []).map((tier) => tierView(workflow, tier, loras)),
        })),
      };
    },
    // The gateway swaps the card on demand, so "not answering yet" is normal on a cold start:
    // report `cold` instead of claiming the Mac/ComfyUI is down.
    async health() {
      try {
        const stats = await responseJson(await request('/system_stats', {}, HEALTH_TIMEOUT_MS));
        const devices = (Array.isArray(stats?.devices) ? stats.devices : []).map((device) => ({
          name: String(device?.name ?? ''), type: String(device?.type ?? ''),
          vramFree: Number(device?.vram_free) || 0, vramTotal: Number(device?.vram_total) || 0 }));
        const queueInfo = await responseJson(await request('/queue', {}, HEALTH_TIMEOUT_MS)).catch(() => null);
        return { ok: true, provider: base, devices,
          running: Array.isArray(queueInfo?.queue_running) ? queueInfo.queue_running.length : null,
          pending: Array.isArray(queueInfo?.queue_pending) ? queueInfo.queue_pending.length : null };
      } catch (error) {
        return { ok: false, cold: true, provider: base, error: error?.message || '连不上 ComfyUI' };
      }
    },
    async submit(input) {
      const id = input?.workflow ?? registry.defaultWorkflow;
      const workflow = builtins.find((item) => item.id === id) ?? (await getCustomWorkflows()).find((item) => item.id === id);
      if (!workflow) throw fail('bad-workflow', '没有这个工作流');
      const tierId = input?.tier ?? registry.defaultTier;
      const tier = (workflow.tiers || []).find((item) => item.id === tierId);
      if (!tier) throw fail('bad-tier', `「${workflow.name}」没有这个速度档位`);
      if (tier.requiresLora) {
        // gpu-gate 只对 POST /prompt 切卡，冷态下 /object_info 会 503。这里不预检，
        // 让 /prompt 去唤醒；LoRA 真缺时由 ComfyUI 的校验错误暴露（比卡在探活上好）。
        let loras = null;
        try { loras = await readLoras(); } catch { loras = null; }
        if (Array.isArray(loras) && !loras.includes(tier.requiresLora)) {
          throw fail('lora-missing', `ComfyUI 上没有 ${tier.requiresLora}：把蒸馏 LoRA 放进 models/loras 后重试`);
        }
      }
      const prompt = textInput(input?.prompt, 6000, '正向提示词');
      if (!prompt) throw fail('bad-image-input', '请填写正向提示词');
      // A tier without a negative branch (MOSS fast) does not pretend the field works.
      const negative = tier.negative === false ? ''
        : textInput(input?.negative ?? workflow.defaultNegative ?? '', 3000, '反向提示词');
      prune();
      if (queue.size >= MAX_JOBS) throw fail('image-limit', '图像任务太多，请稍后再试');
      const edit = { ...workflow.edit, ...(tier.edit || {}) };
      const graph = copy(workflow.inlineGraph ?? graphOf(tier.graph || workflow.graph));
      const seed = randomInt(0, 0x7fffffff);
      // `required` slots must exist in the shipped graph (a broken file should fail loudly);
      // optional ones (negative, steps) are skipped when that particular graph has no such node,
      // e.g. the fast MOSS graph encodes its schedule in ManualSigmas.
      const set = (slot, value, required = false) => {
        const target = edit[slot];
        if (!target) {
          if (required) throw fail('comfy-error', `工作流没有配置 ${slot} 节点`);
          return;
        }
        const [node, input] = target;
        if (!graph[node]?.inputs) {
          if (required) throw fail('comfy-error', `工作流缺少节点 ${node}`);
          return;
        }
        graph[node].inputs[input] = value;
      };
      set('positive', prompt, true);
      // The fast MOSS graph has no negative conditioning at all: skip the slot instead of
      // writing into a node that is not there.
      if (tier.negative !== false) set('negative', negative);
      set('seed', seed, true);
      if (tier.steps) set('steps', tier.steps);
      const result = await responseJson(await request('/prompt', { method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: graph, client_id: randomUUID() }) }, SUBMIT_TIMEOUT_MS));
      if (!validId(result?.prompt_id)) throw fail('comfy-error', 'ComfyUI 未返回有效任务编号');
      const job = { id: result.prompt_id, workflow: workflow.id, workflowName: workflow.name,
        tier: tier.id, tierLabel: tier.label, steps: tier.steps || null, seed, prompt, negative,
        createdAt: new Date().toISOString(), status: 'queued', images: [], error: '' };
      queue.set(job.id, job);
      // 图库记录先落一条 queued：宿主重启后仍能回看这次出图的提示词与参数。
      void gallery?.add({ ...job, provider: providerLabel || base, negative });
      return toPublic(job);
    },
    async status(id) {
      if (!validId(id)) throw fail('image-not-found', '图像任务不存在或已过期');
      // 内存里没有不等于任务没了：宿主重启、页面重开之后，图库里那条 queued 记录就是唯一的
      // 线索。接回来继续跟，否则图库会永远停在「排队中」。
      const job = queue.get(id) || adopt(id);
      if (!job) throw fail('image-not-found', '图像任务不存在或已过期');
      if (job.status === 'queued') {
        await resolve(job);
        if (job.status !== 'queued') await persist(job);
      }
      return toPublic(job);
    },
    async history({ limit } = {}) {
      // 打开图库顺手收尾失联的 queued 记录：它们没人轮询了，不在这里补写就永远是「排队中」。
      await settle().catch(() => {});
      return { enabled: gallery?.enabled === true, retentionDays: gallery?.retentionDays ?? 0,
        maxRecords: gallery?.maxRecords ?? 0, items: gallery?.list({ limit }) ?? [] };
    },
    historyItem(id) {
      const row = gallery?.detail(typeof id === 'string' ? id : '');
      if (!row) throw fail('image-not-found', '图库记录不存在或已过期');
      return row;
    },
    // 删一条图库记录。删之前先确认这条真在（不存在就明说，别静默成功）；
    // 图片的本机副本是内容寻址的，留给 attachments 自己回收，这里只清图库这一行。
    async forget(id) {
      if (!validId(id)) throw fail('image-not-found', '图像任务不存在或已过期');
      const row = gallery?.detail?.(id);
      if (!row) throw fail('image-not-found', '图库记录不存在或已过期');
      queue.delete(id);
      await gallery.remove(id);
      return { id };
    },
    // 图库是两个后端共用的：index.js 让每个适配器各自收尾自己那端的记录（别跨后端探测）。
    settle,
    async image(id, index) {
      if (!validId(id)) throw fail('image-not-found', '图像任务不存在或已过期');
      if (!Number.isInteger(index) || index < 0) throw fail('image-not-found', '图片尚未生成或不存在');
      const job = queue.get(id);
      const record = job || gallery?.detail(id);
      if (!record) throw fail('image-not-found', '图像任务不存在或已过期');
      // 本机已缓存（attachments）：完全不碰 ComfyUI，DeskOne 关着也能看。
      const saved = Array.isArray(record.saved) ? record.saved[index] : null;
      if (saved?.attachmentId && attachments) {
        try {
          const stored = await attachments.readImage(saved);
          return { bytes: Buffer.from(stored.data), contentType: stored.ref?.mediaType || saved.mediaType || 'image/png' };
        } catch { /* 缓存读不出来就走回源，下面的逻辑会给出明确失败 */ }
      }
      if (record.status !== 'completed' || !Array.isArray(record.images) || index >= record.images.length) {
        throw fail('image-not-found', '图片尚未生成或不存在');
      }
      const image = record.images[index];
      if (!safeImage(image)) throw fail('image-not-found', '图片记录已损坏');
      const fetched = await fetchComfyImage(image);
      // 拿到了就落盘：下次打开这张图不再惊动网关（冷态也能看）。
      await cacheCopy(record, index, image, fetched);
      return fetched;
    },
  };
}
