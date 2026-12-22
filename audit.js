// AI 审计：每次向工作台 AI 提交问题（或提示词改写）落一条 turn 记录。
//
// 目的：目前输入、回答、预览、确认都在内存里，刷新即失；数据行也没有 actor 字段，
// 整篇重写会把旧正文直接覆盖。这里把这些补成可回溯的本地记录，用于日后审计与调优。
//
// 存放在独立存储域 `my_workbench_audit`（per-record 布局）：主数据还是 my_workbench 的
// 一个 JSON 文档，审计记录一条一个文件，便于按日期批量清理、也不会把主数据撑大。
// 数据绝不出本机；默认滚动保留 90 天（可用 MY_WORKBENCH_AUDIT_DAYS 覆盖），
// 另有条数上限兜底（MY_WORKBENCH_AUDIT_MAX，默认 20000）。
import { randomUUID } from 'node:crypto';
import z from 'zod';
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain';

const DAY_MS = 86400000;
// 改动前正文最多留 2 万字：笔记页整篇重写的上限是 1.2 万字，够用且单条不会失控。
export const SNAPSHOT_CHARS = 20000;
const RECORD_CHARS = 4000;
// 底部 AI 条的问题上限是 800 字；提示词改写框允许 2000，所以这里按后者留。
const QUESTION_CHARS = 3000;
const MESSAGE_CHARS = 2400;
// 问答（RAG）的回答正文：比 message 长、比快照短，够回看一次完整作答。
const ANSWER_CHARS = 8000;
const SURFACES = ['daily', 'notes', 'projects', 'stakeholders', 'tools', 'qa', 'other'];
const STATUSES = ['pending', 'answered', 'created', 'proposed', 'approved', 'cancelled', 'expired', 'error'];

const contextSchema = z.object({
  label: z.string().nullable().optional(),
  date: z.string().nullable().optional(),
  noteId: z.string().nullable().optional(),
  lineIndex: z.number().int().optional(),
  lineText: z.string().nullable().optional(),
  projectId: z.string().nullable().optional(),
  branchId: z.string().nullable().optional(),
  entryId: z.string().nullable().optional(),
});
const turnSchema = z.object({
  id: z.string(),
  ts: z.string(),
  endedAt: z.string().nullable().optional(),
  surface: z.string(),
  question: z.string(),
  answer: z.string().nullable().optional(),
  status: z.enum(STATUSES),
  action: z.string().nullable().optional(),
  message: z.string().nullable().optional(),
  model: z.string().nullable().optional(),
  latencyMs: z.number().nullable().optional(),
  tokens: z.object({ prompt: z.number().optional(), completion: z.number().optional(), total: z.number().optional() }).optional(),
  context: contextSchema.optional(),
  created: z.object({
    kind: z.string(), id: z.string().nullable().optional(), title: z.string().nullable().optional(),
    count: z.number().int().optional(), noteId: z.string().nullable().optional(),
  }).optional(),
  proposal: z.object({
    action: z.string().nullable().optional(), kind: z.string().nullable().optional(),
    targetId: z.string().nullable().optional(), targetTitle: z.string().nullable().optional(),
    fields: z.array(z.string()).optional(), lineIndex: z.number().int().nullable().optional(),
    lineBefore: z.string().nullable().optional(), lineAfter: z.string().nullable().optional(),
    count: z.number().int().nullable().optional(),
  }).optional(),
  // 覆盖式改动（整篇重写 / 干系人整篇替换 / 行替换 / 删除）在生效前留下的原文。
  snapshot: z.object({
    table: z.string(), id: z.string(), revision: z.number().int().nullable().optional(),
    title: z.string().nullable().optional(), body: z.string().optional(),
    truncated: z.boolean().optional(), lineIndex: z.number().int().nullable().optional(),
    lineBefore: z.string().nullable().optional(), lineAfter: z.string().nullable().optional(),
    record: z.string().optional(),
  }).optional(),
  applied: z.object({
    kind: z.string().optional(), ids: z.array(z.string()).optional(),
    revision: z.number().int().nullable().optional(), count: z.number().int().optional(),
    skipped: z.number().int().optional(),
  }).optional(),
  error: z.object({ code: z.string().nullable().optional(), message: z.string() }).optional(),
});

export const auditDomain = defineDomain({
  name: 'my_workbench_audit', version: 1,
  // 一条一个文档：删旧记录只改一个文件，不必重写整份单元。
  layout: 'per-record',
  tables: { turns: domainTable(turnSchema) },
});

const nowIso = () => new Date().toISOString();
const clampText = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');
const tableOfAction = (action) => action === 'update_task' || action === 'delete_task' ? 'tasks'
  : action === 'update_project' ? 'projects'
  : action === 'update_branch' || action === 'delete_branch' ? 'branches'
  : action === 'update_entry' || action === 'delete_entry' || action === 'plan_dependencies' ? 'entries'
  : 'notes';

function capBody(value) {
  const text = typeof value === 'string' ? value : '';
  return text.length > SNAPSHOT_CHARS
    ? { body: text.slice(0, SNAPSHOT_CHARS), truncated: true }
    : { body: text, truncated: false };
}

function capRecord(row) {
  if (!row || typeof row !== 'object') return undefined;
  const { body, ...rest } = row;
  let json;
  try { json = JSON.stringify(rest); } catch { return undefined; }
  return json.length > RECORD_CHARS ? `${json.slice(0, RECORD_CHARS)}…` : json;
}

// 服务端只认这四类 surface，其余都算 other（待办池/回收站/工具页的输入框都走这里）。
export function normalizeSurface(value) {
  return value === 'daily' || value === 'notes' || value === 'projects' || value === 'stakeholders'
    || value === 'tools' || value === 'qa' ? value : 'other';
}

// 待确认改动的描述 + 改动前快照（纯函数，便于单测）。
export function describeProposal(suggestion) {
  const row = suggestion ?? {};
  const before = row.before;
  const proposal = {
    action: typeof row.action === 'string' ? row.action : null,
    kind: typeof row.kind === 'string' ? row.kind : null,
    targetId: typeof row.id === 'string' ? row.id : null,
    targetTitle: typeof row.title === 'string' ? row.title.slice(0, 200) : null,
    fields: row.patch && typeof row.patch === 'object' ? Object.keys(row.patch) : [],
    lineIndex: Number.isInteger(row.lineIndex) ? row.lineIndex : null,
    lineBefore: typeof row.lineBefore === 'string' ? row.lineBefore.slice(0, 2000) : null,
    lineAfter: typeof row.lineAfter === 'string' ? row.lineAfter.slice(0, 2000) : null,
    count: Array.isArray(row.plan) ? row.plan.length : Array.isArray(row.dates) ? row.dates.length : null,
  };
  const lines = {
    ...(proposal.lineIndex === null ? {} : { lineIndex: proposal.lineIndex }),
    ...(proposal.lineBefore === null ? {} : { lineBefore: proposal.lineBefore }),
    ...(proposal.lineAfter === null ? {} : { lineAfter: proposal.lineAfter }),
  };
  let snapshot;
  if (typeof before === 'string') {
    // 干系人页给的是整篇大纲文本，不是数据行。
    const { body, truncated } = capBody(before);
    snapshot = { table: 'notes', id: 'stakeholders', title: '干系人', revision: Number.isInteger(row.revision) ? row.revision : 0, body, truncated, ...lines };
  } else if (before && typeof before === 'object') {
    const { body, truncated } = capBody(before.body);
    snapshot = {
      table: tableOfAction(row.action), id: String(before.id ?? row.id ?? ''), revision: before.revision ?? row.revision ?? null,
      title: clampText(before.title ?? row.title, 200),
      ...(before.body === undefined ? {} : { body, truncated }),
      ...(capRecord(before) ? { record: capRecord(before) } : {}),
      ...lines,
    };
  }
  return { proposal, snapshot };
}

export function describeApplied(result) {
  if (!result || typeof result !== 'object') return undefined;
  if (result.kind === 'dated-lines') return { kind: 'dated-lines', count: Number(result.written) || 0, skipped: Number(result.skipped) || 0 };
  if (result.kind === 'dep-plan') return { kind: 'dep-plan', count: Number(result.applied) || 0 };
  if (result.id && result.revision != null) return { kind: typeof result.kind === 'string' ? result.kind : 'record', ids: [result.id], revision: result.revision };
  return { kind: typeof result.kind === 'string' ? result.kind : 'record' };
}

export function auditContextOf(options = {}, surface, label) {
  const entries = {};
  if (surface === 'daily' && typeof options.date === 'string') entries.date = options.date;
  if (typeof options.noteId === 'string') entries.noteId = options.noteId;
  if (surface === 'daily' && options.selection && Number.isInteger(options.selection.lineIndex)) {
    entries.lineIndex = options.selection.lineIndex;
    entries.lineText = clampText(options.selection.text, 200);
  }
  for (const key of ['projectId', 'branchId', 'entryId']) {
    if (typeof options[key] === 'string' && options[key]) entries[key] = options[key];
  }
  if (typeof label === 'string' && label.trim()) entries.label = clampText(label.trim(), 200);
  return Object.keys(entries).length ? entries : undefined;
}

// 进程被杀时请求会停在 pending；超过 10 分钟就按「中断」显示，别让面板一直说「进行中」。
const STALL_MS = 10 * 60 * 1000;
const light = (record) => {
  if (!record) return null;
  // 列表不带回答正文（一次 200 条 × 8k 字会把 aiLog 响应撑爆），只给长度；正文用 detail 单取。
  const { snapshot, answer, ...rest } = record;
  return { ...rest,
    answerChars: typeof answer === 'string' ? answer.length : 0,
    stalled: record.status === 'pending' && Date.now() - Date.parse(record.ts) > STALL_MS,
    snapshot: snapshot ? {
    table: snapshot.table, id: snapshot.id, title: snapshot.title ?? null,
    truncated: snapshot.truncated === true, chars: (snapshot.body ?? '').length,
  } : null };
};

export function createAudit(domain, options = {}) {
  const turns = domain.table('turns');
  const days = Number.isFinite(options.days) ? options.days : 90;
  const max = Number.isFinite(options.max) ? options.max : 20000;
  let prunedAt = 0;
  let queue = Promise.resolve();
  // 审计写入不能拖慢、也不能弄挂 AI：串行执行，错误只记日志。
  const serial = (fn) => {
    const next = queue.then(fn).catch((error) => { options.onError?.(error); });
    queue = next;
    return next;
  };
  const sorted = () => [...turns.entries()].map(([, value]) => value).sort((a, b) => (b.ts < a.ts ? -1 : b.ts > a.ts ? 1 : 0));
  const service = {
    get enabled() { return true; },
    get retentionDays() { return days; },
    get maxRecords() { return max; },
    begin(base) {
      const record = {
        id: base.id, ts: base.ts ?? nowIso(), surface: normalizeSurface(base.surface),
        question: clampText(base.question, QUESTION_CHARS), status: 'pending',
        ...(base.context ? { context: base.context } : {}),
      };
      const written = serial(() => turns.put(record.id, turnSchema.parse(record)));
      // 定期清理：不阻塞本次请求，也不因为清理失败而丢记录。
      if (Date.now() - prunedAt > 10 * 60 * 1000) { prunedAt = Date.now(); void service.prune(); }
      return written;
    },
    finish(id, patch = {}) {
      if (typeof id !== 'string') return Promise.resolve();
      return serial(() => {
        const current = turns.get(id);
        if (!current) return undefined;
        const safe = typeof patch.answer === 'string' ? { ...patch, answer: patch.answer.slice(0, ANSWER_CHARS) } : patch;
        return turns.update(id, (old) => turnSchema.parse({
          ...old, ...safe, endedAt: patch.endedAt ?? nowIso(),
        }));
      });
    },
    // 失败统一从这里落：已开过的 turn 补 error，没开过的（参数校验就挂了）就地补一条。
    fail(id, error, base = null) {
      if (typeof id !== 'string') return Promise.resolve();
      const detail = { code: typeof error?.code === 'string' ? error.code : null, message: clampText(error?.message ?? String(error), 500) };
      return serial(() => {
        const current = turns.get(id);
        if (current) {
          const status = current.status === 'pending' ? 'error' : current.status;
          return turns.update(id, (old) => turnSchema.parse({ ...old, status, error: detail, endedAt: nowIso() }));
        }
        if (!base) return undefined;
        const record = turnSchema.parse({
          id, ts: base.ts ?? nowIso(), surface: normalizeSurface(base.surface),
          question: clampText(base.question, QUESTION_CHARS), status: 'error',
          ...(base.context ? { context: base.context } : {}), error: detail, endedAt: nowIso(),
        });
        return turns.put(id, record);
      });
    },
    list(filter = {}) {
      const limit = Math.min(Math.max(Number(filter.limit) || 200, 1), 500);
      const surface = typeof filter.surface === 'string' && SURFACES.includes(filter.surface) ? filter.surface : null;
      const status = typeof filter.status === 'string' && STATUSES.includes(filter.status) ? filter.status : null;
      return sorted().filter((row) => (!surface || row.surface === surface) && (!status || row.status === status)).slice(0, limit).map(light);
    },
    detail(id) { return typeof id === 'string' ? turns.get(id) ?? null : null; },
    stats() {
      const rows = sorted();
      const byStatus = {}; const bySurface = {}; const byDay = {};
      let latency = 0; let latencyCount = 0;
      const tokens = { prompt: 0, completion: 0, total: 0 };
      for (const row of rows) {
        byStatus[row.status] = (byStatus[row.status] ?? 0) + 1;
        bySurface[row.surface] = (bySurface[row.surface] ?? 0) + 1;
        if (Number.isFinite(row.latencyMs) && row.status !== 'pending') { latency += row.latencyMs; latencyCount += 1; }
        for (const key of ['prompt', 'completion', 'total']) tokens[key] += Number(row.tokens?.[key]) || 0;
        const day = typeof row.ts === 'string' ? row.ts.slice(0, 10) : '';
        if (day) byDay[day] = (byDay[day] ?? 0) + 1;
      }
      const recent = Object.keys(byDay).sort().slice(-14).map((day) => ({ date: day, count: byDay[day] }));
      return {
        total: rows.length,
        byStatus, bySurface, days: recent,
        avgLatencyMs: latencyCount ? Math.round(latency / latencyCount) : null,
        tokens: tokens.total ? tokens : null,
        firstTs: rows.length ? rows[rows.length - 1].ts : null,
        lastTs: rows.length ? rows[0].ts : null,
        retentionDays: days, maxRecords: max, snapshotChars: SNAPSHOT_CHARS,
      };
    },
    exportJsonl(limit = 5000) {
      const all = sorted();
      const rows = all.slice(0, Math.min(Math.max(Number(limit) || 5000, 1), 5000));
      return { count: rows.length, total: all.length, jsonl: rows.map((row) => JSON.stringify(row)).join('\n') };
    },
    clear() { return serial(async () => { const ids = [...turns.entries()].map(([key]) => key); if (ids.length) await turns.deleteMany(ids); return { cleared: ids.length }; }); },
    prune() {
      return serial(async () => {
        const cutoff = new Date(Date.now() - days * DAY_MS).toISOString();
        const rows = sorted();
        const ids = new Set(rows.filter((row) => typeof row.ts === 'string' && row.ts < cutoff).map((row) => row.id));
        // 兜底：条数超上限时从最老的开始删。
        const kept = rows.filter((row) => !ids.has(row.id));
        for (let i = max; i < kept.length; i += 1) ids.add(kept[i].id);
        const list = [...ids];
        if (list.length) await turns.deleteMany(list);
        return { pruned: list.length };
      });
    },
  };
  // 打开即清一次：进程长期不重启也不会让文件无限增长。
  // 同时把 prunedAt 置为现在，避免紧接着的第一次 begin 又排一次清理（那样会删掉刚写进去的记录）。
  prunedAt = Date.now();
  void service.prune();
  return service;
}

// 供 index.js 用：审计域打不开时降级成空实现，工作台本身照常用。
export function createNullAudit(reason = '审计存储不可用') {
  const log = { enabled: false, retentionDays: 0, maxRecords: 0, reason };
  const noop = async () => undefined;
  return {
    ...log,
    begin: noop, finish: noop, fail: noop,
    list: () => [], detail: () => null,
    stats: () => ({ total: 0, byStatus: {}, bySurface: {}, days: [], avgLatencyMs: null, tokens: null, disabled: true, reason }),
    exportJsonl: () => ({ count: 0, total: 0, jsonl: '' }),
    clear: noop, prune: noop,
  };
}

export { randomUUID as auditId };
