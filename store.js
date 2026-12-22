import { randomUUID } from 'node:crypto';
import z from 'zod';
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain';

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const noteSchema = z.object({
  id: z.string(), kind: z.enum(['daily', 'note']), date: date.nullable(), category: z.string(),
  title: z.string(), body: z.string(), tags: z.array(z.string()), links: z.array(z.string()),
  createdAt: z.string(), updatedAt: z.string(), deletedAt: z.string().nullable(), revision: z.number().int().positive(),
});
const taskSchema = z.object({
  id: z.string(), noteId: z.string(), title: z.string(), body: z.string(),
  dates: z.array(date), status: z.enum(['open', 'done']),
  createdAt: z.string(), updatedAt: z.string(), completedAt: z.string().nullable(),
  deletedAt: z.string().nullable(), revision: z.number().int().positive(),
});
// 项目 / 分支 / 时间线事项：分支是项目内的树（parentId 指向同项目分支，null 为根），
// 事项带日期（可选时间）挂到项目，也可选挂到某条分支。
const projectSchema = z.object({
  id: z.string(), title: z.string(), summary: z.string(), color: z.string(),
  status: z.enum(['active', 'archived']),
  // 项目周期：老记录没有这两个键，必须 optional，否则读取时会判 invalid-record。
  startDate: date.nullable().optional(), endDate: date.nullable().optional(),
  createdAt: z.string(), updatedAt: z.string(), deletedAt: z.string().nullable(),
  revision: z.number().int().positive(),
});
const branchSchema = z.object({
  id: z.string(), projectId: z.string(), parentId: z.string().nullable(),
  title: z.string(), summary: z.string(), color: z.string(), order: z.number().int().nonnegative(),
  // 分支自己的起止日期（分支不一定从项目开始才启动）：老记录没有这两个键，必须 optional
  startDate: date.nullable().optional(),
  endDate: date.nullable().optional(),
  createdAt: z.string(), updatedAt: z.string(), deletedAt: z.string().nullable(),
  revision: z.number().int().positive(),
});
const entrySchema = z.object({
  id: z.string(), projectId: z.string(), branchId: z.string().nullable(),
  title: z.string(), note: z.string(), date: date, time: z.string().nullable(),
  kind: z.enum(['plan', 'milestone', 'note']), status: z.enum(['open', 'done']),
  // 结束日期（区间事项；null/缺省＝当天单点）：老记录没有这个键，必须 optional
  endDate: date.nullable().optional(),
  // 负责人（干系人花名）：老记录没有这个键，必须 optional
  assignee: z.string().nullable().optional(),
  // 前置事项（本事项依赖它们）：老记录没有这个键，必须 optional
  deps: z.array(z.string()).optional(),
  createdAt: z.string(), updatedAt: z.string(), completedAt: z.string().nullable(),
  deletedAt: z.string().nullable(), revision: z.number().int().positive(),
});
const COLORS = new Set(['blue', 'green', 'amber', 'red', 'purple', 'teal', 'slate']);
export const workbenchDomain = defineDomain({
  name: 'my_workbench', version: 1,
  tables: {
    notes: domainTable(noteSchema), tasks: domainTable(taskSchema),
    projects: domainTable(projectSchema), project_branches: domainTable(branchSchema),
    project_entries: domainTable(entrySchema),
  },
});

export class WorkbenchError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const fail = (code, message) => { throw new WorkbenchError(code, message); };
const clean = (value, max = 200) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const day = (value) => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    Number.isNaN(Date.parse(`${value}T12:00:00Z`)) ||
    new Date(`${value}T12:00:00Z`).toISOString().slice(0, 10) !== value) fail('bad-date', '日期必须为有效的 YYYY-MM-DD');
  return value;
};
const dates = (value) => {
  if (!Array.isArray(value) || value.length > 64) fail('bad-dates', '日期列表无效或过长');
  return [...new Set(value.map(day))].sort();
};
const tags = (value) => {
  if (!Array.isArray(value) || value.length > 30) fail('bad-tags', '标签列表无效');
  return [...new Set(value.map((v) => clean(v, 50)).filter(Boolean))];
};
const links = (value) => {
  if (!Array.isArray(value) || value.length > 100) fail('bad-links', '关联列表无效');
  return [...new Set(value.map((v) => clean(v, 100)).filter(Boolean))];
};
const body = (value) => {
  if (typeof value !== 'string' || value.length > 100000) fail('bad-body', '正文须为不超过 10 万字的文本');
  return value;
};
const revision = (value) => {
  if (!Number.isSafeInteger(value) || value < 1) fail('bad-revision', '需提供正确的修订号');
  return value;
};
const active = (row) => row && !row.deletedAt;
const noteOrFail = (notes, id) => {
  const note = notes.get(id);
  if (!active(note)) fail('not-found', '笔记不存在或已删除');
  return note;
};
const colorName = (value, fallback = 'blue') => {
  if (value === undefined || value === null || value === '') return fallback;
  if (!COLORS.has(value)) fail('bad-color', '颜色无效');
  return value;
};
const timeOfDay = (value) => {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) fail('bad-time', '时间须为 HH:MM（24 小时制）');
  return value;
};

export function createWorkbench(domain) {
  const notes = domain.table('notes');
  const tasks = domain.table('tasks');
  const projects = domain.table('projects');
  const branches = domain.table('project_branches');
  const entries = domain.table('project_entries');
  const list = (table, includeDeleted = false) => [...table.entries()].map(([, value]) => value)
    .filter((value) => includeDeleted || active(value));
  let operations = Promise.resolve();
  const serialize = (fn) => {
    const next = operations.then(fn);
    operations = next.catch(() => {});
    return next;
  };
  const assertTask = (id) => { const row = tasks.get(id); if (!active(row)) fail('not-found', '任务不存在或已删除'); return row; };
  const projectOrFail = (id) => { const row = projects.get(id); if (!active(row)) fail('not-found', '项目不存在或已删除'); return row; };
  const branchOrFail = (id) => { const row = branches.get(id); if (!active(row)) fail('not-found', '分支不存在或已删除'); return row; };
  const entryOrFail = (id) => { const row = entries.get(id); if (!active(row)) fail('not-found', '事项不存在或已删除'); return row; };
  // 依赖：只能是同项目里存在的事项，不能指向自己，且不能成环。
  const depIds = (projectId, value, selfId = null) => {
    if (value === undefined || value === null) return null;
    if (!Array.isArray(value)) fail('bad-deps', '依赖必须是事项 id 数组');
    const unique = [...new Set(value.map((item) => typeof item === 'string' ? item.trim() : '').filter(Boolean))];
    if (unique.length > 20) fail('bad-deps', '一条事项最多 20 个前置');
    for (const id of unique) {
      if (id === selfId) fail('bad-deps', '事项不能依赖自己');
      const row = entries.get(id);
      if (!active(row) || row.projectId !== projectId) fail('bad-deps', '依赖的事项不属于该项目');
    }
    if (selfId && unique.length) {
      const seen = new Set(); const stack = [...unique];
      while (stack.length) {
        const id = stack.pop();
        if (id === selfId) fail('bad-deps', '依赖成环：这条事项间接依赖了自己');
        if (seen.has(id)) continue;
        seen.add(id);
        const row = entries.get(id);
        if (row) stack.push(...(row.deps ?? []));
      }
    }
    return unique;
  };
  const subtreeOf = (projectId, rootId) => {
    const all = list(branches).filter((row) => row.projectId === projectId);
    const ids = new Set([rootId]);
    let grew = true;
    while (grew) { grew = false; for (const row of all) if (row.parentId && ids.has(row.parentId) && !ids.has(row.id)) { ids.add(row.id); grew = true; } }
    return ids;
  };
  return {
    snapshot() {
      return {
        notes: list(notes), tasks: list(tasks).filter((task) => active(notes.get(task.noteId))),
        projects: list(projects).filter((project) => active(project))
          .map((project) => ({ ...project, startDate: project.startDate ?? null, endDate: project.endDate ?? null })),
        branches: list(branches).filter((branch) => active(projects.get(branch.projectId))),
        entries: list(entries).filter((entry) => active(projects.get(entry.projectId)))
          .map((entry) => ({ ...entry, endDate: entry.endDate ?? null, assignee: entry.assignee ?? null, deps: (entry.deps ?? []).filter((id) => {
            const row = entries.get(id); return Boolean(row) && active(row);
          }) })),
      };
    },
    backup() {
      return { format: 'my-workbench-v1', exportedAt: new Date().toISOString(), notes: list(notes, true), tasks: list(tasks, true),
        projects: list(projects, true), branches: list(branches, true), entries: list(entries, true) };
    },
    trash() {
      return { notes: list(notes, true).filter((n) => n.deletedAt), tasks: list(tasks, true).filter((t) => t.deletedAt && active(notes.get(t.noteId))),
        branches: list(branches, true).filter((b) => b.deletedAt), entries: list(entries, true).filter((e) => e.deletedAt) };
    },
    getNote(id) { return noteOrFail(notes, id); },
    getTask(id) { return assertTask(id); },
    async createNote(input = {}, { reuseIdenticalTitle = false, onCreated } = {}) {
      const kind = input.kind === 'daily' ? 'daily' : 'note';
      const noteDate = kind === 'daily' ? day(input.date) : null;
      const create = async () => {
        if (kind === 'daily') {
          const existing = list(notes).find((n) => n.kind === 'daily' && n.date === noteDate);
          if (existing) return existing;
        }
        const title = kind === 'daily' ? noteDate : clean(input.title);
        if (!title) fail('bad-title', '请输入笔记标题');
        const text = body(input.body ?? '');
        if (kind === 'note' && reuseIdenticalTitle) {
          const matches = list(notes).filter((n) => n.kind === 'note' && n.category !== 'stakeholders' && n.title === title);
          if (matches.length === 1 && matches[0].body === text) return matches[0];
          if (matches.length) fail('conflict', '同名笔记已存在，不会覆盖；请改标题或到工作台编辑');
        }
        const now = new Date().toISOString();
        const record = { id: randomUUID(), kind, date: noteDate, title, body: text,
          category: kind === 'daily' ? 'daily' : clean(input.category || '项目事务', 60),
          tags: tags(input.tags ?? []), links: links(input.links ?? []), createdAt: now,
          updatedAt: now, deletedAt: null, revision: 1 };
        await notes.put(record.id, record);
        onCreated?.();
        return record;
      };
      return serialize(create);
    },
    async updateNote(id, expectedRevision, patch = {}) {
      if (!patch || typeof patch !== 'object' || Array.isArray(patch) || Object.keys(patch).some((key) => !['title', 'body', 'category', 'tags', 'links'].includes(key))) fail('bad-patch', '不可修改此笔记字段');
      return serialize(() => notes.update(id, (old) => {
        if (!active(old)) fail('not-found', '笔记不存在或已删除');
        if (old.revision !== revision(expectedRevision)) fail('conflict', '笔记已被其他操作修改，请刷新后重试');
        const next = { ...old, updatedAt: new Date().toISOString(), revision: old.revision + 1 };
        if (patch.title !== undefined) {
          if (old.kind === 'daily') fail('bad-patch', 'Daily 标题不可修改');
          next.title = clean(patch.title);
          if (!next.title) fail('bad-title', '笔记标题不能为空');
        }
        if (patch.body !== undefined) next.body = body(patch.body);
        if (patch.category !== undefined) next.category = clean(patch.category, 60);
        if (patch.tags !== undefined) next.tags = tags(patch.tags);
        if (patch.links !== undefined) next.links = links(patch.links);
        return next;
      }));
    },
    async deleteNote(id, expectedRevision) {
      return serialize(() => notes.update(id, (old) => {
        if (!active(old)) fail('not-found', '笔记不存在或已删除');
        if (old.revision !== revision(expectedRevision)) fail('conflict', '笔记已被修改');
        return { ...old, deletedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), revision: old.revision + 1 };
      }));
    },
    async restoreNote(id, expectedRevision) {
      return serialize(() => notes.update(id, (old) => {
        if (!old?.deletedAt) fail('not-found', '回收站中没有该笔记');
        if (old.revision !== revision(expectedRevision)) fail('conflict', '笔记已被修改');
        // Other active dailies could have been created in the meantime.
        if (old.kind === 'daily' && list(notes).some((n) => n.id !== id && n.kind === 'daily' && n.date === old.date)) fail('conflict', '该日期已有另一篇 Daily');
        return { ...old, deletedAt: null, updatedAt: new Date().toISOString(), revision: old.revision + 1 };
      }));
    },
    async createTask(input = {}) {
      return serialize(async () => {
        const owner = noteOrFail(notes, input.noteId);
        const title = clean(input.title, 500);
        if (!title) fail('bad-title', '任务标题不能为空');
        const now = new Date().toISOString();
        const record = { id: randomUUID(), noteId: owner.id, title, body: body(input.body ?? ''),
          dates: dates(input.dates ?? []), status: 'open', createdAt: now, updatedAt: now,
          completedAt: null, deletedAt: null, revision: 1 };
        await tasks.put(record.id, record);
        return record;
      });
    },
    async updateTask(id, expectedRevision, patch = {}) {
      if (!patch || typeof patch !== 'object' || Array.isArray(patch) || Object.keys(patch).some((key) => !['title', 'body', 'dates', 'status', 'noteId'].includes(key))) fail('bad-patch', '不可修改此任务字段');
      return serialize(() => tasks.update(id, (old) => {
        if (!active(old) || !active(notes.get(old.noteId))) fail('not-found', '任务不存在或归属笔记已删除');
        if (old.revision !== revision(expectedRevision)) fail('conflict', '任务已被其他操作修改，请刷新后重试');
        const next = { ...old, revision: old.revision + 1, updatedAt: new Date().toISOString() };
        if (patch.title !== undefined) { next.title = clean(patch.title, 500); if (!next.title) fail('bad-title', '任务标题不能为空'); }
        if (patch.body !== undefined) next.body = body(patch.body);
        if (patch.dates !== undefined) next.dates = dates(patch.dates);
        if (patch.noteId !== undefined) next.noteId = noteOrFail(notes, patch.noteId).id;
        if (patch.status !== undefined) {
          if (!['open', 'done'].includes(patch.status)) fail('bad-status', '任务状态无效');
          next.status = patch.status;
          next.completedAt = patch.status === 'done' ? new Date().toISOString() : null;
        }
        return next;
      }));
    },
    async deleteTask(id, expectedRevision) {
      return serialize(() => tasks.update(id, (old) => {
        if (!active(old) || !active(notes.get(old.noteId))) fail('not-found', '任务不存在或归属笔记已删除');
        if (old.revision !== revision(expectedRevision)) fail('conflict', '任务已被修改');
        return { ...old, deletedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), revision: old.revision + 1 };
      }));
    },
    async restoreTask(id, expectedRevision) {
      return serialize(() => tasks.update(id, (old) => {
        if (!old?.deletedAt) fail('not-found', '回收站中没有该任务');
        if (old.revision !== revision(expectedRevision)) fail('conflict', '任务已被修改');
        noteOrFail(notes, old.noteId);
        return { ...old, deletedAt: null, updatedAt: new Date().toISOString(), revision: old.revision + 1 };
      }));
    },
    // ---- 项目：项目内分支树 + 带日期的事项（时间线） --------------------------
    async createProject(input = {}) {
      return serialize(async () => {
        const title = clean(input.title, 120);
        if (!title) fail('bad-title', '请输入项目名称');
        const now = new Date().toISOString();
        const startDate = input.startDate ? day(input.startDate) : null;
        const endDate = input.endDate ? day(input.endDate) : null;
        if (startDate && endDate && startDate > endDate) fail('bad-range', '开始日期不能晚于结束日期');
        const record = { id: randomUUID(), title, summary: clean(input.summary, 2000),
          color: colorName(input.color), status: 'active', startDate, endDate,
          createdAt: now, updatedAt: now, deletedAt: null, revision: 1 };
        await projects.put(record.id, record);
        return record;
      });
    },
    async updateProject(id, expectedRevision, patch = {}) {
      if (!patch || typeof patch !== 'object' || Array.isArray(patch) || Object.keys(patch).some((key) => !['title', 'summary', 'color', 'status', 'startDate', 'endDate'].includes(key))) fail('bad-patch', '不可修改此项目字段');
      return serialize(() => projects.update(id, (old) => {
        if (!active(old)) fail('not-found', '项目不存在或已删除');
        if (old.revision !== revision(expectedRevision)) fail('conflict', '项目已被其他操作修改，请刷新后重试');
        const next = { ...old, startDate: old.startDate ?? null, endDate: old.endDate ?? null,
          revision: old.revision + 1, updatedAt: new Date().toISOString() };
        if (patch.title !== undefined) { next.title = clean(patch.title, 120); if (!next.title) fail('bad-title', '项目名称不能为空'); }
        if (patch.summary !== undefined) next.summary = clean(patch.summary, 2000);
        if (patch.color !== undefined) next.color = colorName(patch.color);
        if (patch.status !== undefined) {
          if (!['active', 'archived'].includes(patch.status)) fail('bad-status', '项目状态无效');
          next.status = patch.status;
        }
        if (patch.startDate !== undefined) next.startDate = patch.startDate === null || patch.startDate === '' ? null : day(patch.startDate);
        if (patch.endDate !== undefined) next.endDate = patch.endDate === null || patch.endDate === '' ? null : day(patch.endDate);
        if (next.startDate && next.endDate && next.startDate > next.endDate) fail('bad-range', '开始日期不能晚于结束日期');
        return next;
      }));
    },
    async createBranch(input = {}) {
      return serialize(async () => {
        const project = projectOrFail(input.projectId);
        const parentId = input.parentId === undefined || input.parentId === null || input.parentId === '' ? null : clean(input.parentId, 100);
        if (parentId) {
          const parent = branchOrFail(parentId);
          if (parent.projectId !== project.id) fail('bad-parent', '上级分支不属于该项目');
        }
        const title = clean(input.title, 120);
        if (!title) fail('bad-title', '请输入分支名称');
        const siblings = list(branches).filter((row) => row.projectId === project.id && row.parentId === parentId);
        const now = new Date().toISOString();
        const startDate = input.startDate === undefined || input.startDate === null || input.startDate === '' ? null : day(input.startDate);
        const endDate = input.endDate === undefined || input.endDate === null || input.endDate === '' ? null : day(input.endDate);
        if (startDate && endDate && startDate > endDate) fail('bad-range', '分支开始日期不能晚于结束日期');
        const record = { id: randomUUID(), projectId: project.id, parentId, title,
          summary: clean(input.summary, 2000), color: colorName(input.color || project.color),
          startDate, endDate,
          order: siblings.reduce((max, row) => Math.max(max, row.order), -1) + 1,
          createdAt: now, updatedAt: now, deletedAt: null, revision: 1 };
        await branches.put(record.id, record);
        return record;
      });
    },
    async updateBranch(id, expectedRevision, patch = {}) {
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)
        || Object.keys(patch).some((key) => !['title', 'summary', 'color', 'startDate', 'endDate'].includes(key))) fail('bad-patch', '不可修改此分支字段');
      return serialize(() => branches.update(id, (old) => {
        if (!active(old)) fail('not-found', '分支不存在或已删除');
        if (old.revision !== revision(expectedRevision)) fail('conflict', '分支已被其他操作修改，请刷新后重试');
        const next = { ...old, revision: old.revision + 1, updatedAt: new Date().toISOString() };
        if (patch.title !== undefined) { next.title = clean(patch.title, 120); if (!next.title) fail('bad-title', '分支名称不能为空'); }
        if (patch.summary !== undefined) next.summary = clean(patch.summary, 2000);
        if (patch.color !== undefined) next.color = colorName(patch.color);
        if (patch.startDate !== undefined) next.startDate = patch.startDate === null || patch.startDate === '' ? null : day(patch.startDate);
        if (patch.endDate !== undefined) next.endDate = patch.endDate === null || patch.endDate === '' ? null : day(patch.endDate);
        if (next.startDate && next.endDate && next.startDate > next.endDate) fail('bad-range', '分支开始日期不能晚于结束日期');
        return next;
      }));
    },
    async deleteBranch(id, expectedRevision) {
      return serialize(async () => {
        const root = branchOrFail(id);
        if (root.revision !== revision(expectedRevision)) fail('conflict', '分支已被修改，请刷新后重试');
        const doomed = subtreeOf(root.projectId, root.id);
        const now = new Date().toISOString();
        for (const branchId of doomed) {
          await branches.update(branchId, (old) => ({ ...old, deletedAt: now, updatedAt: now, revision: old.revision + 1 }));
        }
        // 事项不随风而逝：挂到被删分支上的事项回到项目时间线。
        for (const entry of list(entries)) {
          if (entry.branchId && doomed.has(entry.branchId)) {
            await entries.update(entry.id, (old) => ({ ...old, branchId: null, updatedAt: now, revision: old.revision + 1 }));
          }
        }
        return { deleted: [...doomed] };
      });
    },
    async restoreBranch(id, expectedRevision) {
      return serialize(() => branches.update(id, (old) => {
        if (!old?.deletedAt) fail('not-found', '回收站中没有该分支');
        if (old.revision !== revision(expectedRevision)) fail('conflict', '分支已被修改');
        projectOrFail(old.projectId);
        const parent = old.parentId ? branches.get(old.parentId) : null;
        return { ...old, parentId: parent && !parent.deletedAt ? parent.id : null,
          deletedAt: null, updatedAt: new Date().toISOString(), revision: old.revision + 1 };
      }));
    },
    async createEntry(input = {}) {
      return serialize(async () => {
        const project = projectOrFail(input.projectId);
        const branchId = input.branchId === undefined || input.branchId === null || input.branchId === '' ? null : clean(input.branchId, 100);
        if (branchId) {
          const branch = branchOrFail(branchId);
          if (branch.projectId !== project.id) fail('bad-branch', '分支不属于该项目');
        }
        const title = clean(input.title, 300);
        if (!title) fail('bad-title', '请输入事项标题');
        const startDate = day(input.date);
        const endDate = input.endDate ? day(input.endDate) : null;
        if (endDate && endDate < startDate) fail('bad-range', '结束日期不能早于开始日期');
        const kind = ['plan', 'milestone', 'note'].includes(input.kind) ? input.kind : 'plan';
        // 里程碑是一个点，不跨天；给了跨天的结束日期直接拒绝，避免画出矛盾的条。
        if (kind === 'milestone' && endDate && endDate !== startDate) fail('bad-range', '里程碑不能跨天，请改用「计划」或去掉结束日期');
        const now = new Date().toISOString();
        const record = { id: randomUUID(), projectId: project.id, branchId, title,
          note: clean(input.note, 5000), date: startDate, endDate: endDate === startDate ? null : endDate,
          time: timeOfDay(input.time),
          kind,
          assignee: clean(String(input.assignee ?? '').replace(/^@/, ''), 20) || null,
          deps: depIds(project.id, input.deps) ?? [],
          status: 'open', createdAt: now, updatedAt: now, completedAt: null,
          deletedAt: null, revision: 1 };
        await entries.put(record.id, record);
        return record;
      });
    },
    async updateEntry(id, expectedRevision, patch = {}) {
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) fail('bad-patch', '不可修改此事项字段');
      {
        // 指名到底是哪个字段不被接受：前端比宿主新时，这里能直接看出来该重载了。
        const allowed = ['title', 'note', 'date', 'time', 'branchId', 'kind', 'status', 'deps', 'assignee', 'endDate'];
        const extra = Object.keys(patch).filter((key) => !allowed.includes(key));
        if (extra.length) fail('bad-patch', `不可修改此事项字段：${extra.join('、')}（服务端可能还是旧版，重启 dsh web 后重试）`);
      }
      return serialize(() => entries.update(id, (old) => {
        if (!active(old)) fail('not-found', '事项不存在或已删除');
        if (old.revision !== revision(expectedRevision)) fail('conflict', '事项已被其他操作修改，请刷新后重试');
        const next = { ...old, revision: old.revision + 1, updatedAt: new Date().toISOString() };
        if (patch.title !== undefined) { next.title = clean(patch.title, 300); if (!next.title) fail('bad-title', '事项标题不能为空'); }
        if (patch.note !== undefined) next.note = clean(patch.note, 5000);
        if (patch.date !== undefined) next.date = day(patch.date);
        if (patch.time !== undefined) next.time = timeOfDay(patch.time);
        if (patch.branchId !== undefined) {
          if (patch.branchId === null || patch.branchId === '') next.branchId = null;
          else {
            const branch = branchOrFail(patch.branchId);
            if (branch.projectId !== old.projectId) fail('bad-branch', '分支不属于该项目');
            next.branchId = branch.id;
          }
        }
        if (patch.kind !== undefined) {
          if (!['plan', 'milestone', 'note'].includes(patch.kind)) fail('bad-kind', '事项类型无效');
          next.kind = patch.kind;
        }
        if (patch.status !== undefined) {
          if (!['open', 'done'].includes(patch.status)) fail('bad-status', '事项状态无效');
          next.status = patch.status;
          next.completedAt = patch.status === 'done' ? new Date().toISOString() : null;
        }
        if (patch.endDate !== undefined) {
          next.endDate = patch.endDate === null || patch.endDate === '' ? null : day(patch.endDate);
          if (next.endDate === next.date) next.endDate = null;
        }
        if (next.endDate && next.endDate < next.date) fail('bad-range', '结束日期不能早于开始日期');
        if (next.kind === 'milestone' && next.endDate && next.endDate !== next.date) fail('bad-range', '里程碑不能跨天');
        if (patch.assignee !== undefined) next.assignee = clean(String(patch.assignee ?? '').replace(/^@/, ''), 20) || null;
        if (patch.deps !== undefined) next.deps = depIds(old.projectId, patch.deps, old.id) ?? [];
        return next;
      }));
    },
    async deleteEntry(id, expectedRevision) {
      return serialize(async () => {
        const target = entries.get(id);
        if (!active(target)) fail('not-found', '事项不存在或已删除');
        if (target.revision !== revision(expectedRevision)) fail('conflict', '事项已被修改');
        const now = new Date().toISOString();
        // 先把别人对它的依赖摘掉，避免时间轴上留下悬空箭头
        for (const row of list(entries)) {
          if (row.id === id || !(row.deps ?? []).includes(id)) continue;
          await entries.update(row.id, (old) => ({ ...old, deps: (old.deps ?? []).filter((dep) => dep !== id),
            updatedAt: now, revision: old.revision + 1 }));
        }
        return entries.update(id, (old) => ({ ...old, deletedAt: now, updatedAt: now, revision: old.revision + 1 }));
      });
    },
    async restoreEntry(id, expectedRevision) {
      return serialize(() => entries.update(id, (old) => {
        if (!old?.deletedAt) fail('not-found', '回收站中没有该事项');
        if (old.revision !== revision(expectedRevision)) fail('conflict', '事项已被修改');
        projectOrFail(old.projectId);
        const branch = old.branchId ? branches.get(old.branchId) : null;
        return { ...old, branchId: branch && !branch.deletedAt ? branch.id : null,
          deletedAt: null, updatedAt: new Date().toISOString(), revision: old.revision + 1 };
      }));
    },
  };
}
