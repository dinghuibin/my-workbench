// 阅读时长（只读）：从「我的书架」的 reading-time/<yyyy-mm-dd>.json 里取。
//
// 两个插件在同一个 DSH 进程里，但属于不同的包：书架是唯一写入方，工作台只读，
// 不复制、不改写，避免出现两套对不上的总数。读不到就退化成「今天没读」，
// 工作台其余部分照常。
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const SLOT = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DAYS = 400;

export function readingRoot() {
  if (process.env.MY_WORKBENCH_READING_DIR) return process.env.MY_WORKBENCH_READING_DIR;
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const base = process.env.SECOND_BRAIN_DATA_DIR || path.join(home, 'second-brain');
  return path.join(base, 'reading-time');
}

function summarize(date, raw) {
  const sessions = [];
  const books = new Map();
  for (const item of Array.isArray(raw?.sessions) ? raw.sessions : []) {
    const seconds = Math.round(Number(item?.seconds) || 0);
    if (seconds <= 0) continue;
    const surface = item.surface === 'mindmap' ? 'mindmap' : 'reader';
    const bookId = typeof item.bookId === 'string' ? item.bookId : '';
    const title = typeof item.title === 'string' ? item.title : '';
    sessions.push({ bookId, title, surface, startAt: item.startAt ?? null, endAt: item.endAt ?? null, seconds });
    const row = books.get(bookId) ?? { bookId, title, seconds: 0, readerSeconds: 0, mindmapSeconds: 0 };
    row.seconds += seconds;
    if (surface === 'mindmap') row.mindmapSeconds += seconds; else row.readerSeconds += seconds;
    if (!row.title && title) row.title = title;
    books.set(bookId, row);
  }
  if (!sessions.length) return null;
  sessions.sort((a, b) => String(a.startAt).localeCompare(String(b.startAt)));
  const readerSeconds = sessions.filter((item) => item.surface !== 'mindmap').reduce((sum, item) => sum + item.seconds, 0);
  const mindmapSeconds = sessions.filter((item) => item.surface === 'mindmap').reduce((sum, item) => sum + item.seconds, 0);
  return {
    date, seconds: readerSeconds + mindmapSeconds, readerSeconds, mindmapSeconds,
    books: [...books.values()].sort((a, b) => b.seconds - a.seconds),
    sessions,
  };
}

export function createReading({ root = readingRoot(), maxDays = MAX_DAYS, now = () => Date.now() } = {}) {
  const cache = new Map();

  async function readFile(date) {
    const file = path.join(root, `${date}.json`);
    let stat;
    try { stat = await fsp.stat(file); } catch { cache.delete(date); return null; }
    const stamp = `${stat.mtimeMs}:${stat.size}`;
    const hit = cache.get(date);
    if (hit && hit.stamp === stamp) return hit.value;
    let value = null;
    try {
      const raw = await fsp.readFile(file, 'utf8');
      value = summarize(date, raw.trim() ? JSON.parse(raw) : null);
    } catch { value = null; }
    cache.set(date, { stamp, value });
    return value;
  }

  async function snapshot() {
    let names = [];
    try { names = await fsp.readdir(root); } catch { return { days: [], totalSeconds: 0, updatedAt: new Date(now()).toISOString() }; }
    const dates = names.filter((name) => SLOT.test(name.replace(/\.json$/, '')) && name.endsWith('.json'))
      .map((name) => name.replace(/\.json$/, '')).sort().slice(-maxDays);
    const days = [];
    let totalSeconds = 0;
    for (const date of dates) {
      const value = await readFile(date);
      if (!value) continue;
      days.push(value);
      totalSeconds += value.seconds;
    }
    return { days, totalSeconds, updatedAt: new Date(now()).toISOString() };
  }

  return { snapshot, root };
}
