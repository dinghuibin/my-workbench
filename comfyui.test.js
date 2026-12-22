import test from 'node:test';
import assert from 'node:assert/strict';
import { createImageService } from './comfyui.js';

const GATEWAY = 'http://127.0.0.1:8288';
const ID = 'f6a09aab-5514-40a1-8d5a-e78230123bfe';
const LORA = 'moss_sft_4step_rank_64_lora_comfyui.safetensors';
const imageBytes = Buffer.from('not a real png');

// Minimal in-memory gallery double: records what the render service persists.
function fakeGallery() {
  const rows = new Map();
  return {
    enabled: true, retentionDays: 180, maxRecords: 5000, rows,
    async add(record) { rows.set(record.id, { ...record, images: [] }); },
    // 真图库的写是串行队列（gallery.js 的 serial）：这里也晚一个 tick，
    // 这样「收尾后立刻 list 就该看到新状态」这条会被测出来。
    async update(id, patch) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      const old = rows.get(id); if (old) rows.set(id, { ...old, ...patch });
    },
    async remove(id) { if (!rows.has(id)) return null; rows.delete(id); return { id }; },
    list({ limit = 60 } = {}) { return [...rows.values()].slice(0, limit); },
    detail(id) { return rows.get(id) ?? null; },
    async prune() {},
  };
}

// In-memory attachments double: content-addressed-ish ids, bytes kept in a Map.
function fakeAttachments({ fail = false } = {}) {
  const store = new Map();
  let seq = 0;
  return {
    store,
    async saveImage({ data, mediaType, name }) {
      if (fail) throw new Error('attachment store full');
      seq += 1;
      const ref = { attachmentId: `att-${seq}`, mediaType, bytes: data.length, width: 1024, height: 1024, name };
      store.set(ref.attachmentId, { ...ref, data });
      return ref;
    },
    async readImage(ref) {
      const entry = store.get(ref.attachmentId);
      if (!entry) throw new Error('missing attachment');
      return { ref: { attachmentId: entry.attachmentId, mediaType: entry.mediaType, bytes: entry.bytes, width: entry.width, height: entry.height }, data: entry.data };
    },
  };
}

// Every fake records its calls so a test can assert the exact graph that was posted.
function harness({ loras = [LORA], history, queue = null, gallery = null, attachments = null, objectInfoDown = false } = {}) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.includes('/object_info/LoraLoaderModelOnly')) {
      if (objectInfoDown) return new Response('{"error":"cold"}', { status: 503 });
      return new Response(JSON.stringify({
      LoraLoaderModelOnly: { input: { required: { lora_name: [loras] } } } }), { status: 200 });
    }
    if (url.endsWith('/prompt')) return new Response(JSON.stringify({ prompt_id: ID }), { status: 200 });
    if (url.includes('/history/')) return new Response(JSON.stringify(history || { [ID]: {
      status: { status_str: 'success' },
      outputs: { 13: { images: [{ filename: 'out_0001.png', subfolder: '', type: 'output' }] } } } }), { status: 200 });
    if (url.includes('/view?')) return new Response(imageBytes, { headers: { 'content-type': 'image/png' } });
    if (url.endsWith('/system_stats')) return new Response(JSON.stringify({ devices: [{ name: 'cuda:0', vram_free: 1, vram_total: 2 }] }));
    if (url.endsWith('/queue')) return new Response(JSON.stringify(queue || { queue_running: [1], queue_pending: [] }));
    throw new Error('unexpected URL ' + url);
  };
  const service = createImageService({ fetchImpl, gallery, attachments });
  const posted = () => JSON.parse(calls.find((item) => item.url.endsWith('/prompt')).options.body).prompt;
  return { service, calls, posted };
}

test('the render backend is the DeskOne gateway and lists that box workflows', async () => {
  const { service } = harness();
  const catalog = await service.workflows();
  assert.equal(catalog.provider.url, GATEWAY);
  assert.equal(catalog.defaultWorkflow, 'qwen-image');
  assert.deepEqual(catalog.workflows.map((item) => item.id), ['qwen-image', 'z-image', 'flux3-klein', 'moss']);
  const byId = Object.fromEntries(catalog.workflows.map((item) => [item.id, item]));
  assert.deepEqual(byId['qwen-image'].tiers.map((tier) => tier.id), ['standard']);
  assert.deepEqual(byId.moss.tiers.map((tier) => tier.id), ['high', 'standard', 'fast']);
  assert.equal(byId.moss.tiers.find((tier) => tier.id === 'fast').available, true);
  assert.equal(byId.moss.tiers.find((tier) => tier.id === 'standard').negative, true);
  assert.equal(byId.moss.tiers.find((tier) => tier.id === 'fast').negative, false);
});

test('qwen-image writes both prompts into its shared encoder and keeps the pinned graph', async () => {
  const { service, posted } = harness();
  const job = await service.submit({ workflow: 'qwen-image', prompt: 'a teapot', negative: 'blurry', graph: { evil: true } });
  assert.equal(job.status, 'queued');
  assert.equal(job.workflowName, 'Qwen-Image 2.1 · 文生图');
  assert.equal(job.steps, 28);
  const graph = posted();
  assert.equal(graph['470'].inputs.prompt, 'a teapot');
  assert.equal(graph['470'].inputs.negative_prompt, 'blurry');
  assert.equal(graph['475'].inputs.steps, 28);
  assert.equal(typeof graph['475'].inputs.seed, 'number');
  assert.equal(graph['473'].inputs.width, 768);
  assert.equal(graph.evil, undefined, 'client-supplied graph keys never reach the backend');
});

test('z-image and flux3 use their own prompt and negative nodes', async () => {
  const zed = harness();
  await zed.service.submit({ workflow: 'z-image', prompt: 'harbor', negative: 'watermark' });
  const zgraph = zed.posted();
  assert.equal(zgraph['4'].inputs.text, 'harbor');
  assert.equal(zgraph['5'].inputs.text, 'watermark');
  assert.equal(zgraph['2'].inputs.steps, 8);

  const flux = harness();
  await flux.service.submit({ workflow: 'flux3-klein', prompt: 'harbor', negative: 'watermark' });
  const fgraph = flux.posted();
  assert.equal(fgraph['29'].inputs.text, 'harbor');
  assert.equal(fgraph['36'].inputs.text, 'watermark');
  assert.equal(fgraph['31'].inputs.steps, 15);
  assert.equal(fgraph['34'], undefined, 'the prompt-upsampler branch is pruned from the shipped graph');
});

test('moss keeps its tiers: standard sets 25 steps, fast swaps in the LoRA graph', async () => {
  const standard = harness();
  await standard.service.submit({ workflow: 'moss', tier: 'standard', prompt: 'the subject', negative: 'no text' });
  const sGraph = standard.posted();
  assert.equal(sGraph['4'].inputs.text, 'the subject');
  assert.equal(sGraph['5'].inputs.text, 'no text');
  assert.equal(sGraph['8'].inputs.steps, 25);

  const fast = harness();
  const job = await fast.service.submit({ workflow: 'moss', tier: 'fast', prompt: 'a poster that says "hi"', negative: 'ignored' });
  assert.equal(job.steps, 4);
  assert.equal(job.negative, '', 'the fast tier has no negative branch and says so');
  const fGraph = fast.posted();
  assert.equal(fGraph['4'].inputs.text, 'a poster that says "hi"');
  assert.equal(fGraph['20'].inputs.lora_name, LORA);
  assert.equal(fGraph['33'].inputs.noise_seed >= 0, true);
  assert.equal(fGraph['5'], undefined);
});

test('a missing LoRA hides the fast tier and refuses to submit it', async () => {
  const { service } = harness({ loras: ['other.safetensors'] });
  const moss = (await service.workflows()).workflows.find((item) => item.id === 'moss');
  const fast = moss.tiers.find((tier) => tier.id === 'fast');
  assert.equal(fast.available, false);
  assert.match(fast.unavailableReason, /moss_sft_4step_rank_64_lora_comfyui\.safetensors/);
  assert.equal(moss.tiers.find((tier) => tier.id === 'standard').available, true);
  await assert.rejects(service.submit({ workflow: 'moss', tier: 'fast', prompt: 'x' }), { code: 'lora-missing' });
});

test('unknown workflow, tier and empty prompts never reach the backend', async () => {
  const { service, calls } = harness();
  await assert.rejects(service.submit({ workflow: 'nope', prompt: 'x' }), { code: 'bad-workflow' });
  await assert.rejects(service.submit({ workflow: 'moss', tier: 'turbo', prompt: 'x' }), { code: 'bad-tier' });
  await assert.rejects(service.submit({ workflow: 'qwen-image', prompt: '   ' }), { code: 'bad-image-input' });
  await assert.rejects(service.submit({ workflow: 'qwen-image', prompt: 'a'.repeat(6001) }), { code: 'bad-image-input' });
  assert.equal(calls.filter((item) => item.url.endsWith('/prompt')).length, 0);
  await assert.rejects(service.status(ID), { code: 'image-not-found' });
});

test('health reports readiness, device and queue depth', async () => {
  const { service } = harness();
  const value = await service.health();
  assert.equal(value.ok, true);
  assert.equal(value.provider, GATEWAY);
  assert.equal(value.devices[0].name, 'cuda:0');
  assert.equal(value.running, 1);
  assert.equal(value.pending, 0);
});

test('a cold gateway is reported as cold, not as a broken backend', async () => {
  const service = createImageService({ fetchImpl: async () => { throw new TypeError('fetch failed'); } });
  const value = await service.health();
  assert.equal(value.ok, false);
  assert.equal(value.cold, true);
  await assert.rejects(service.submit({ workflow: 'qwen-image', prompt: 'x' }), /连不上 ComfyUI/);
});

test('unsafe filenames are not proxied, failures and images round-trip', async () => {
  const unsafe = harness({ history: { [ID]: { status: { status_str: 'success' },
    outputs: { 13: { images: [{ filename: '../etc/passwd.png', subfolder: '', type: 'output' }] } } } } });
  await unsafe.service.submit({ workflow: 'qwen-image', prompt: 'test' });
  assert.equal((await unsafe.service.status(ID)).status, 'failed');
  await assert.rejects(unsafe.service.image(ID, 0), { code: 'image-not-found' });

  const failed = harness({ history: { [ID]: { status: { status_str: 'error' }, outputs: {} } } });
  await failed.service.submit({ workflow: 'qwen-image', prompt: 'test' });
  assert.equal((await failed.service.status(ID)).status, 'failed');

  const ok = harness();
  await ok.service.submit({ workflow: 'qwen-image', prompt: 'test' });
  assert.equal((await ok.service.status(ID)).status, 'completed');
  assert.deepEqual(await ok.service.image(ID, 0), { bytes: imageBytes, contentType: 'image/png' });
  assert.match(ok.calls.at(-1).url, /^http:\/\/127\.0\.0\.1:8288\/view\?filename=out_0001\.png&subfolder=&type=output$/);
});

test('each render is recorded in the gallery: queued first, then completed with its images', async () => {
  const gallery = fakeGallery();
  const { service } = harness({ gallery });
  const job = await service.submit({ workflow: 'qwen-image', prompt: 'a teapot', negative: 'blurry' });
  const queued = gallery.rows.get(job.id);
  assert.equal(queued.status, 'queued');
  assert.equal(queued.prompt, 'a teapot');
  assert.equal(queued.negative, 'blurry');
  assert.equal(queued.workflow, 'qwen-image');
  assert.equal(queued.tier, 'standard');
  assert.equal(queued.steps, 28);
  assert.equal(typeof queued.seed, 'number');
  assert.equal(queued.provider, GATEWAY);
  assert.equal(typeof job.seed, 'number', 'the seed is also on the live job');
  assert.equal(job.seed, queued.seed);

  await service.status(job.id);
  const done = gallery.rows.get(job.id);
  assert.equal(done.status, 'completed');
  assert.equal(done.images.length, 1);
  assert.equal(done.images[0].filename, 'out_0001.png');
});

test('a gallery record keeps the image reachable after the in-memory job is gone', async () => {
  const gallery = fakeGallery();
  const first = harness({ gallery });
  const job = await first.service.submit({ workflow: 'qwen-image', prompt: 'x' });
  await first.service.status(job.id);

  // A fresh service has an empty in-memory queue, like after a host restart.
  const second = harness({ gallery });
  const bytes = await second.service.image(job.id, 0);
  assert.deepEqual(bytes, { bytes: imageBytes, contentType: 'image/png' });
  assert.match(second.calls.at(-1).url, /^http:\/\/127\.0\.0\.1:8288\/view\?filename=out_0001\.png/);
  const history = await second.service.history({ limit: 10 });
  assert.equal(history.enabled, true);
  assert.equal(history.items[0].id, job.id);
  assert.equal(second.service.historyItem(job.id).prompt, 'x');
});

test('history reads an explicit failure reason when the record is unknown', async () => {
  const gallery = fakeGallery();
  const { service } = harness({ gallery });
  assert.throws(() => service.historyItem('missing'), { code: 'image-not-found' });
  const disabled = await harness().service.history();
  assert.equal(disabled.enabled, false);
  assert.deepEqual(disabled.items, []);
});

test('a completed render is cached locally so the gallery no longer needs ComfyUI', async () => {
  const gallery = fakeGallery();
  const attachments = fakeAttachments();
  const { service } = harness({ gallery, attachments });
  const job = await service.submit({ workflow: 'qwen-image', prompt: 'a teapot' });
  await service.status(job.id);
  const record = gallery.rows.get(job.id);
  assert.equal(record.saved.length, 1);
  assert.match(record.saved[0].attachmentId, /^att-/);
  assert.equal(attachments.store.size, 1);

  // A fresh service (empty queue) with ComfyUI unreachable must still serve the image.
  const offline = createImageService({
    gallery,
    attachments,
    fetchImpl: async () => { throw new TypeError('ECONNREFUSED'); },
  });
  const bytes = await offline.image(job.id, 0);
  assert.deepEqual(bytes, { bytes: imageBytes, contentType: 'image/png' });
});

test('a failed cache keeps the render usable from ComfyUI and records the gap', async () => {
  const gallery = fakeGallery();
  const warnings = [];
  const attachments = fakeAttachments({ fail: true });
  const service = createImageService({ gallery, attachments,
    onWarn: (message, error) => warnings.push(`${message}: ${error?.message}`),
    fetchImpl: async (url, options = {}) => {
      if (url.endsWith('/prompt')) return new Response(JSON.stringify({ prompt_id: ID }));
      if (url.includes('/history/')) return new Response(JSON.stringify({ [ID]: { status: { status_str: 'success' },
        outputs: { 13: { images: [{ filename: 'out_0001.png', subfolder: '', type: 'output' }] } } } }));
      if (url.includes('/view?')) return new Response(imageBytes, { headers: { 'content-type': 'image/png' } });
      throw new Error('unexpected ' + url);
    } });
  const job = await service.submit({ workflow: 'qwen-image', prompt: 'x' });
  await service.status(job.id);
  const record = gallery.rows.get(job.id);
  assert.deepEqual(record.saved, [null], 'the gap is recorded per image');
  assert.match(warnings.join(' '), /image cache failed/);
  const bytes = await service.image(job.id, 0);
  assert.deepEqual(bytes, { bytes: imageBytes, contentType: 'image/png' }, 'falls back to ComfyUI for that run');
});

test('冷态（/object_info 503）下 LoRA 档位不预检，直接提交 /prompt 唤醒', async () => {
  const { service, calls } = harness({ objectInfoDown: true });
  const catalog = await service.workflows();
  const fast = catalog.workflows.find((item) => item.id === 'moss')?.tiers.find((tier) => tier.id === 'fast');
  assert.equal(fast.available, true);
  const job = await service.submit({ workflow: 'moss', tier: 'fast', prompt: '一只猫' });
  assert.equal(job.status, 'queued');
  assert.ok(calls.some((item) => item.url.endsWith('/prompt')));
});


// ---- 失联的 queued 记录：宿主重启 / 页面关掉之后，图库里那条记录没人回写了 ---------------
// 不清收就会永远显示「排队中」；这里覆盖三条结论：ComfyUI 有结果就补写、还排在队列里就等、
// 两边都没有才算失联。
const oldQueued = (at = Date.now() - 10 * 60 * 1000) => ({
  id: ID, createdAt: new Date(at).toISOString(), provider: GATEWAY, workflow: 'qwen-image',
  workflowName: 'Qwen-Image 2.1 · 文生图', tier: 'standard', tierLabel: '标准', steps: 28, seed: 42,
  prompt: 'a teapot', negative: 'blurry', status: 'queued', images: [], saved: [], error: null,
});

test('打开图库时，ComfyUI 里还有结果的 queued 记录会被补写成完成（并落本机副本）', async () => {
  const gallery = fakeGallery();
  const attachments = fakeAttachments();
  gallery.rows.set(ID, oldQueued());
  const { service } = harness({ gallery, attachments });
  const listed = await service.history({ limit: 60 });
  assert.equal(listed.items[0].status, 'completed');
  const record = gallery.rows.get(ID);
  assert.equal(record.status, 'completed');
  assert.equal(record.images[0].filename, 'out_0001.png');
  assert.equal(record.saved.length, 1, '救回来的图也要落在本机，之后不依赖 ComfyUI');
});

test('ComfyUI 里查不到的 queued 记录落成「失联」，而不是一直排队', async () => {
  const gallery = fakeGallery();
  gallery.rows.set(ID, oldQueued());
  const { service } = harness({ gallery, history: {} });
  const listed = await service.history({ limit: 60 });
  const record = gallery.rows.get(ID);
  assert.equal(record.status, 'failed');
  assert.match(record.error, /已失联/);
  assert.equal(listed.items[0].status, 'failed');
});

test('还排在 ComfyUI 队列里的 queued 记录保持等待，不下结论', async () => {
  const gallery = fakeGallery();
  gallery.rows.set(ID, oldQueued());
  const { service } = harness({ gallery, history: {}, queue: { queue_running: [[1, ID]], queue_pending: [] } });
  await service.history({ limit: 60 });
  const record = gallery.rows.get(ID);
  assert.equal(record.status, 'queued');
  assert.equal(record.error, null);
});

test('宽限期内的 queued 记录不探测、也不判失联', async () => {
  const gallery = fakeGallery();
  gallery.rows.set(ID, { ...oldQueued(), createdAt: new Date().toISOString() });
  const { service, calls } = harness({ gallery, history: {} });
  await service.history({ limit: 60 });
  assert.equal(gallery.rows.get(ID).status, 'queued');
  assert.equal(calls.filter((item) => item.url.includes('/history/')).length, 0);
});

test('收尾只碰本后端自己的记录：MacBook 那端的 prompt_id 不拿本地网关去查', async () => {
  const gallery = fakeGallery();
  gallery.rows.set(ID, { ...oldQueued(), provider: 'macbook' });
  const { service, calls } = harness({ gallery });
  await service.history({ limit: 60 });
  assert.equal(gallery.rows.get(ID).status, 'queued');
  assert.equal(calls.filter((item) => item.url.includes('/history/')).length, 0);
});

test('收尾有节流：连点刷新不会每次都去问 ComfyUI', async () => {
  const gallery = fakeGallery();
  gallery.rows.set(ID, oldQueued());
  const { service, calls } = harness({ gallery, history: {} });
  await service.history({ limit: 60 });
  const probes = calls.filter((item) => item.url.includes('/history/')).length;
  assert.equal(probes, 1);
  await service.history({ limit: 60 });
  assert.equal(calls.filter((item) => item.url.includes('/history/')).length, probes);
});

test('宿主重启后 status() 能把图库里那条 queued 记录接回来继续跟', async () => {
  const gallery = fakeGallery();
  const attachments = fakeAttachments();
  const first = harness({ gallery, attachments });
  const job = await first.service.submit({ workflow: 'qwen-image', prompt: 'left in the queue' });
  // 新服务＝重启后的样子：内存队列空着，图库里还留着那条 queued。
  const second = harness({ gallery, attachments });
  const resumed = await second.service.status(job.id);
  assert.equal(resumed.status, 'completed');
  assert.equal(resumed.prompt, 'left in the queue');
  assert.equal(gallery.rows.get(job.id).status, 'completed');
  assert.equal(gallery.rows.get(job.id).saved.length, 1);
});


test('删掉一条记录后，图库与内存队列里都不再有它', async () => {
  const gallery = fakeGallery();
  const { service } = harness({ gallery });
  const job = await service.submit({ workflow: 'qwen-image', prompt: 'to be deleted' });
  assert.deepEqual(await service.forget(job.id), { id: job.id });
  assert.equal(gallery.rows.get(job.id), undefined);
  assert.equal(gallery.list({ limit: 10 }).some((row) => row.id === job.id), false);
  await assert.rejects(service.status(job.id), { code: 'image-not-found' }, '删除后连内存里的任务也一起清掉');
  await assert.rejects(service.forget(job.id), { code: 'image-not-found' });
  await assert.rejects(service.forget('not-a-uuid'), { code: 'image-not-found' });
});


test('回源取图成功后顺手补一份本机副本，而且不改写历史的完成时间', async () => {
  const gallery = fakeGallery();
  const attachments = fakeAttachments();
  gallery.rows.set(ID, {
    id: ID, createdAt: '2026-11-30T12:17:53.271Z', finishedAt: '2026-11-30T12:19:54.000Z',
    provider: GATEWAY, workflow: 'qwen-image', workflowName: 'Qwen-Image 2.1 · 文生图',
    tier: 'standard', tierLabel: '标准', steps: 28, seed: 42, prompt: 'recovered', negative: '',
    status: 'completed', images: [{ filename: 'out_0001.png', subfolder: '', type: 'output' }], saved: [], error: null,
  });
  const { service, calls } = harness({ gallery, attachments });
  assert.deepEqual(await service.image(ID, 0), { bytes: imageBytes, contentType: 'image/png' });
  const record = gallery.rows.get(ID);
  assert.equal(record.saved.length, 1, '回源成功后落一份本机副本');
  assert.match(record.saved[0].attachmentId, /^att-/);
  assert.equal(record.finishedAt, '2026-11-30T12:19:54.000Z', '补副本不能把完成时间改成现在');

  const views = calls.filter((item) => item.url.includes('/view?')).length;
  assert.equal(views, 1);
  assert.deepEqual(await service.image(ID, 0), { bytes: imageBytes, contentType: 'image/png' });
  assert.equal(calls.filter((item) => item.url.includes('/view?')).length, views, '第二次直接读本机副本，不碰 ComfyUI');
});

test('别的后端的 status 不会把记录接成本地任务', async () => {
  const gallery = fakeGallery();
  gallery.rows.set(ID, { ...oldQueued(), provider: 'macbook' });
  const { service } = harness({ gallery });
  await assert.rejects(service.status(ID), { code: 'image-not-found' });
});
