import test from 'node:test';
import assert from 'node:assert/strict';
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain';
import { createImageService } from './comfyui.js';
import { createImageWorkflowStore, imageWorkflowsDomain } from './image-workflows.js';

// Exercise the real domain write queue and reopen/schema validation without touching disk.
async function openStore(t) {
  const tables = Object.create(null);
  let writes = 0;
  const backend = { kv: { async open(descriptor) {
    assert.equal(descriptor.name, imageWorkflowsDomain.name);
    return {
      async loadAll() { return { tables: JSON.parse(JSON.stringify(tables)), global: null }; },
      async putRecord(table, key, value) {
        writes += 1;
        (tables[table] ??= Object.create(null))[key] = JSON.parse(JSON.stringify(value));
      },
      async close() {},
    };
  } } };
  const facility = new DomainFacility({
    storage: { backend: { get: () => backend } }, emit() {},
  }, { backend: 'test' });
  t.after(() => facility.closeAll());
  const open = async () => {
    const domain = await facility.open(imageWorkflowsDomain);
    return { store: createImageWorkflowStore(domain), close: () => domain.close() };
  };
  return { ...await open(), open, writes: () => writes };
}

const registration = (patch = {}) => ({
  provider: 'local', id: 'demo', name: 'Demo',
  graph: {
    '1': { class_type: 'CLIPTextEncode', inputs: { text: '' } },
    '2': { class_type: 'KSampler', inputs: { seed: 0, steps: 10 } },
    '3': { class_type: 'SaveImage', inputs: { images: ['2', 0] } },
  },
  bindings: { positive: { nodeId: '1', input: 'text' }, seed: { nodeId: '2', input: 'seed' } },
  ...patch,
});

test('added workflows reopen from storage and stay isolated by provider', async (t) => {
  const { store, close, open } = await openStore(t);
  const local = registration({ note: 'Local workflow' });
  const mac = registration({ provider: 'macbook', name: 'Mac Demo' });
  mac.graph['2'].inputs.steps = 20;
  assert.deepEqual(await store.add(local), { id: 'custom-demo', provider: 'local', name: 'Demo', status: 'added' });
  assert.deepEqual(await store.list('macbook'), []);
  assert.deepEqual(await store.add(mac), { id: 'custom-demo', provider: 'macbook', name: 'Mac Demo', status: 'added' });
  await close();

  const { store: reopened } = await open();
  for (const entry of [local, mac]) {
    const rows = await reopened.list(entry.provider);
    assert.deepEqual(rows.map(({ id, name }) => ({ id, name })), [{ id: 'custom-demo', name: entry.name }]);
    assert.deepEqual(rows[0].inlineGraph, entry.graph);
    assert.equal(Object.hasOwn(rows[0], 'graph'), false, 'stored custom workflows do not refer to graph files');
  }
  assert.equal((await reopened.list('local'))[0].note, local.note);
  assert.equal((await reopened.add(local)).status, 'unchanged');
});

test('concurrent duplicates persist once and conflicting same-provider registrations cannot overwrite', async (t) => {
  const { store, writes } = await openStore(t);
  const results = await Promise.all(Array.from({ length: 8 }, () => store.add(registration())));
  assert.deepEqual(results.map(({ status }) => status).sort(), ['added', ...Array(7).fill('unchanged')]);
  assert.ok(results.every(({ id }) => id === 'custom-demo'));
  assert.equal(writes(), 1);

  const changed = registration();
  changed.graph['2'].inputs.steps = 25;
  await assert.rejects(store.add(changed), { code: 'workflow-conflict' });
  assert.deepEqual((await store.list('local')).map(({ inlineGraph }) => inlineGraph), [registration().graph]);
  assert.equal(writes(), 1);
});

test('registration rejects UI exports, malformed API graphs, and invalid editable mappings', async (t) => {
  const { store, writes } = await openStore(t);
  const invalid = [
    ['UI export', ({ graph }) => ({ graph: { nodes: Object.values(graph), links: [] } })],
    ['empty graph', () => ({ graph: {} })],
    ['unmapped node with no class_type', ({ graph }) => ({ graph: { ...graph, '3': { inputs: {} } } })],
    ['node inputs are not an object', ({ graph }) => ({ graph: { ...graph, '3': { class_type: 'SaveImage', inputs: [] } } })],
    ['dangling link', ({ graph }) => { graph['3'].inputs.images = ['99', 0]; return { graph }; }],
    ['preview-only output', ({ graph }) => { graph['3'].class_type = 'PreviewImage'; return { graph }; }],
    ['missing positive mapping', ({ bindings }) => ({ bindings: { seed: bindings.seed } })],
    ['missing seed mapping', ({ bindings }) => ({ bindings: { positive: bindings.positive } })],
    ['mapping to a missing node', ({ bindings }) => ({ bindings: { ...bindings, positive: { nodeId: '99', input: 'text' } } })],
    ['mapping to a missing input', ({ bindings }) => ({ bindings: { ...bindings, positive: { nodeId: '1', input: 'typo' } } })],
    ['mapping to a linked input', ({ graph }) => { graph['1'].inputs.text = ['2', 0]; return { graph }; }],
  ];
  for (const [label, mutate] of invalid) {
    const request = registration();
    await assert.rejects(store.add({ ...request, ...mutate(request) }), { code: 'bad-workflow' }, label);
  }
  assert.deepEqual(await store.list('local'), []);
  assert.equal(writes(), 0);
});

test('the image service lists custom workflows without graph data and submits only server-stored graphs', async (t) => {
  const { store } = await openStore(t);
  const posted = [];
  const service = createImageService({
    base: 'http://comfy.test',
    getCustomWorkflows: () => store.list('local'),
    fetchImpl: async (url, options) => {
      if (url.endsWith('/object_info/LoraLoaderModelOnly')) return Response.json({});
      assert.equal(url, 'http://comfy.test/prompt');
      assert.equal(options.method, 'POST');
      posted.push(JSON.parse(options.body).prompt);
      return Response.json({ prompt_id: `f6a09aab-5514-40a1-8d5a-${String(posted.length).padStart(12, '0')}` });
    },
  });
  const catalogBefore = await service.workflows();
  const input = registration({ note: 'A custom workflow', defaultNegative: 'avoid blur' });
  input.graph['4'] = { class_type: 'CLIPTextEncode', inputs: { text: 'graph-only sentinel' } };
  input.bindings.negative = { nodeId: '4', input: 'text' };
  input.bindings.steps = { nodeId: '2', input: 'steps' };
  await store.add(input);
  await store.add(registration({ provider: 'macbook', id: 'mac-only' }));

  const catalog = await service.workflows();
  assert.equal(catalog.defaultWorkflow, catalogBefore.defaultWorkflow);
  assert.equal(catalog.defaultTier, catalogBefore.defaultTier);
  assert.deepEqual(catalog.workflows.map(({ id }) => id), [...catalogBefore.workflows.map(({ id }) => id), 'custom-demo']);
  const custom = catalog.workflows.find(({ id }) => id === 'custom-demo');
  assert.equal(custom.name, 'Demo');
  assert.equal(custom.note, input.note);
  assert.equal(custom.defaultNegative, input.defaultNegative);
  assert.equal(custom.tiers.length, 1);
  assert.equal(custom.tiers[0].negative, true);
  assert.doesNotMatch(JSON.stringify(custom), /"(?:inlineGraph|graph|edit|bindings)"\s*:|graph-only sentinel/);

  await assert.rejects(service.submit({ workflow: 'custom-mac-only', prompt: 'no' }), { code: 'bad-workflow' });
  assert.equal(posted.length, 0);
  const job = await service.submit({ workflow: custom.id, tier: custom.tiers[0].id, prompt: 'a teapot', graph: { injected: true } });
  assert.equal(job.status, 'queued');
  assert.equal(job.workflow, custom.id);
  assert.equal(job.workflowName, 'Demo');
  assert.equal(job.steps, 10);
  assert.ok(Number.isSafeInteger(job.seed) && job.seed >= 0);
  const expected = structuredClone(input.graph);
  expected['1'].inputs.text = 'a teapot';
  expected['2'].inputs.seed = job.seed;
  expected['4'].inputs.text = input.defaultNegative;
  assert.deepEqual(posted[0], expected);

  const second = await service.submit({ workflow: custom.id, tier: custom.tiers[0].id, prompt: 'a cup', negative: 'no letters' });
  expected['1'].inputs.text = 'a cup';
  expected['2'].inputs.seed = second.seed;
  expected['4'].inputs.text = 'no letters';
  assert.deepEqual(posted[1], expected);
  assert.deepEqual((await store.list('local'))[0].inlineGraph, input.graph, 'submission must not mutate the stored template');
});
