// 图库：每次出图落一条长期记录，供「图像生成 → 图库」回看。
//
// 为什么单独一个域：生成任务本来只活在宿主内存里（24 小时、最多 32 个），宿主一重启
// 就再也找不到上一次的提示词和参数。图库把「谁在什么时候用什么模型/档位/提示词/种子
// 出了哪张图」落盘。
//
// 图片本身：出图完成时 comfyui.js 就把字节抓回、经 attachments.saveImage() 存成
// **本机副本**（内容寻址，默认永不自动删除），记录里写 `saved[{attachmentId,…}]`；
// 后端输出目录（ComfyUI 的 output）只是副本没存下时的兜底来源。
// 所以「保留 180 天」说的是**记录**：清掉的是这里的行，attachments 里的对象不动，
// 到期后图库不再列出，但文件仍在本机。
//
// 存放在独立存储域 `my_workbench_images`（per-record 布局，一条一个文档），默认保留
// 180 天、最多 5000 条；读取失败或图片被清理时也要能说清楚原因，而不是空白。
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain';
import z from 'zod';

const DAY_MS = 86400000;
const STATUSES = ['queued', 'completed', 'failed'];

const imageSchema = z.object({
  filename: z.string(),
  subfolder: z.string().default(''),
  type: z.string().default('output'),
});

const savedSchema = z.object({
  attachmentId: z.string(),
  mediaType: z.string().nullable().optional(),
  bytes: z.number().int().nullable().optional(),
  width: z.number().int().nullable().optional(),
  height: z.number().int().nullable().optional(),
});

const renderSchema = z.object({
  id: z.string(),
  createdAt: z.string(),
  finishedAt: z.string().nullable().optional(),
  provider: z.string().nullable().optional(),
  workflow: z.string(),
  workflowName: z.string().nullable().optional(),
  tier: z.string().nullable().optional(),
  tierLabel: z.string().nullable().optional(),
  steps: z.number().int().nullable().optional(),
  seed: z.number().int().nullable().optional(),
  prompt: z.string(),
  negative: z.string().optional().default(''),
  status: z.enum(STATUSES),
  images: z.array(imageSchema).default([]),
  // 本机缓存的图片副本（attachments 引用）；null 表示那一张没缓存成功。
  saved: z.array(savedSchema.nullable()).default([]),
  error: z.string().nullable().optional(),
});

export const imageGalleryDomain = defineDomain({
  name: 'my_workbench_images', version: 1,
  layout: 'per-record',
  tables: { renders: domainTable(renderSchema) },
});

const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');
// 「每天出图数」按本机时区的自然日切：createdAt 存的是 UTC ISO，直接 slice(0, 10) 会把
// 东八区凌晨的记录算到前一天（就是用户报过的「时间不对」）。
const localDay = (iso) => {
  const value = new Date(iso);
  if (Number.isNaN(value.getTime())) return '';
  const pad = (part) => String(part).padStart(2, '0');
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
};
const light = (row) => ({
  id: row.id, createdAt: row.createdAt, finishedAt: row.finishedAt ?? null,
  provider: row.provider ?? null, workflow: row.workflow, workflowName: row.workflowName ?? null,
  tier: row.tier ?? null, tierLabel: row.tierLabel ?? null, steps: row.steps ?? null,
  seed: row.seed ?? null, prompt: row.prompt, negative: row.negative ?? '',
  status: row.status, imageCount: Array.isArray(row.images) ? row.images.length : 0,
  localCount: Array.isArray(row.saved) ? row.saved.filter(Boolean).length : 0,
  error: row.error ?? null,
});

export function createImageGallery(domain, options = {}) {
  const renders = domain.table('renders');
  const days = Number.isFinite(options.days) ? options.days : 180;
  const max = Number.isFinite(options.max) ? options.max : 5000;
  let prunedAt = 0;
  let queue = Promise.resolve();
  // 写图库不能拖慢或弄挂出图：串行执行，失败只回调日志。
  const serial = (fn) => {
    const next = queue.then(fn).catch((error) => { options.onError?.(error); });
    queue = next;
    return next;
  };
  const sorted = () => [...renders.entries()].map(([, value]) => value)
    .sort((a, b) => (b.createdAt < a.createdAt ? -1 : b.createdAt > a.createdAt ? 1 : 0));
  const service = {
    get enabled() { return true; },
    get retentionDays() { return days; },
    get maxRecords() { return max; },
    add(record) {
      if (typeof record?.id !== 'string') return Promise.resolve();
      const row = renderSchema.parse({
        ...record,
        prompt: text(record.prompt, 6000),
        negative: text(record.negative ?? '', 3000),
        error: record.error ? text(record.error, 500) : null,
      });
      const written = serial(() => renders.put(row.id, row));
      if (Date.now() - prunedAt > 10 * 60 * 1000) { prunedAt = Date.now(); void service.prune(); }
      return written;
    },
    update(id, patch = {}) {
      if (typeof id !== 'string') return Promise.resolve();
      return serial(() => {
        const current = renders.get(id);
        if (!current) return undefined;
        return renders.update(id, (old) => renderSchema.parse({
          ...old, ...patch, finishedAt: patch.finishedAt ?? new Date().toISOString(),
          error: patch.error ? text(patch.error, 500) : (patch.error === null ? null : old.error),
        }));
      });
    },
    // 列表只回元数据：图片要单取，避免一次拉几十张几 MB 的 PNG。
    list(filter = {}) {
      const limit = Math.min(Math.max(Number(filter.limit) || 60, 1), 300);
      return sorted().slice(0, limit).map(light);
    },
    detail(id) {
      if (typeof id !== 'string') return null;
      const row = renders.get(id);
      return row ?? null;
    },
    // 删一条记录（图库详情里的「删除记录」）：清的是图库这一行；attachments 里的本机副本
    // 是内容寻址的、可能被多处引用，所以不动——和保留期淘汰的口径一致。
    remove(id) {
      if (typeof id !== 'string' || !id) return Promise.resolve(null);
      return serial(async () => {
        if (!renders.get(id)) return null;
        await renders.delete(id);
        return { id };
      });
    },
    stats() {
      const rows = sorted();
      const byDay = {};
      for (const row of rows) {
        const day = typeof row.createdAt === 'string' ? localDay(row.createdAt) : '';
        if (day) byDay[day] = (byDay[day] ?? 0) + 1;
      }
      return { total: rows.length, days: Object.keys(byDay).sort().slice(-30).map((date) => ({ date, count: byDay[date] })),
        retentionDays: days, maxRecords: max };
    },
    prune() {
      return serial(async () => {
        const cutoff = new Date(Date.now() - days * DAY_MS).toISOString();
        const rows = sorted();
        const ids = new Set(rows.filter((row) => typeof row.createdAt === 'string' && row.createdAt < cutoff).map((row) => row.id));
        const kept = rows.filter((row) => !ids.has(row.id));
        for (let i = max; i < kept.length; i += 1) ids.add(kept[i].id);
        const list = [...ids];
        if (list.length) await renders.deleteMany(list);
        return { pruned: list.length };
      });
    },
  };
  prunedAt = Date.now();
  void service.prune();
  return service;
}

export function createNullGallery(reason = '图库存储不可用') {
  return {
    enabled: false, retentionDays: 0, maxRecords: 0, reason,
    add: async () => undefined, update: async () => undefined, remove: async () => null,
    list: () => [], detail: () => null,
    stats: () => ({ total: 0, days: [], disabled: true, reason }),
    prune: async () => undefined,
  };
}
