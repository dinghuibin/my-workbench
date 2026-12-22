import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDayone, DayoneError } from './dayone.js';

// 假 CLI 顶替真的 dayone：只验参数拼装、JSON 映射与错误转换，不碰真实日记库。
// 它会把收到的 argv 记进 FAKE_LOG，用来断言「到底传给 CLI 什么」。
const FIXTURE = path.join(import.meta.dirname, 'test-fixtures', 'fake-dayone.cjs');
chmodSync(FIXTURE, 0o755);
const dir = mkdtempSync(path.join(tmpdir(), 'mwb-dayone-'));
const log = path.join(dir, 'calls.log');
process.env.FAKE_LOG = log;
const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
const dayone = createDayone({ bin: FIXTURE });

test('overview：列本子并数条数，加密本标记出来', async () => {
  const value = await dayone.overview();
  assert.deepEqual(value.journals.map((item) => item.id), ['J1', 'J2']);
  assert.equal(value.journals[0].count, 2);
  assert.equal(value.journals[0].encrypted, false);
  assert.equal(value.journals[1].encrypted, true);
  assert.equal(value.journals[1].name, 'b64abc');
});

test('entries：date 转成 ISO，带上游标字段', async () => {
  const page = await dayone.entries({ journalId: 'J1', limit: 50 });
  assert.equal(page.entries[0].date, new Date(1700000000000).toISOString());
  assert.deepEqual(page.entries[0].tags, ['a']);
  assert.equal(page.hasMore, false);
});

test('entries：标题为空时用正文首行补（CLI 写的条目），正文不透给前端', async () => {
  const page = await dayone.entries({ journalId: 'J1', limit: 50 });
  assert.equal(page.entries[0].title, 't');
  assert.equal(page.entries[1].title, '# 工作台写的');
  assert.equal(page.entries[1].body, undefined);
  const last = calls().filter((call) => call[2] === 'list' && call[3] === 'entries').pop();
  assert.ok(last.some((word) => String(word).includes('body')), '要向 CLI 要 body 才能补标题');
});

test('entry：正文/标签/加密标记都映射出来', async () => {
  const entry = await dayone.entry({ journalId: 'J1', entryId: 'E1' });
  assert.equal(entry.body, '原正文');
  assert.equal(entry.encrypted, true);
  assert.equal(entry.timeZone, 'Asia/Shanghai');
  assert.equal(entry.journalId, 'J1');
});

test('entry：不传 journalId 也能读（搜索命中回来定位本子）', async () => {
  const entry = await dayone.entry({ entryId: 'E1' });
  assert.equal(entry.journalId, 'J1');
  const last = calls().filter((call) => call[3] === 'read').pop();
  assert.ok(!last.includes('--journal-id'));
});

test('create：正文走 stdin，标签逐个 --tag', async () => {
  const created = await dayone.create({ journalId: 'J1', body: '写一条', tags: ['x', 'y'] });
  assert.equal(created.id, 'E9');
  const last = calls().filter((call) => call[3] === 'write').pop();
  assert.deepEqual(last.slice(0, 5), ['--profile', 'production', 'entry', 'write', '--journal-id']);
  assert.equal(last.filter((word) => word === '--tag').length, 2);
});

test('update：改正文用 --entry-id；标签按差集 add/remove', async () => {
  await dayone.update({ journalId: 'J1', entryId: 'E1', body: '改过', tags: ['b'] });
  const list = calls();
  assert.ok(list.some((call) => call[3] === 'write' && call.includes('--entry-id')));
  const tag = list.filter((call) => call[3] === 'tag').pop();
  assert.ok(tag.includes('--add') && tag.includes('b'));
  assert.ok(tag.includes('--remove') && tag.includes('a'));
});

test('remove / search / sync', async () => {
  assert.equal((await dayone.remove({ journalId: 'J1', entryId: 'E1' })).queued, true);
  const hits = await dayone.search({ query: '想找的事' });
  assert.equal(hits[0].title, '命中');
  assert.equal(hits[0].score, 0.87);
  // 搜索结果里没有本子 id，留给 entry read 去换
  assert.equal(hits[0].journalId, '');
  const result = await dayone.sync();
  assert.equal(result.ok, true);
  assert.equal(result.locked, false);
});

test('参数校验：非法 id 直接拒，不启进程', async () => {
  await assert.rejects(() => dayone.entries({ journalId: 'J1 --x' }), (error) => error instanceof DayoneError && error.code === 'bad-id');
  await assert.rejects(() => dayone.create({ journalId: 'J1', body: '   ' }), (error) => error.code === 'bad-body');
  await assert.rejects(() => dayone.search({ query: '' }), (error) => error.code === 'bad-query');
});

test('onThisDay：按本地月-日匹配，命中补正文', async () => {
  // 假 CLI 的条目日期是 1700000000000 → 东八区 2023-11-15 06:13
  const value = await dayone.onThisDay({ monthDay: '11-15' });
  assert.equal(value.monthDay, '11-15');
  assert.equal(value.total, 2);
  assert.equal(value.hits[0].journalName, '本子');
  assert.equal(value.hits[0].body, '原正文');
  const none = await dayone.onThisDay({ monthDay: '01-01' });
  assert.equal(none.total, 0);
  await assert.rejects(() => dayone.onThisDay({ monthDay: 'xx' }), (error) => error.code === 'bad-day');
});

test('CLI 失败与二进制缺失都有明确错误码', async () => {
  const broken = createDayone({ bin: path.join(dir, 'missing-binary') });
  await assert.rejects(() => broken.overview(), (error) => error.code === 'dayone-missing');
});
