import { spawn } from 'node:child_process';

// Day One 桥：只经官方 CLI（@dayone/cli）读写，不直接碰 App 的数据库。
// 为什么走 CLI：端到端加密本的密钥在登录钥匙串里，只有 CLI 能解开；
// 写入还要过 outbox 队列再 sync，绕过它会把本地库和云端写岔。
const BIN = String(process.env.MY_WORKBENCH_DAYONE ?? '').trim() || '/opt/homebrew/bin/dayone';
const PROFILE = 'production';
// 一次 list entries 可能带回几百条正文，给足缓冲；超过就是异常，不要让宿主被 OOM。
const MAX_BUFFER = 32 * 1024 * 1024;
const SYNC_TIMEOUT = 10 * 60 * 1000;
const CALL_TIMEOUT = 90 * 1000;
const MAX_BODY = 100000;
const MAX_TAGS = 30;
const ID_RE = /^[0-9A-Za-z_-]{1,64}$/;

export class DayoneError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DayoneError';
    this.code = code;
  }
}

const checkId = (value, label) => {
  const text = String(value ?? '');
  if (!ID_RE.test(text)) throw new DayoneError('bad-id', label + '无效');
  return text;
};

const checkBody = (value) => {
  if (typeof value !== 'string' || !value.trim()) throw new DayoneError('bad-body', '正文不能为空');
  if (value.length > MAX_BODY) throw new DayoneError('bad-body', '正文超过 10 万字上限');
  return value;
};

const checkTags = (value) => {
  if (value == null) return null;
  if (!Array.isArray(value)) throw new DayoneError('bad-tags', '标签格式无效');
  if (value.length > MAX_TAGS) throw new DayoneError('bad-tags', '标签最多 ' + MAX_TAGS + ' 个');
  return value.map((tag) => {
    const text = String(tag ?? '').trim();
    if (!text || text.length > 100) throw new DayoneError('bad-tags', '标签需为 1–100 字');
    return text;
  });
};

// 用 spawn 而不是 execFile：写入走 --body-stdin，避免超长正文撞 ARG_MAX；
// 参数一律以数组传递，不经过 shell，正文里的引号/反引号不会变成命令。
function runBin(binPath, args, { input, timeout = CALL_TIMEOUT } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(binPath, ['--profile', PROFILE, ...args], {
        env: { ...process.env, DO_NOT_TRACK: '1' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      reject(new DayoneError('dayone-missing', '调用 Day One CLI 失败：' + (error?.message || String(error))));
      return;
    }
    const out = [];
    const err = [];
    let size = 0;
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      reject(new DayoneError('dayone-timeout', 'Day One CLI 超时（' + Math.round(timeout / 1000) + ' 秒）'));
    }, timeout);
    child.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BUFFER) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        reject(new DayoneError('dayone-large', 'Day One CLI 输出过大'));
        return;
      }
      out.push(chunk);
    });
    child.stderr.on('data', (chunk) => { err.push(chunk); });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new DayoneError(error?.code === 'ENOENT' ? 'dayone-missing' : 'dayone-error',
        error?.code === 'ENOENT' ? '找不到 Day One CLI（' + binPath + '）' : '调用 Day One CLI 失败：' + (error?.message || String(error))));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(out).toString('utf8');
      const stderr = Buffer.concat(err).toString('utf8');
      if (code !== 0) {
        // CLI 的错误信息比 JSON 更好读（sync 锁、钥匙串、参数错都在这里）。
        const detail = (stderr.trim() || stdout.trim() || '').split(/\r?\n/).filter(Boolean).slice(-3).join(' ');
        reject(new DayoneError('dayone-error', detail || 'Day One CLI 退出码 ' + code));
        return;
      }
      resolve({ stdout, stderr });
    });
    if (input != null) child.stdin.end(input); else child.stdin.end();
  });
}

const run = (args, options) => runBin(BIN, args, options);

const parseJson = (text, what) => {
  const body = String(text ?? '').trim();
  if (!body) throw new DayoneError('dayone-empty', what + '没有返回内容');
  try {
    return JSON.parse(body);
  } catch {
    throw new DayoneError('dayone-json', what + '返回的不是 JSON（CLI 版本不匹配？）');
  }
};

// 条目日期在 CLI 里是 epoch 毫秒，前端要按本机时区显示，所以这里就转成 ISO。
const iso = (ms) => {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return null;
  return new Date(value).toISOString();
};

// 「那年今日」按本机（东八区）的月-日匹配：条目存的是 UTC ISO，直接 slice 会错一天。
const localMonthDay = (isoText) => {
  if (!isoText) return '';
  try {
    return new Date(isoText).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' }).slice(5);
  } catch { return ''; }
};

// Day One 的标题是「正文首行」的派生值：App 里写的条目会把首行存进 title，
// CLI 写的条目 title 是空的（CLI 没有 --title，写入只带正文）。所以标题为空时
// 在读取侧从正文首行补出来——列表、搜索、那年今日都走这里，前端不用各自兜底。
const derivedTitle = (item) => {
  const given = typeof item?.title === 'string' ? item.title : '';
  if (given) return given;
  const first = String(item?.body ?? '').replace(/\r\n/g, '\n').split('\n')
    .map((line) => line.trim()).find(Boolean) || '';
  return first.slice(0, 200);
};

const compactEntry = (item) => ({
  id: item?.id ?? '',
  date: iso(item?.date),
  title: derivedTitle(item),
  tags: Array.isArray(item?.tags) ? item.tags : [],
  starred: item?.starred === true,
  updatedAt: item?.updated_at ?? null,
});

export function createDayone({ bin = BIN, now = () => Date.now() } = {}) {
  // 允许注入可执行文件，单测用一个假 CLI 顶替，不去碰真实日记库。
  const exec = (args, options) => (bin === BIN ? run(args, options) : runBin(bin, args, options));

  const listJournals = async () => {
    const payload = parseJson((await exec(['list', 'journals'])).stdout, '日记本列表');
    const items = Array.isArray(payload?.items) ? payload.items : [];
    return items.map((item) => ({
      id: String(item?.id ?? ''),
      // 端到端加密本的名字只有 CLI 拿得到密钥才解得出；解不开时 CLI 会返回密文，
      // 原样透出，前端标「加密」并显示短 id，别把它当成乱码。
      name: typeof item?.name === 'string' ? item.name : '',
      encrypted: item?.encryption && typeof item.encryption === 'object',
      shared: item?.is_shared === true,
      createdAt: iso(item?.created_at),
    })).filter((item) => item.id);
  };

  // 条数：CLI 的 list entries 不返回总数，只能翻页数 id；一页 1000、最多 20 页，
  // 够覆盖个人日记体量，再大就报「太多」而不是把宿主拖死。
  const countEntries = async (journalId) => {
    let cursor = null;
    let total = 0;
    for (let page = 0; page < 20; page += 1) {
      const args = ['list', 'entries', '--journal-id', journalId, '--limit', '1000', '--fields', 'id'];
      if (cursor) args.push('--cursor', cursor);
      const payload = parseJson((await exec(args)).stdout, '条目列表');
      const items = Array.isArray(payload?.items) ? payload.items : [];
      total += items.length;
      if (!payload?.has_more || !payload?.next_cursor) return total;
      cursor = String(payload.next_cursor);
    }
    return total;
  };

  return {
    status() {
      return { bin, profile: PROFILE };
    },

    async overview() {
      const journals = await listJournals();
      // 6 个本各数一次；串行即可，别把 CLI 并发打到抢同一把 sync 锁。
      const withCounts = [];
      for (const journal of journals) {
        let count = null;
        try { count = await countEntries(journal.id); } catch { count = null; }
        withCounts.push({ ...journal, count });
      }
      return { journals: withCounts, bin, generatedAt: new Date(now()).toISOString() };
    },

    async entries({ journalId, limit = 100, cursor = null } = {}) {
      const id = checkId(journalId, '日记本 id');
      const size = Math.min(Math.max(Number(limit) || 100, 1), 500);
      // body 只为补标题而来（title 为空时取首行），compactEntry 不会把它透出去：
      // 500 条约 150 KB、不到 1 秒，换来左栏不再满屏「（无标题）」。
      const args = ['list', 'entries', '--journal-id', id, '--limit', String(size),
        '--fields', 'id,date,title,body,tags,starred'];
      if (cursor) args.push('--cursor', String(cursor));
      const payload = parseJson((await exec(args)).stdout, '条目列表');
      return {
        entries: (Array.isArray(payload?.items) ? payload.items : []).map(compactEntry),
        nextCursor: payload?.next_cursor ?? null,
        hasMore: payload?.has_more === true,
      };
    },

    // journalId 可省略：搜索结果里没有本子 id，只能按 entry-id 读回来，
    // 本子归属由响应顶层的 journal_id 告诉前端。
    async entry({ journalId, entryId } = {}) {
      const entry = checkId(entryId, '条目 id');
      const journal = journalId ? checkId(journalId, '日记本 id') : '';
      const args = ['entry', 'read', '--entry-id', entry];
      if (journal) args.push('--journal-id', journal);
      const payload = parseJson((await exec(args)).stdout, '条目详情');
      const raw = payload?.entry ?? payload;
      return {
        id: String(raw?.id ?? entry),
        journalId: String(payload?.journal_id ?? journal ?? ''),
        date: iso(raw?.date),
        title: typeof raw?.title === 'string' ? raw.title : '',
        body: typeof raw?.body === 'string' ? raw.body : '',
        tags: Array.isArray(raw?.tags) ? raw.tags : [],
        starred: raw?.starred === true,
        encrypted: raw?.encrypted === true,
        timeZone: raw?.timeZone ?? null,
        // 附件元数据：图片靠 md5（原图）/ thumbnail.md5（缩略图）去 App 的本机缓存里取，
        // 这两个字段是正文里 `dayone-moment://` 唯一能落地的线索。
        moments: (Array.isArray(raw?.moments) ? raw.moments : []).map((moment) => ({
          id: String(moment?.id ?? ''),
          type: moment?.type ?? 'image',
          contentType: moment?.contentType ?? '',
          md5: moment?.md5 ?? '',
          thumbMd5: moment?.thumbnail?.md5 ?? '',
          width: moment?.width ?? null,
          height: moment?.height ?? null,
          filename: moment?.filename ?? '',
        })),
      };
    },

    async create({ journalId, body, tags = null, date = null, starred = null } = {}) {
      const journal = checkId(journalId, '日记本 id');
      const text = checkBody(body);
      const list = checkTags(tags);
      const args = ['entry', 'write', '--journal-id', journal, '--body-stdin'];
      for (const tag of list ?? []) args.push('--tag', tag);
      if (date) args.push('--date', String(date));
      if (starred === true) args.push('--starred', 'true');
      if (starred === false) args.push('--starred', 'false');
      const payload = parseJson((await exec(args, { input: text })).stdout, '写入条目');
      return { id: String(payload?.entry_id ?? ''), journalId: journal, queued: payload?.queued !== false };
    },

    // 改正文走 entry write --entry-id（同一条），改标签走 entry tag：后者只动标签、
    // 不重写正文，避免把别人的并发编辑覆盖掉。
    async update({ journalId, entryId, body = null, tags = null, starred = null } = {}) {
      const journal = checkId(journalId, '日记本 id');
      const entry = checkId(entryId, '条目 id');
      const list = checkTags(tags);
      let touched = false;
      if (body != null) {
        const text = checkBody(body);
        const args = ['entry', 'write', '--journal-id', journal, '--entry-id', entry, '--body-stdin'];
        if (starred === true) args.push('--starred', 'true');
        if (starred === false) args.push('--starred', 'false');
        parseJson((await exec(args, { input: text })).stdout, '更新条目');
        touched = true;
      } else if (starred != null) {
        // 只改星标：把当前正文原样写回会触发一次完整编辑，代价太大，
        // 这里明确拒绝，让前端把星标和正文一起存。
        throw new DayoneError('bad-update', '单独改星标暂不支持，请与正文一起保存');
      }
      if (list) {
        const current = await this.entry({ journalId: journal, entryId: entry }).catch(() => null);
        const have = new Set(current?.tags ?? []);
        const want = new Set(list);
        const add = [...want].filter((tag) => !have.has(tag));
        const remove = [...have].filter((tag) => !want.has(tag));
        if (add.length || remove.length) {
          const args = ['entry', 'tag', '--journal-id', journal, '--entry-id', entry];
          for (const tag of add) args.push('--add', tag);
          for (const tag of remove) args.push('--remove', tag);
          parseJson((await exec(args)).stdout, '更新标签');
          touched = true;
        }
      }
      if (!touched) throw new DayoneError('bad-update', '没有要保存的改动');
      return { id: entry, journalId: journal };
    },

    async remove({ journalId, entryId } = {}) {
      const journal = checkId(journalId, '日记本 id');
      const entry = checkId(entryId, '条目 id');
      const payload = parseJson((await exec(['entry', 'delete', '--journal-id', journal, '--entry-id', entry])).stdout, '删除条目');
      return { id: entry, queued: payload?.queued !== false };
    },

    // 语义检索（Apple 芯片有 embedding；Intel/Windows 退化为关键词），返回仍是条目摘要。
    async search({ query, limit = 20 } = {}) {
      const text = String(query ?? '').trim();
      if (!text) throw new DayoneError('bad-query', '请输入搜索词');
      if (text.length > 200) throw new DayoneError('bad-query', '搜索词过长');
      const size = Math.min(Math.max(Number(limit) || 20, 1), 100);
      const payload = parseJson((await exec(['search', 'entries', '--query', text, '--limit', String(size)])).stdout, '搜索');
      const items = Array.isArray(payload?.items) ? payload.items : [];
      // 真实形状：items[{ id, similarity, item: <条目> }]。条目里**没有**本子 id，
      // 所以这里留空，等前端点开时用 entry read 换回 journal_id。
      return items.map((item) => {
        const raw = item?.item ?? item?.entry ?? item;
        const hit = compactEntry(raw);
        return {
          ...hit,
          id: String(item?.id ?? hit.id ?? ''),
          journalId: String(item?.journal_id ?? raw?.journalId ?? ''),
          score: typeof item?.similarity === 'number' ? item.similarity
            : typeof item?.score === 'number' ? item.score : null,
        };
      });
    },

    // 那年今日：只读。逐个本子翻页扫一遍本地库，按本地月-日匹配；
    // 命中通常只有几条，再逐条读正文做摘要（读不到正文就只给标题）。
    async onThisDay({ monthDay } = {}) {
      const md = String(monthDay ?? '').padStart(5, '0');
      if (!/^\d{2}-\d{2}$/.test(md)) throw new DayoneError('bad-day', '日期格式无效');
      const journals = await listJournals();
      const hits = [];
      for (const journal of journals) {
        let cursor = null;
        for (let page = 0; page < 6; page += 1) {
            const args = ['list', 'entries', '--journal-id', journal.id, '--limit', '500', '--fields', 'id,date,title,body'];
          if (cursor) args.push('--cursor', cursor);
          const payload = parseJson((await exec(args)).stdout, '条目列表');
          for (const item of Array.isArray(payload?.items) ? payload.items : []) {
            const when = iso(item?.date);
            if (when && localMonthDay(when) === md) {
                hits.push({ id: String(item.id), journalId: journal.id, journalName: journal.name, date: when, title: derivedTitle(item) });
            }
          }
          if (!payload?.has_more || !payload?.next_cursor) break;
          cursor = String(payload.next_cursor);
        }
      }
      hits.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
      // 只给前 12 条补正文摘要，够一屏；再多就只显示标题。
      for (const hit of hits.slice(0, 12)) {
        try {
          const full = await this.entry({ journalId: hit.journalId, entryId: hit.id });
          hit.body = full.body;
        } catch { hit.body = ''; }
      }
      return { monthDay: md, hits, total: hits.length };
    },

    // 只有这一步会碰网络；写/删先落本地 outbox，不同步就只在本机。
    async sync() {
      const started = now();
      const payload = parseJson((await exec(['sync'], { timeout: SYNC_TIMEOUT })).stdout, '同步');
      return {
        ok: payload?.ok !== false,
        locked: payload?.locked === true,
        fatalError: payload?.fatal_error ?? null,
        durationMs: Math.max(0, now() - started),
      };
    },
  };
}
