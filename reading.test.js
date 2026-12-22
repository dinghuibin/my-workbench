// 阅读时长（工作台只读侧）：按天聚合、按书汇总、坏文件不拖垮日历。
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fsp from 'node:fs/promises';
import { createReading } from './reading.js';

async function fixture() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mwb-reading-'));
  await fsp.mkdir(path.join(dir, 'reading-time'), { recursive: true });
  await fsp.writeFile(path.join(dir, 'reading-time', '2026-12-12.json'), JSON.stringify({
    date: '2026-12-12',
    sessions: [
      { id: 'a', bookId: '48c1705637aa', title: '曾国藩传', surface: 'reader', startAt: '2026-12-12T13:00:00.000Z', endAt: '2026-12-12T13:20:00.000Z', seconds: 1200 },
      { id: 'b', bookId: '48c1705637aa', title: '曾国藩传', surface: 'mindmap', startAt: '2026-12-12T14:00:00.000Z', endAt: '2026-12-12T14:10:00.000Z', seconds: 600 },
      { id: 'c', bookId: '9b0b171f8103', title: '激荡三十年', surface: 'reader', startAt: '2026-12-12T15:00:00.000Z', endAt: '2026-12-12T15:05:00.000Z', seconds: 300 },
    ],
  }));
  await fsp.writeFile(path.join(dir, 'reading-time', '2026-12-13.json'), JSON.stringify({
    date: '2026-12-13',
    sessions: [{ id: 'd', bookId: '48c1705637aa', title: '曾国藩传', surface: 'reader', startAt: '2026-12-13T01:00:00.000Z', endAt: '2026-12-13T01:10:00.000Z', seconds: 600 }],
  }));
  await fsp.writeFile(path.join(dir, 'reading-time', '2026-12-14.json'), '{ 坏掉的 json');
  return dir;
}

test('按天聚合：阅读/拆书分开，书按总时长排序', async () => {
  const dir = await fixture();
  const reading = createReading({ root: path.join(dir, 'reading-time') });
  const snapshot = await reading.snapshot();
  assert.deepEqual(snapshot.days.map((day) => day.date), ['2026-12-12', '2026-12-13']);
  const first = snapshot.days[0];
  assert.equal(first.seconds, 2100);
  assert.equal(first.readerSeconds, 1500);
  assert.equal(first.mindmapSeconds, 600);
  assert.equal(first.books[0].bookId, '48c1705637aa');
  assert.equal(first.books[0].seconds, 1800);
  assert.equal(first.books[1].seconds, 300);
  assert.equal(first.sessions.length, 3);
  assert.equal(snapshot.totalSeconds, 2700);
  await fsp.rm(dir, { recursive: true, force: true });
});

test('坏文件与空目录：返回空数据而不是抛错', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mwb-reading-'));
  const empty = createReading({ root: path.join(dir, 'nope') });
  assert.deepEqual((await empty.snapshot()).days, []);
  await fsp.mkdir(path.join(dir, 'reading-time'));
  await fsp.writeFile(path.join(dir, 'reading-time', '2026-12-13.json'), '{oops');
  const broken = createReading({ root: path.join(dir, 'reading-time') });
  assert.deepEqual((await broken.snapshot()).days, []);
  await fsp.rm(dir, { recursive: true, force: true });
});

test('缓存跟着 mtime 走：文件更新后能看到新时长', async () => {
  const dir = await fixture();
  const reading = createReading({ root: path.join(dir, 'reading-time') });
  await reading.snapshot();
  await fsp.writeFile(path.join(dir, 'reading-time', '2026-12-13.json'), JSON.stringify({
    date: '2026-12-13',
    sessions: [{ id: 'd', bookId: '48c1705637aa', title: '曾国藩传', surface: 'reader', startAt: '2026-12-13T01:00:00.000Z', endAt: '2026-12-13T01:30:00.000Z', seconds: 1800 }],
  }));
  const snapshot = await reading.snapshot();
  assert.equal(snapshot.days.find((day) => day.date === '2026-12-13').seconds, 1800);
  await fsp.rm(dir, { recursive: true, force: true });
});
