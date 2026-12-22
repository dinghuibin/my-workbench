import test from 'node:test';
import assert from 'node:assert/strict';
import { createImageGallery, createNullGallery, imageGalleryDomain } from './gallery.js';

function fakeDomain() {
  const rows = new Map();
  return {
    rows,
    async close() {},
    table(name) {
      assert.equal(name, 'renders');
      return {
        get: (id) => rows.get(id),
        entries: () => rows.entries(),
        async put(id, record) { rows.set(id, record); },
        async update(id, fn) { const value = fn(rows.get(id)); rows.set(id, value); return value; },
        async delete(id) { rows.delete(id); },
        async deleteMany(ids) { ids.forEach((id) => rows.delete(id)); },
      };
    },
  };
}

const record = (id, at = '2026-11-29T00:00:00.000Z') => ({
  id, createdAt: at, workflow: 'qwen-image', workflowName: 'Qwen-Image 2.1 · 文生图',
  tier: 'standard', tierLabel: '标准', steps: 28, seed: 42, prompt: 'a teapot', negative: 'blurry',
  status: 'queued', images: [], provider: 'http://127.0.0.1:8288',
});

test('a render record is stored, updated with its images and read back newest first', async () => {
  const domain = fakeDomain();
  const gallery = createImageGallery(domain, { days: 180, max: 5000 });
  assert.equal(gallery.enabled, true);
  await gallery.add(record('b'));
  await gallery.add(record('a', '2026-11-29T00:05:00.000Z'));
  await gallery.update('b', { status: 'completed', images: [{ filename: 'out_0001.png', subfolder: '', type: 'output' }] });

  const list = gallery.list({ limit: 10 });
  assert.deepEqual(list.map((row) => row.id), ['a', 'b']);
  assert.equal(list[1].status, 'completed');
  assert.equal(list[1].imageCount, 1);
  const detail = gallery.detail('b');
  assert.equal(detail.prompt, 'a teapot');
  assert.equal(detail.seed, 42);
  assert.equal(detail.images[0].filename, 'out_0001.png');
  assert.equal(detail.finishedAt !== undefined, true);
});

test('updates keep the existing record and clamp runaway text', async () => {
  const domain = fakeDomain();
  const gallery = createImageGallery(domain);
  await gallery.add({ ...record('c'), prompt: 'x'.repeat(7000), negative: 'y'.repeat(4000) });
  const stored = gallery.detail('c');
  assert.equal(stored.prompt.length, 6000);
  assert.equal(stored.negative.length, 3000);
  await gallery.update('missing', { status: 'failed' });
  assert.equal(gallery.detail('missing'), null);
});

test('pruning drops records past the retention window and keeps the newest under the cap', async () => {
  const domain = fakeDomain();
  const gallery = createImageGallery(domain, { days: 1, max: 2 });
  await gallery.prune();
  await gallery.add(record('old', '2020-01-01T00:00:00.000Z'));
  await gallery.add(record('new1', new Date().toISOString()));
  await gallery.add(record('new2', new Date(Date.now() - 1000).toISOString()));
  await gallery.add(record('new3', new Date(Date.now() - 2000).toISOString()));
  await gallery.prune();
  const ids = gallery.list({ limit: 10 }).map((row) => row.id);
  assert.equal(ids.includes('old'), false);
  assert.equal(ids.length, 2);
  const stats = gallery.stats();
  assert.equal(stats.total, 2);
  assert.equal(stats.retentionDays, 1);
});

test('the null gallery degrades to an empty read-only view', () => {
  const gallery = createNullGallery('no domain');
  assert.equal(gallery.enabled, false);
  assert.deepEqual(gallery.list(), []);
  assert.equal(gallery.detail('x'), null);
  assert.equal(gallery.stats().disabled, true);
});

test('the domain declaration names its own per-record store', () => {
  assert.equal(imageGalleryDomain.name, 'my_workbench_images');
});


test('删除一条记录只清图库这一行，未知 id 不假装成功', async () => {
  const domain = fakeDomain();
  const gallery = createImageGallery(domain);
  await gallery.add(record('keep'));
  await gallery.add(record('drop', '2026-11-29T00:05:00.000Z'));
  const removed = await gallery.remove('drop');
  assert.deepEqual(removed, { id: 'drop' });
  assert.deepEqual(gallery.list({ limit: 10 }).map((row) => row.id), ['keep']);
  assert.equal(await gallery.remove('drop'), null, '已经删掉的不再报成功');
  assert.equal(await gallery.remove(''), null);
  assert.equal(createNullGallery('x').remove ? await createNullGallery('x').remove('a') : null, null);
});

test("the daily histogram buckets by the machine's calendar day, not by the UTC date", async () => {
  const domain = fakeDomain();
  const gallery = createImageGallery(domain);
  // 本地 12-01 00:30：在 UTC 里还是 11-30 16:30，旧实现会把它记到 11-30。
  const at = new Date(2026, 11, 1, 0, 30, 0, 0);
  await gallery.add(record('midnight', at.toISOString()));
  const days = gallery.stats().days;
  assert.deepEqual(days, [{ date: '2026-12-01', count: 1 }]);
});
