// 会话工具：把工作台的核心数据（项目 / 任务 / Daily·日程 / 笔记）暴露给 DSH Agent。
// 默认不进上下文：所有 detail 工具先被 agent 级 ctx.tools.restrict({deny}) 遮住，
// 只有 workbench_tools 常驻；调用 load 后才在下一个 model step 出现
// （DSH 的 ToolSearch / 渐进式披露）。
import { WorkbenchError } from './store.js';
import { deleteDailyLine, rewriteDailyLineText, toggleDailyTodo } from './ai.js';
import { recordConversationNote } from './conversation-activity.js';

const COLORS = ['blue', 'green', 'amber', 'red', 'purple', 'teal', 'slate'];
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_AGENDA_DAYS = 14;

// workbench_tools 的两级目录：按左侧 tab 给数量，再按组列出详情。
// 组名 = 左侧导航 tab 的 key（daily / projects / notes / wiki / qa / exam / stakeholders / images / trash）；
// search 不是 tab，是跨 tab 的搜索，单列最后。diary / log 没有会话工具。
const GROUP_HINTS = {
  daily: 'Daily · 正文行、时间安排 agenda、任务',
  projects: '项目 · 项目 / 分支 / 时间轴事项',
  notes: '我的工作台笔记 · 我的工作 / 项目 / 计划 / 待办 / 想法（不是 Wiki）',
  wiki: '东宫 Wiki · 客观、可复用的知识；12 个高级工具（4 个核心 search/get/write/append 常驻）',
  qa: '问答 / 青藜知识库',
  exam: '考试 / 试题',
  stakeholders: '干系人',
  images: '图像生成 · 自定义 ComfyUI 工作流',
  trash: '回收站列表与恢复',
  search: '跨 tab 搜索（笔记、任务、项目、事项）',
};
const GROUP_ORDER = ['daily', 'projects', 'notes', 'wiki', 'qa', 'exam', 'stakeholders', 'images', 'trash', 'search'];

function fail(code, message) { throw new WorkbenchError(code, message); }

function shanghaiToday() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function addDays(date, days) {
  const parts = date.split('-').map(Number);
  return new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + days)).toISOString().slice(0, 10);
}

function isRealDay(value) {
  if (typeof value !== 'string' || !DAY_RE.test(value)) return false;
  const parts = value.split('-').map(Number);
  return new Date(Date.UTC(parts[0], parts[1] - 1, parts[2])).toISOString().slice(0, 10) === value;
}

// 日期参数也可以用 today / tomorrow / yesterday，省得模型自己换算。
function resolveDate(value, fallback = 'today') {
  let text = value;
  if (text === undefined || text === null || text === '') text = fallback;
  if (text === undefined) return undefined;
  text = String(text).trim();
  if (text === 'today') return shanghaiToday();
  if (text === 'tomorrow') return addDays(shanghaiToday(), 1);
  if (text === 'yesterday') return addDays(shanghaiToday(), -1);
  return text;
}

function requireDate(value, fallback = 'today') {
  const day = resolveDate(value, fallback);
  if (!isRealDay(day)) fail('bad-date', '日期须为有效的 YYYY-MM-DD（也可用 today / tomorrow / yesterday）');
  return day;
}

function datePatch(value) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return '';
  return requireDate(value);
}

function normalizeTime(value) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return '';
  const text = String(value).trim();
  const match = /^(\d{1,2}):(\d{2})$/.exec(text);
  if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) fail('bad-time', '时间须为 HH:MM（24 小时制）');
  return String(match[1]).padStart(2, '0') + ':' + match[2];
}

function limitOf(value, fallback, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(Math.floor(n), max);
}

function snippet(value, n = 160) {
  const plain = String(value ?? '').replace(/\s+/g, ' ').trim();
  return plain.length > n ? plain.slice(0, n - 1) + '…' : plain;
}

function clockOf(minutes) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');
}

// 与 client.js 顶部的 workbenchSchedule 保持一致：Daily「时间安排」的只读投影。
// 只解析指定的时间；没写结束时间按 30 分钟占位；[[日期]] 可以把一行带到另一天。
export function workbenchSchedule(daily, tasks, date, dailies = []) {
  const digit = (value) => {
    if (/^\d+$/.test(value)) return Number(value);
    const numbers = {零:0,一:1,二:2,两:2,三:3,四:4,五:5,六:6,七:7,八:8,九:9};
    if (value === '十') return 10;
    if (value.includes('十')) { const [a,b] = value.split('十'); return (a ? numbers[a] : 1)*10+(b ? numbers[b] : 0); }
    return numbers[value];
  };
  const timePattern = /(?<![\d:：.])(凌晨|早上|上午|中午|下午|傍晚|晚上)?\s*(\d{1,2}|[零一二两三四五六七八九十]{1,3})(?:[:：](\d{2})(?!\d)|[点时](?:(半|一刻|三刻)|(\d{1,2}|[零一二两三四五六七八九十]{1,3})分?)?)/g;
  const parse = (match, inherited = '') => {
    const period = match[1] || inherited;
    let hour = digit(match[2]);
    const minute = match[3] ? Number(match[3]) : match[4] ? ({半:30,一刻:15,三刻:45})[match[4]] : match[5] ? digit(match[5]) : 0;
    if (!Number.isFinite(hour) || !Number.isFinite(minute) || hour > 23 || minute > 59) return null;
    if (['下午','傍晚','晚上'].includes(period) && hour < 12) hour += 12;
    if (period === '中午' && hour < 11) hour += 12;
    if (['凌晨','晚上'].includes(period) && hour === 12) hour = 0;
    return hour*60+minute;
  };
  const rows = [];
  const add = (text, key, { linked = false, filterDates = true } = {}) => {
    const done = /^\s*[-*+]\s*\[[xX]\]/.test(text);
    const head = text.split(' //')[0];
    const links = [...head.matchAll(/\[\[(\d{4}-\d{2}-\d{2})\]\]/g)].map((match) => match[1]);
    if (linked ? !links.includes(date) : filterDates && links.length > 0 && !links.includes(date)) return;
    const matches = [...head.matchAll(timePattern)];
    if (!matches.length) return;
    const first = matches[0]; const start = parse(first);
    if (start === null) return;
    let end = start+30; let cut = first.index + first[0].length;
    if (matches[1] && /^\s*(?:[-–—~～至到])\s*$/.test(head.slice(cut,matches[1].index))) {
      const explicit = parse(matches[1],first[1]);
      if (explicit === null) return;
      end = explicit > start ? explicit : explicit+1440;
      cut = matches[1].index + matches[1][0].length;
    }
    const prefix = text.slice(0,first.index).replace(/^\s*[-*+]\s*(?:\[[ xXiI]\]\s*)?/, '').trim();
    const bare = prefix === '' ? text.slice(cut) : text;
    rows.push({key, done, text:bare.replace(/\[\[[^\]]*\]\]/g,' ').replace(/^\s*[-*+]\s*(?:\[[ xX]\]\s*)?/, '').replace(/^\s*[-–—~～至到]\s*/, '').replace(/\s{2,}/g,' ').trim(), start, end});
  };
  const seen = new Set();
  for (const note of [daily, ...dailies]) {
    if (!note || note.deletedAt || note.kind !== 'daily' || !note.body || seen.has(note.id)) continue;
    seen.add(note.id);
    const own = note.date === date;
    note.body.split(/\r\n|\n|\r/).forEach((line,index)=>add(line,'line:' + note.id + ':' + index,{linked:!own}));
  }
  tasks.filter((task)=>!task.deletedAt && task.status==='open' && task.dates.includes(date))
    .forEach((task)=>add(task.title + (task.body ? ' · '+task.body : ''), 'task:' + task.id, {filterDates:false}));
  return rows.sort((a,b)=>a.start-b.start);
}

function dayView(snap, date) {
  const daily = snap.notes.find((n) => n.kind === 'daily' && n.date === date) ?? null;
  const pTitle = new Map(snap.projects.map((p) => [p.id, p.title]));
  const bTitle = new Map(snap.branches.map((b) => [b.id, b.title]));
  const entries = snap.entries.filter((e) => e.date === date || (e.endDate ?? null) === date).map((e) => ({
    id: e.id, projectId: e.projectId, project: pTitle.get(e.projectId) ?? null,
    branchId: e.branchId, branch: e.branchId ? (bTitle.get(e.branchId) ?? null) : null,
    title: e.title, date: e.date, endDate: e.endDate ?? null, time: e.time ?? null,
    kind: e.kind, status: e.status, assignee: e.assignee ?? null,
    edge: e.date === date ? ((e.endDate ?? null) && e.endDate !== date ? 'start' : '') : 'end',
  }));
  const tasks = snap.tasks.filter((t) => t.dates.includes(date)).map((t) => ({
    id: t.id, title: t.title, dates: t.dates, status: t.status, noteId: t.noteId, revision: t.revision,
  }));
  const agenda = workbenchSchedule(daily, snap.tasks, date, snap.notes).map((r) => ({
    key: r.key, text: r.text, done: r.done, start: clockOf(r.start), end: clockOf(r.end),
    startMinutes: r.start, endMinutes: r.end,
  }));
  const lines = daily ? daily.body.split(/\r\n|\n|\r/).map((text, index) => ({ index, text })) : [];
  return { date, daily, lines, agenda, entries, tasks };
}

const OBJECT_OUTPUT = {
  schema: { type: 'object' },
  render(_args, result) { return [{ type: 'text', text: JSON.stringify(result) }]; },
};

const S = (description) => ({ type: 'string', description });
const N = (description) => ({ type: 'number', description });
const B = (description) => ({ type: 'boolean', description });
const SA = (description) => ({ type: 'array', items: { type: 'string' }, description });

function pickDefined(args, keys) {
  const out = {};
  for (const key of keys) if (args[key] !== undefined) out[key] = args[key];
  return out;
}

// 一行把一个日期链接（[[yyyy-mm-dd]]）改到别的日期；逻辑来自 index.js 的 updateLineSchedule。
function setLineDate(body, lineIndex, date) {
  const parts = body.split(/(\r\n|\n|\r)/);
  const at = lineIndex * 2;
  if (typeof parts[at] !== 'string') fail('bad-line', '行号无效');
  const current = parts[at];
  const re = /(?<!~)\[\[(\d{4}-\d{2}-\d{2})\]\]/g; let replaced = false;
  let next = current.replace(re, (whole, old) => {
    if (old < shanghaiToday()) return '~~' + whole + '~~';
    if (!replaced) { replaced = true; return '[[' + date + ']]'; } return whole;
  });
  if (!replaced && !next.includes('[[' + date + ']]')) next += ' [[' + date + ']]';
  parts[at] = next;
  return parts.join('');
}

function setLineTime(body, lineIndex, time) {
  const parts = body.split(/(\r\n|\n|\r)/);
  const at = lineIndex * 2;
  if (typeof parts[at] !== 'string') fail('bad-line', '行号无效');
  let next = parts[at];
  const tm = /(?<!\d)(?:[01]\d|2[0-3]):[0-5]\d(?!\d)/;
  next = tm.test(next) ? next.replace(tm, time) : next.replace(/^(\s*(?:-\s*\[[ xXiI]\]\s*)?)/, '$1' + time + ' ');
  parts[at] = next;
  return parts.join('');
}


function buildDetailTools(getStore, addImageWorkflow, getExam, getQa, listImageWorkflows) {
  const tools = [];
  const add = (name, group, summary, description, parameters, execute) => {
    tools.push({ name, group, summary, definition: {
      name, description, parameters: { type: 'object', ...parameters }, output: OBJECT_OUTPUT, execute,
    } });
  };
  const rev = (what = 'record') => N('The ' + what + ' revision from your last read (optimistic concurrency check: stale revision fails with conflict).');

  if (addImageWorkflow) {
    const binding = (description) => ({
      type: 'object', description, properties: { nodeId: S('Graph node ID.'), input: S('Node input name.') },
      required: ['nodeId', 'input'], additionalProperties: false,
    });
    add('workbench_image_workflow_add', 'images',
      'Add a ComfyUI API text-to-image workflow to the Workbench image generator.',
      'Register a trusted ComfyUI workflow for My Workbench → 图像生成 only at the user’s explicit request. Return its ID and whether it was added or already identical. Does not run the workflow, install models or nodes, or overwrite an existing workflow.',
      { properties: {
        provider: { type: 'string', enum: ['local', 'macbook'], description: 'Target compute backend: local (DeskOne) or macbook.' },
        id: S('Unique slug on this backend: 1–48 lowercase letters, digits or hyphens, starting with a letter or digit. Result gets the custom- prefix.'),
        name: S('Display name in the workflow picker.'),
        note: S('Optional short description in the workflow picker.'),
        graph: { type: 'object', description: 'ComfyUI API-format graph keyed by node ID, not the canvas export. Include a SaveImage node. Must be a trusted, ready-to-run text-to-image graph; install its dependencies separately.', additionalProperties: true },
        bindings: { type: 'object', properties: {
          positive: binding('Text input for the positive prompt (required).'),
          seed: binding('Integer input for the randomized seed (required).'),
          negative: binding('Text input for the negative prompt, if supported.'),
          steps: binding('Integer input for the step count, if the graph has one.'),
        }, required: ['positive', 'seed'], additionalProperties: false },
        defaultNegative: S('Optional initial negative prompt; requires a negative binding. Otherwise keep the graph’s negative text.'),
      }, required: ['provider', 'id', 'name', 'graph', 'bindings'], additionalProperties: false },
      (args) => addImageWorkflow(args));
  }

  // --------------------------------------------------------------- 考试（默认遮罩，按需 load）
  if (getExam) {
    const examSvc = async () => await getExam();
    const examRev = (what = 'exam') => N('The ' + what + ' revision from your last read (optimistic concurrency check: stale revision fails with conflict).');
    const examKind = { type: 'string', enum: ['study', 'introspection'], description: 'Exam purpose: study self-test or introspection.' };
    add('workbench_exams', 'exam',
      'List My Workbench exams or read one exam with its questions and attempt summaries.',
      'List My Workbench exams (id optional) or read one exam with its active questions and attempt summaries. Attempt summaries have counts but not answer text. Use workbench_exam_create / workbench_question_create to write instead of editing files by hand.',
      { properties: {
        id: S('Exam id. When given, returns the exam with its questions and attempt summaries.'),
        query: S('List mode: case-insensitive text filter on exam title and description.'),
        kind: { type: 'string', enum: ['study', 'introspection', 'all'], description: 'List mode: filter by purpose (default all).' },
        limit: N('List mode: max exams to return (default 50, max 200).'),
      }, additionalProperties: false },
      async (args = {}) => {
        const svc = await examSvc();
        if (args.id) return svc.get(args.id);
        const all = (await svc.list()).exams;
        const q = String(args.query ?? '').trim().toLowerCase();
        const kind = args.kind ?? 'all';
        const rows = all.filter((exam) => (kind === 'all' || exam.kind === kind)
          && (!q || (exam.title + ' ' + exam.description).toLowerCase().includes(q)));
        const limit = limitOf(args.limit, 50, 200);
        return { exams: rows.slice(0, limit), total: rows.length, hasMore: rows.length > limit };
      });

    add('workbench_exam_create', 'exam',
      'Create an exam in My Workbench; optionally add its questions in the same call.',
      'Create a My Workbench exam. kind is study (default) or introspection. questions is an optional ordered array of {prompt, hint?, reference?} for its initial questions in that order. Creates the exam only; it never starts an attempt or changes other exams.',
      { properties: {
        title: S('Exam title.'), description: S('Optional short description of the exam.'), kind: examKind,
        questions: { type: 'array', description: 'Optional ordered initial questions.', items: {
          type: 'object', properties: { prompt: S('Question prompt (题干).'), hint: S('Optional hint.'), reference: S('Optional reference answer or self-check note.') },
          required: ['prompt'], additionalProperties: false } },
      }, required: ['title'], additionalProperties: false },
      async (args = {}) => {
        const svc = await examSvc();
        const exam = await svc.create(pickDefined(args, ['title', 'description', 'kind']));
        if (Array.isArray(args.questions)) {
          for (const item of args.questions) await svc.addQuestion(exam.id, item);
        }
        const detail = svc.get(exam.id);
        return { exam: detail.exam, questions: detail.questions };
      });

    add('workbench_exam_update', 'exam', 'Update an exam: title, description or purpose.',
      'Partially update a My Workbench exam. Only the provided fields change; pass the current revision. Does not touch its questions or existing attempts.',
      { properties: { id: S('Exam id.'), revision: examRev('exam'), title: S('New exam title.'), description: S('New exam description.'), kind: examKind },
        required: ['id', 'revision'], additionalProperties: false },
      async (args = {}) => {
        const svc = await examSvc();
        const patch = pickDefined(args, ['title', 'description', 'kind']);
        if (!Object.keys(patch).length) fail('bad-patch', '没有提供要修改的考试字段');
        return { exam: await svc.update(args.id, args.revision, patch) };
      });

    add('workbench_exam_delete', 'exam', 'Delete an exam from My Workbench.',
      'Delete a My Workbench exam (it is hidden; existing attempts are kept but no longer listed). Pass the current revision.',
      { properties: { id: S('Exam id.'), revision: examRev('exam') }, required: ['id', 'revision'], additionalProperties: false },
      async (args = {}) => {
        const svc = await examSvc();
        await svc.remove(args.id, args.revision);
        return { deleted: true, id: args.id };
      });

    add('workbench_question_create', 'exam', 'Add a question to a My Workbench exam.',
      'Add one question to an exam, appended at the end. prompt is the question text; hint and reference are optional. Existing attempts keep their frozen question snapshots.',
      { properties: { examId: S('Exam id.'), prompt: S('Question prompt (题干).'), hint: S('Optional hint.'), reference: S('Optional reference answer or self-check note.') },
        required: ['examId', 'prompt'], additionalProperties: false },
      async (args = {}) => {
        const svc = await examSvc();
        return { question: await svc.addQuestion(args.examId, pickDefined(args, ['prompt', 'hint', 'reference'])) };
      });

    add('workbench_question_update', 'exam', 'Update a question: prompt, hint or reference.',
      'Partially update a My Workbench exam question. Pass its current revision. Old attempts keep the question snapshot from when they started.',
      { properties: { id: S('Question id.'), revision: examRev('question'), prompt: S('New prompt.'), hint: S('New hint.'), reference: S('New reference answer or self-check note.') },
        required: ['id', 'revision'], additionalProperties: false },
      async (args = {}) => {
        const svc = await examSvc();
        const patch = pickDefined(args, ['prompt', 'hint', 'reference']);
        if (!Object.keys(patch).length) fail('bad-patch', '没有提供要修改的试题字段');
        return { question: await svc.updateQuestion(args.id, args.revision, patch) };
      });

    add('workbench_question_delete', 'exam', 'Delete a question from a My Workbench exam.',
      'Delete one question from an exam. Existing attempts keep the frozen snapshot they started with. Pass the question current revision.',
      { properties: { id: S('Question id.'), revision: examRev('question') }, required: ['id', 'revision'], additionalProperties: false },
      async (args = {}) => {
        const svc = await examSvc();
        await svc.removeQuestion(args.id, args.revision);
        return { deleted: true, id: args.id };
      });

    add('workbench_questions_reorder', 'exam', 'Set the order of all questions in an exam.',
      'Set the order of an exam’s active questions. ids must contain exactly every active question id of the exam, in the desired order.',
      { properties: { examId: S('Exam id.'), ids: SA('Every active question id, in the desired order.') }, required: ['examId', 'ids'], additionalProperties: false },
      async (args = {}) => ({ questions: await (await examSvc()).reorderQuestions(args.examId, args.ids) }));
  }

  // ------------------------------------------------------------------ 项目
  add('workbench_projects', 'projects',
    'List projects or read one project with its branches and timeline entries.',
    'List My Workbench projects, or read one project in detail. Without id: compact list filtered by status/query (default active projects). With id: the project plus its branch tree and timeline entries.',
    { properties: {
      id: S('Project id. When given, returns the project with its branches and timeline entries.'),
      status: { type: 'string', enum: ['active', 'archived', 'all'], description: 'List mode: filter by status (default active).' },
      query: S('List mode: case-insensitive text filter on project title and summary.'),
      limit: N('List mode: max projects to return (default 50, max 200).'),
    }, additionalProperties: false },
    async (args = {}) => {
      const store = await getStore();
      const snap = store.snapshot();
      if (args.id) {
        const project = snap.projects.find((p) => p.id === args.id);
        if (!project) fail('not-found', '项目不存在：' + args.id);
        const branches = snap.branches.filter((b) => b.projectId === project.id)
          .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || String(a.title).localeCompare(String(b.title)));
        const entries = snap.entries.filter((e) => e.projectId === project.id)
          .sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.time ?? '').localeCompare(String(b.time ?? '')));
        return { project, branches, entries };
      }
      const status = args.status ?? 'active';
      const q = String(args.query ?? '').trim().toLowerCase();
      const limit = limitOf(args.limit, 50, 200);
      const matched = snap.projects.filter((p) => status === 'all' || p.status === status)
        .filter((p) => !q || (p.title + ' ' + p.summary).toLowerCase().includes(q));
      return {
        projects: matched.slice(0, limit).map((p) => ({
          ...p,
          branchCount: snap.branches.filter((b) => b.projectId === p.id).length,
          entryCount: snap.entries.filter((e) => e.projectId === p.id).length,
        })),
        total: matched.length, hasMore: matched.length > limit,
      };
    });

  add('workbench_project_create', 'projects', 'Create a project in My Workbench.',
    'Create a new project in My Workbench. Dates are optional; colors are one of blue/green/amber/red/purple/teal/slate.',
    { properties: {
      title: S('Project title.'),
      summary: S('Short project description.'),
      color: { type: 'string', enum: COLORS, description: 'Project color.' },
      startDate: S('Project start date (YYYY-MM-DD; also today/tomorrow/yesterday).'),
      endDate: S('Project end date (YYYY-MM-DD; also today/tomorrow/yesterday).'),
    }, required: ['title'], additionalProperties: false },
    async (args = {}) => {
      const store = await getStore();
      const input = pickDefined(args, ['title', 'summary', 'color', 'startDate', 'endDate']);
      if (input.startDate !== undefined) input.startDate = datePatch(input.startDate);
      if (input.endDate !== undefined) input.endDate = datePatch(input.endDate);
      return { project: await store.createProject(input) };
    });

  add('workbench_project_update', 'projects', 'Update a project: title, summary, color, dates or status.',
    'Partially update a My Workbench project. Only the provided fields change; pass the current revision. Use status "archived" to archive a project or "active" to restore it.',
    { properties: {
      id: S('Project id.'), revision: rev('project'),
      title: S('New project title.'), summary: S('New project description.'),
      color: { type: 'string', enum: COLORS, description: 'New project color.' },
      status: { type: 'string', enum: ['active', 'archived'], description: 'New project status.' },
      startDate: S('New start date (YYYY-MM-DD); an empty string clears it.'),
      endDate: S('New end date (YYYY-MM-DD); an empty string clears it.'),
    }, required: ['id', 'revision'], additionalProperties: false },
    async (args = {}) => {
      const store = await getStore();
      const patch = pickDefined(args, ['title', 'summary', 'color', 'status', 'startDate', 'endDate']);
      if (patch.startDate !== undefined) patch.startDate = datePatch(patch.startDate);
      if (patch.endDate !== undefined) patch.endDate = datePatch(patch.endDate);
      if (!Object.keys(patch).length) fail('bad-patch', '没有提供要修改的项目字段');
      return { project: await store.updateProject(args.id, args.revision, patch) };
    });

  add('workbench_branch_create', 'projects', 'Create a branch under a project.',
    'Create a branch (optionally a sub-branch via parentId) inside a My Workbench project.',
    { properties: {
      projectId: S('Owning project id.'), title: S('Branch title.'),
      parentId: S('Parent branch id in the same project; omit for a top-level branch.'),
      summary: S('Short branch description.'),
      color: { type: 'string', enum: COLORS, description: 'Branch color.' },
      startDate: S('Branch start date (YYYY-MM-DD).'), endDate: S('Branch end date (YYYY-MM-DD).'),
    }, required: ['projectId', 'title'], additionalProperties: false },
    async (args = {}) => {
      const store = await getStore();
      const input = pickDefined(args, ['projectId', 'parentId', 'title', 'summary', 'color', 'startDate', 'endDate']);
      if (input.startDate !== undefined) input.startDate = datePatch(input.startDate);
      if (input.endDate !== undefined) input.endDate = datePatch(input.endDate);
      return { branch: await store.createBranch(input) };
    });

  add('workbench_branch_update', 'projects', 'Rename or edit a project branch.',
    'Partially update a project branch: title, summary, color or its own date range. Pass the current revision.',
    { properties: {
      id: S('Branch id.'), revision: rev('branch'),
      title: S('New branch title.'), summary: S('New branch description.'),
      color: { type: 'string', enum: COLORS, description: 'New branch color.' },
      startDate: S('New start date (YYYY-MM-DD); an empty string clears it.'),
      endDate: S('New end date (YYYY-MM-DD); an empty string clears it.'),
    }, required: ['id', 'revision'], additionalProperties: false },
    async (args = {}) => {
      const store = await getStore();
      const patch = pickDefined(args, ['title', 'summary', 'color', 'startDate', 'endDate']);
      if (patch.startDate !== undefined) patch.startDate = datePatch(patch.startDate);
      if (patch.endDate !== undefined) patch.endDate = datePatch(patch.endDate);
      if (!Object.keys(patch).length) fail('bad-patch', '没有提供要修改的分支字段');
      return { branch: await store.updateBranch(args.id, args.revision, patch) };
    });

  add('workbench_branch_delete', 'projects', 'Delete a branch and its sub-branches.',
    'Delete a branch and its whole sub-branch subtree. Timeline entries are kept: they move back to the project timeline. Pass the current revision.',
    { properties: { id: S('Branch id.'), revision: rev('branch') },
      required: ['id', 'revision'], additionalProperties: false },
    async (args = {}) => {
      const store = await getStore();
      return { deleted: (await store.deleteBranch(args.id, args.revision)).deleted };
    });

  add('workbench_entry_create', 'projects', 'Add a dated timeline entry to a project.',
    'Create a timeline entry on a My Workbench project. kind: plan (default), milestone, or note. date is the start date; endDate makes a range. deps are ids of other entries in the same project that must come first.',
    { properties: {
      projectId: S('Owning project id.'), title: S('Entry title.'), date: S('Start date (YYYY-MM-DD; also today/tomorrow/yesterday).'),
      branchId: S('Optional branch id inside the same project.'),
      note: S('Optional longer note (plain text).'),
      endDate: S('Optional end date (YYYY-MM-DD); omit for a single-day entry.'),
      time: S('Optional time HH:MM (24-hour).'),
      kind: { type: 'string', enum: ['plan', 'milestone', 'note'], description: 'Entry kind (default plan).' },
      assignee: S('Optional assignee name (the first @ is stripped).'),
      deps: SA('Entry ids this entry depends on (same project, no cycles).'),
    }, required: ['projectId', 'title', 'date'], additionalProperties: false },
    async (args = {}) => {
      const store = await getStore();
      const input = pickDefined(args, ['projectId', 'branchId', 'title', 'note', 'date', 'endDate', 'time', 'kind', 'assignee', 'deps']);
      input.date = requireDate(input.date); if (input.endDate !== undefined) input.endDate = datePatch(input.endDate);
      if (input.time !== undefined) input.time = normalizeTime(input.time);
      return { entry: await store.createEntry(input) };
    });

  add('workbench_entry_update', 'projects', 'Update a timeline entry: title, date/time, status, assignee, deps and more.',
    'Partially update a project timeline entry. Common uses: status "done" to complete it, assignee to set the owner, endDate to make a range, branchId "" to remove it from its branch. Pass the current revision.',
    { properties: {
      id: S('Entry id.'), revision: rev('entry'),
      title: S('New entry title.'), note: S('New note.'), date: S('New start date (YYYY-MM-DD).'),
      endDate: S('New end date (YYYY-MM-DD); an empty string clears it.'),
      time: S('New time HH:MM; an empty string clears it.'),
      branchId: S('New branch id in the same project; an empty string removes the branch.'),
      kind: { type: 'string', enum: ['plan', 'milestone', 'note'], description: 'New entry kind.' },
      status: { type: 'string', enum: ['open', 'done'], description: 'New status.' },
      deps: SA('New dependency entry ids (same project).'),
      assignee: S('New assignee; an empty string clears it.'),
    }, required: ['id', 'revision'], additionalProperties: false },
    async (args = {}) => {
      const store = await getStore();
      const patch = pickDefined(args, ['title', 'note', 'date', 'endDate', 'time', 'branchId', 'kind', 'status', 'deps', 'assignee']);
      if (patch.date !== undefined) patch.date = requireDate(patch.date);
      if (patch.endDate !== undefined) patch.endDate = datePatch(patch.endDate);
      if (patch.time !== undefined) patch.time = normalizeTime(patch.time);
      if (!Object.keys(patch).length) fail('bad-patch', '没有提供要修改的事项字段');
      return { entry: await store.updateEntry(args.id, args.revision, patch) };
    });

  add('workbench_entry_delete', 'projects', 'Delete a project timeline entry.',
    'Delete a timeline entry (it goes to the workbench recycle bin; dependencies on it are removed). Pass the current revision.',
    { properties: { id: S('Entry id.'), revision: rev('entry') }, required: ['id', 'revision'], additionalProperties: false },
    async (args = {}) => {
      const store = await getStore();
      const row = await store.deleteEntry(args.id, args.revision);
      return { deleted: true, id: row.id, revision: row.revision };
    });

  // ------------------------------------------------------------------ 任务
  add('workbench_tasks', 'daily',
    'List My Workbench tasks by date, status, owning note or text.',
    'List tasks from My Workbench. Filters combine with AND. Default status is open; date matches any of a task\'s dates (dates are the days a task is scheduled for). Returns the owning note title too.',
    { properties: {
      date: S('Only tasks scheduled on this date (YYYY-MM-DD; also today/tomorrow/yesterday).'),
      status: { type: 'string', enum: ['open', 'done', 'all'], description: 'Task status filter (default open).' },
      noteId: S('Only tasks owned by this note id.'),
      query: S('Case-insensitive text filter on title and body.'),
      limit: N('Max tasks to return (default 50, max 200).'),
    }, additionalProperties: false },
    async (args = {}) => {
      const store = await getStore();
      const snap = store.snapshot();
      const byId = new Map(snap.notes.map((n) => [n.id, n]));
      const status = args.status ?? 'open';
      const day = args.date !== undefined ? requireDate(args.date) : undefined;
      const q = String(args.query ?? '').trim().toLowerCase();
      const limit = limitOf(args.limit, 50, 200);
      const matched = snap.tasks.filter((t) => {
        if (status !== 'all' && t.status !== status) return false;
        if (args.noteId && t.noteId !== args.noteId) return false;
        if (day && !t.dates.includes(day)) return false;
        if (q && !(t.title + ' ' + t.body).toLowerCase().includes(q)) return false;
        return true;
      }).sort((a, b) => (a.status === b.status ? 0 : a.status === 'open' ? -1 : 1)
        || String(a.dates[0] ?? '').localeCompare(String(b.dates[0] ?? ''))
        || String(b.updatedAt).localeCompare(String(a.updatedAt)));
      return { tasks: matched.slice(0, limit).map((t) => {
        const note = byId.get(t.noteId);
        return { ...t, noteTitle: note?.title ?? null, noteKind: note?.kind ?? null, noteDate: note?.date ?? null };
      }), total: matched.length, hasMore: matched.length > limit };
    });

  add('workbench_task_create', 'daily', 'Create a task; by default it lands in today\'s Daily and is scheduled today.',
    'Create a My Workbench task. If noteId is omitted, the task is attached to the Daily note for date (default today), creating that Daily if needed. dates is the list of days the task is scheduled for; omit dates to schedule just date/today.',
    { properties: {
      title: S('Task title.'), body: S('Optional task details.'),
      dates: SA('Dates the task is scheduled for (YYYY-MM-DD; also today/tomorrow/yesterday).'),
      date: S('Single-date shortcut used when dates is omitted (default today).'),
      noteId: S('Owning note id. Omit to attach to the Daily of date (default today).'),
    }, required: ['title'], additionalProperties: false },
    async (args = {}) => {
      const store = await getStore();
      let dates;
      if (args.dates !== undefined) dates = args.dates.map((d) => requireDate(d));
      else dates = [requireDate(args.date ?? 'today')];
      let noteId = args.noteId;
      if (!noteId) {
        const date = dates[0] ?? requireDate(args.date ?? 'today');
        const snap = store.snapshot();
        let daily = snap.notes.find((n) => n.kind === 'daily' && n.date === date);
        if (!daily) daily = await store.createNote({ kind: 'daily', date });
        noteId = daily.id;
      }
      const task = await store.createTask({ noteId, title: args.title, body: args.body ?? '', dates });
      return { task };
    });

  add('workbench_task_update', 'daily', 'Update a task\'s title, dates, status (open/done) or owning note.',
    'Partially update a My Workbench task. Set status "done" to complete it, "open" to reopen it; dates replaces the schedule dates; noteId moves it to another note. Pass the current revision.',
    { properties: {
      id: S('Task id.'), revision: rev('task'),
      title: S('New task title.'), body: S('New task details.'),
      dates: SA('New schedule dates (replaces the old list).'),
      status: { type: 'string', enum: ['open', 'done'], description: 'New task status.' },
      noteId: S('Id of the note that should own this task.'),
    }, required: ['id', 'revision'], additionalProperties: false },
    async (args = {}) => {
      const store = await getStore();
      const patch = pickDefined(args, ['title', 'body', 'dates', 'status', 'noteId']);
      if (patch.dates !== undefined) patch.dates = patch.dates.map((d) => requireDate(d));
      if (!Object.keys(patch).length) fail('bad-patch', '没有提供要修改的任务字段');
      return { task: await store.updateTask(args.id, args.revision, patch) };
    });

  add('workbench_task_delete', 'daily', 'Delete a task (it goes to the recycle bin).',
    'Delete a My Workbench task (goes to the workbench recycle bin). Pass the current revision.',
    { properties: { id: S('Task id.'), revision: rev('task') }, required: ['id', 'revision'], additionalProperties: false },
    async (args = {}) => {
      const store = await getStore();
      const row = await store.deleteTask(args.id, args.revision);
      return { deleted: true, id: row.id, revision: row.revision };
    });

  // ------------------------------------------------------------------ Daily / 日程
  add('workbench_daily_get', 'daily',
    'Read a date\'s Daily note and its lines (with indices for line edits) plus the timed agenda.',
    'Read the My Workbench Daily note for a date: its full body, its lines with 0-based lineIndex values (use these for workbench_daily_update_line / workbench_daily_delete_line), the timed 时间安排 agenda parsed from Daily lines and open tasks, dated project entries, and tasks scheduled for that date.',
    { properties: { date: S('Date to read (YYYY-MM-DD; also today/tomorrow/yesterday; default today).') }, additionalProperties: false },
    async (args = {}) => {
      const store = await getStore();
      const date = requireDate(args.date ?? 'today');
      const view = dayView(store.snapshot(), date);
      return { date: view.date, daily: view.daily, lines: view.lines, agenda: view.agenda, entries: view.entries, tasks: view.tasks };
    });

  add('workbench_daily_add_line', 'daily',
    'Append a line to a date\'s Daily (todo, reminder, or plain text); optionally prefixed with a time.',
    'Append one line to the My Workbench Daily note for a date, creating that Daily note if it does not exist yet. marker: todo = "- [ ]" (default), info = "- [i]" reminder, plain = no bullet. If time (HH:MM) is given it is put at the front of the text, so the line appears in the timed 时间安排 agenda.',
    { properties: {
      date: S('Daily date (YYYY-MM-DD; also today/tomorrow/yesterday; default today).'),
      text: S('Line text (single line only).'),
      marker: { type: 'string', enum: ['todo', 'info', 'plain'], description: 'Line kind: todo (default), info reminder, or plain text.' },
      time: S('Optional HH:MM, prepended so the line shows in the agenda.'),
    }, required: ['text'], additionalProperties: false },
    async (args = {}) => {
      const store = await getStore();
      const date = requireDate(args.date ?? 'today');
      const raw = String(args.text ?? '');
      if (!raw.trim()) fail('bad-text', 'text 不能为空');
      if (/[\r\n\u2028\u2029]/.test(raw)) fail('bad-text', '一行只能写一行字');
      const marker = args.marker === 'info' ? '- [i] ' : args.marker === 'plain' ? '' : '- [ ] ';
      const time = normalizeTime(args.time);
      let note = store.snapshot().notes.find((n) => n.kind === 'daily' && n.date === date);
      if (!note) note = await store.createNote({ kind: 'daily', date });
      const line = marker + (time ? time + ' ' : '') + raw.trim();
      const eol = String(note.body).includes('\r\n') ? '\r\n' : '\n';
      const gap = !String(note.body).trim() ? '' : String(note.body).endsWith('\n') ? '' : eol;
      const body = note.body + gap + line;
      const updated = await store.updateNote(note.id, note.revision, { body });
      const lines = body.split(/\r\n|\n|\r/);
      return { date, noteId: updated.id, revision: updated.revision, lineIndex: lines.length - 1, line };
    });

  add('workbench_daily_update_line', 'daily',
    'Edit a Daily line: text, done state, date link, or time.',
    'Partially change one line of a Daily note; all other lines stay byte-identical. text replaces the line content (marker and indent are kept), done checks/unchecks a "- [ ]" todo line, time sets or inserts an HH:MM, date sets the line\'s [[YYYY-MM-DD]] link (moving it to that day\'s agenda). Get lineIndex and revision from workbench_daily_get. At least one of text/done/date/time is required.',
    { properties: {
      id: S('Daily note id (from workbench_daily_get).'), revision: rev('Daily note'),
      lineIndex: N('0-based line index from workbench_daily_get lines[].index.'),
      text: S('New line content (single line; marker and indent are kept).'),
      done: B('true marks the todo line done (- [x]); false reopens it.'),
      time: S('New HH:MM time (replaces an existing one, or is inserted at the front).'),
      date: S('New date for the line\'s [[YYYY-MM-DD]] link (YYYY-MM-DD; also today/tomorrow/yesterday).'),
    }, required: ['id', 'revision', 'lineIndex'], additionalProperties: false },
    async (args = {}) => {
      const store = await getStore();
      const note = store.snapshot().notes.find((n) => n.id === args.id);
      if (!note) fail('not-found', '笔记不存在：' + args.id);
      if (note.kind !== 'daily') fail('bad-kind', '该笔记不是 Daily 笔记');
      if (!Number.isInteger(args.lineIndex) || args.lineIndex < 0) fail('bad-line', 'lineIndex 无效');
      if (args.lineIndex >= note.body.split(/\r\n|\n|\r/).length) fail('bad-line', 'lineIndex 超出范围');
      if (args.text === undefined && args.done === undefined && args.date === undefined && args.time === undefined) fail('bad-patch', '没有提供要修改的行字段');
      let body = note.body;
      if (args.text !== undefined) body = rewriteDailyLineText(body, args.lineIndex, args.text);
      if (args.date !== undefined) body = setLineDate(body, args.lineIndex, requireDate(args.date));
      if (args.time !== undefined) body = setLineTime(body, args.lineIndex, normalizeTime(args.time));
      if (args.done !== undefined) body = toggleDailyTodo(body, args.lineIndex, args.done === true);
      if (body === note.body) return { noteId: note.id, date: note.date, revision: note.revision, lineIndex: args.lineIndex, line: note.body.split(/\r\n|\n|\r/)[args.lineIndex], changed: false };
      const updated = await store.updateNote(args.id, args.revision, { body });
      return { noteId: updated.id, date: updated.date, revision: updated.revision, lineIndex: args.lineIndex,
        line: updated.body.split(/\r\n|\n|\r/)[args.lineIndex], changed: true };
    });

  add('workbench_daily_delete_line', 'daily',
    'Delete a Daily line (with its indented children).',
    'Delete one line from a Daily note, including any indented child lines underneath it. Get lineIndex and revision from workbench_daily_get. Pass the current revision.',
    { properties: {
      id: S('Daily note id.'), revision: rev('Daily note'),
      lineIndex: N('0-based line index from workbench_daily_get.'),
    }, required: ['id', 'revision', 'lineIndex'], additionalProperties: false },
    async (args = {}) => {
      const store = await getStore();
      const note = store.snapshot().notes.find((n) => n.id === args.id);
      if (!note) fail('not-found', '笔记不存在：' + args.id);
      if (note.kind !== 'daily') fail('bad-kind', '该笔记不是 Daily 笔记');
      const body = deleteDailyLine(note.body, args.lineIndex);
      const updated = await store.updateNote(args.id, args.revision, { body });
      return { noteId: updated.id, date: updated.date, revision: updated.revision, removedLineIndex: args.lineIndex };
    });

  add('workbench_agenda', 'daily',
    'Show the 时间安排 agenda for a date or up to 14 days.',
    'Read the My Workbench 时间安排 projection: timed lines parsed from Daily notes (including [[date]] links) and timed open tasks, plus dated project entries and tasks for each day. Read-only. date reads one day; from/to reads an inclusive range of at most 14 days.',
    { properties: {
      date: S('Single date (YYYY-MM-DD; also today/tomorrow/yesterday; default today).'),
      from: S('Range start date (YYYY-MM-DD; also today/tomorrow/yesterday).'),
      to: S('Range end date (inclusive, YYYY-MM-DD; defaults to from).'),
    }, additionalProperties: false },
    async (args = {}) => {
      const store = await getStore();
      const snap = store.snapshot();
      const from = requireDate(args.date ?? args.from ?? 'today');
      const to = requireDate(args.date ?? args.to ?? args.from ?? 'today');
      if (from > to) fail('bad-range', 'from 不能晚于 to');
      const dates = [];
      let cur = from;
      while (cur <= to) {
        if (dates.length >= MAX_AGENDA_DAYS) fail('bad-range', '一次最多看 ' + MAX_AGENDA_DAYS + ' 天');
        dates.push(cur);
        cur = addDays(cur, 1);
      }
      return { from, to, days: dates.map((date) => {
        const view = dayView(snap, date);
        return { date, agenda: view.agenda, entries: view.entries, tasks: view.tasks };
      }) };
    });

  // ------------------------------------------------------------------ 笔记
  add('workbench_notes', 'notes',
    'List / search My Workbench notes: my work, projects, plans, todos, reflections (not 东宫 Wiki). Filters: kind, category, tag, text.',
    'List My Workbench notes without their full bodies (an excerpt only). These are personal notes about the user: my work, projects, plans, todos, timelines and reflections. For reusable, impersonal knowledge use 东宫 Wiki (workbench_wiki_search / workbench_wiki_get). Filter by kind (note/daily/all), category, tag, or text. Sorted by last updated. Use workbench_note_get for the full body. Link a note to the user as [标题](workbench-note:note/<id>) — clicking opens it in the right sidebar.',
    { properties: {
      query: S('Case-insensitive text filter on title, body, tags and category.'),
      kind: { type: 'string', enum: ['note', 'daily', 'all'], description: 'Note kind filter (default all).' },
      category: S('Exact category filter.'), tag: S('Exact tag filter.'),
      limit: N('Max notes to return (default 30, max 200).'),
    }, additionalProperties: false },
    async (args = {}) => {
      const store = await getStore();
      const snap = store.snapshot();
      const q = String(args.query ?? '').trim().toLowerCase();
      const kind = args.kind ?? 'all';
      const limit = limitOf(args.limit, 30, 200);
      const matched = snap.notes.filter((n) => (kind === 'all' || n.kind === kind)
        && (!args.category || n.category === args.category)
        && (!args.tag || (n.tags ?? []).includes(args.tag))
        && (!q || (n.title + ' ' + n.body + ' ' + (n.tags ?? []).join(' ') + ' ' + n.category).toLowerCase().includes(q)))
        .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
      return { notes: matched.slice(0, limit).map((n) => ({ id: n.id, title: n.title, kind: n.kind, date: n.date,
        category: n.category, tags: n.tags, revision: n.revision, updatedAt: n.updatedAt, excerpt: snippet(n.body) })),
      total: matched.length, hasMore: matched.length > limit };
    });

  add('workbench_note_get', 'notes', 'Read one My Workbench note (full body).',
    'Read one My Workbench note by id, including its full Markdown body, metadata and the tasks owned by the note. Link a note to the user as [标题](workbench-note:note/<id>) — clicking opens it in the right sidebar.',
    { properties: { id: S('Note id (from workbench_notes or workbench_search).') }, required: ['id'], additionalProperties: false },
    async (args = {}) => {
      const store = await getStore();
      const snap = store.snapshot();
      const note = snap.notes.find((n) => n.id === args.id);
      if (!note) fail('not-found', '笔记不存在：' + args.id);
      return { note, tasks: snap.tasks.filter((t) => t.noteId === note.id) };
    });

  add('workbench_note_update', 'notes', 'Update a note\'s title, body, category, tags or links.',
    'Partially update a My Workbench note (personal notes: my work, projects, plans, todos, reflections). Only the provided fields change. Pass the current revision from workbench_note_get / workbench_notes. For a Daily note the title cannot change. Reusable, impersonal knowledge belongs in 东宫 Wiki (workbench_wiki_write), not in these notes. Link a note to the user as [标题](workbench-note:note/<id>) — clicking opens it in the right sidebar.',
    { properties: {
      id: S('Note id.'), revision: rev('note'),
      title: S('New note title (not allowed for Daily notes).'),
      body: S('New full Markdown body.'), category: S('New category.'),
      tags: SA('New tag list (replaces the old one).'), links: SA('New link list (replaces the old one).'),
    }, required: ['id', 'revision'], additionalProperties: false },
    async (args = {}) => {
      const store = await getStore();
      const patch = pickDefined(args, ['title', 'body', 'category', 'tags', 'links']);
      if (!Object.keys(patch).length) fail('bad-patch', '没有提供要修改的笔记字段');
      return { note: await store.updateNote(args.id, args.revision, patch) };
    });

  add('workbench_note_delete', 'notes', 'Move a note to the workbench recycle bin.',
    'Delete a My Workbench note (soft delete to the workbench recycle bin). Pass the current revision.',
    { properties: { id: S('Note id.'), revision: rev('note') }, required: ['id', 'revision'], additionalProperties: false },
    async (args = {}) => {
      const store = await getStore();
      const row = await store.deleteNote(args.id, args.revision);
      return { deleted: true, id: row.id, revision: row.revision };
    });

  add('workbench_search', 'search', 'Search notes, tasks, projects and project entries by text.',
    'Search across My Workbench: notes (title, body, tags, category), tasks (title, body), projects (title, summary) and project timeline entries (title, note). Case-insensitive substring match; each group is capped by limit. Link a note to the user as [标题](workbench-note:note/<id>) — clicking opens it in the right sidebar.',
    { properties: { query: S('Text to search for (case-insensitive).'), limit: N('Max hits per group (default 10, max 50).') },
      required: ['query'], additionalProperties: false },
    async (args = {}) => {
      const store = await getStore();
      const snap = store.snapshot();
      const q = String(args.query ?? '').trim().toLowerCase();
      if (!q) fail('bad-query', 'query 不能为空');
      const limit = limitOf(args.limit, 10, 50);
      const has = (value) => String(value ?? '').toLowerCase().includes(q);
      const notes = snap.notes.filter((n) => has(n.title + ' ' + n.body + ' ' + (n.tags ?? []).join(' ') + ' ' + n.category));
      const tasks = snap.tasks.filter((t) => has(t.title + ' ' + t.body));
      const projects = snap.projects.filter((p) => has(p.title + ' ' + p.summary));
      const entries = snap.entries.filter((e) => has(e.title + ' ' + (e.note ?? '')));
      return {
        notes: notes.slice(0, limit).map((n) => ({ id: n.id, title: n.title, kind: n.kind, date: n.date, category: n.category, revision: n.revision, excerpt: snippet(n.body) })),
        tasks: tasks.slice(0, limit).map((t) => ({ id: t.id, title: t.title, dates: t.dates, status: t.status, noteId: t.noteId, revision: t.revision })),
        projects: projects.slice(0, limit).map((p) => ({ id: p.id, title: p.title, status: p.status, revision: p.revision, excerpt: snippet(p.summary) })),
        entries: entries.slice(0, limit).map((e) => ({ id: e.id, projectId: e.projectId, title: e.title, date: e.date, time: e.time, kind: e.kind, status: e.status, revision: e.revision })),
        totals: { notes: notes.length, tasks: tasks.length, projects: projects.length, entries: entries.length },
      };
    });

  // 这两组原来常驻（知识库问答与干系人大纲），现改为默认隐藏、按需 load。
  add('workbench_stakeholders_update', 'stakeholders',
    'Replace the stakeholder org outline (Markdown) in My Workbench.',
    'Replace the stakeholder org outline (Markdown) in My Workbench. Use only when the user explicitly asks to change the org structure; the outline drives @ mention suggestions.',
    { properties: { text: S('Full Markdown outline replacing the current one.') }, required: ['text'], additionalProperties: false },
    async (args = {}) => {
      const store = await getStore();
      const text = args?.text;
      if (typeof text !== 'string' || text.length > 100000) fail('bad-body', '大纲文本无效');
      const note = store.snapshot().notes.find((item) => item.category === 'stakeholders');
      if (note) { const updated = await store.updateNote(note.id, note.revision, { body: text }); return { ok: true, updated: true, revision: updated.revision }; }
      const created = await store.createNote({ kind: 'note', title: '干系人', category: 'stakeholders', body: text });
      return { ok: true, updated: false, id: created.id };
    });

  if (getQa) {
    add('workbench_knowledge_banks', 'qa',
      'List the local knowledge bases (问答/青藜) in My Workbench with document/chunk counts.',
      'List the local knowledge bases (问答/青藜) in My Workbench with document/chunk counts.',
      { properties: {}, additionalProperties: false },
      async () => ({ banks: await (await getQa()).listBanks() }));

    add('workbench_knowledge_ask', 'qa',
      'Answer a question from one local knowledge base (My Workbench 问答/青藜): retrieves passages locally, then answers with DeskOne Strata and returns the cited sources.',
      'Answer a question from one local knowledge base (My Workbench 问答/青藜): retrieves passages locally, then answers with DeskOne Strata and returns the cited sources.',
      { properties: {
        bank: S('Knowledge base name or id (from workbench_knowledge_banks).'),
        question: S('The question to answer from the knowledge base.'),
        topK: N('How many passages to retrieve (default 8).'),
      }, required: ['bank', 'question'], additionalProperties: false },
      async (args = {}) => {
        const qa = await getQa();
        const wanted = String(args?.bank || '').trim();
        const banks = await qa.listBanks();
        const bank = banks.find((item) => item.id === wanted || item.name === wanted);
        if (!bank) fail('not-found', '知识库不存在：' + (wanted || '（空）'));
        const result = await qa.ask(bank.id, String(args?.question || ''), { topK: args?.topK });
        return { ok: true, answer: result.answer, model: result.model, sources: result.sources };
      });
  }

  if (listImageWorkflows) {
    add('workbench_image_workflow_list', 'images',
      'List custom ComfyUI text-to-image workflows registered in My Workbench.',
      'List the custom ComfyUI text-to-image workflows registered for a compute backend (local or macbook), including ids, names, notes, steps and prompt bindings. Built-in workflows are not included; this does not run a workflow.',
      { properties: { provider: { type: 'string', enum: ['local', 'macbook'], description: 'Compute backend; omit to list both.' } }, additionalProperties: false },
      async (args = {}) => {
        const providers = args.provider ? [args.provider] : ['local', 'macbook'];
        const workflows = [];
        for (const provider of providers) {
          for (const item of await listImageWorkflows(provider)) {
            const { id, name, note, defaultNegative, steps, edit } = item;
            workflows.push({ provider, id, name, note, defaultNegative, steps, bindings: edit });
          }
        }
        return { workflows };
      });
  }

  add('workbench_trash', 'trash',
    'List the My Workbench recycle bin or restore a deleted item.',
    'List deleted notes, tasks, project branches and timeline entries, or restore one by id. Pass the revision from the trash list to avoid restoring an item that changed since you read it. Restoring a branch returns it to the project tree (its parent becomes the root if the parent branch is still deleted).',
    { properties: {
      action: { type: 'string', enum: ['list', 'restore'] },
      type: { type: 'string', enum: ['note', 'task', 'branch', 'entry'], description: 'Item type (optional for list; used to disambiguate restore if needed).' },
      id: S('Recycle-bin item id (restore).'),
      revision: N('Current revision from the trash list (restore; defaults to the listed revision).'),
      limit: N('List: max items to return (default 50, max 200).'),
    }, required: ['action'], additionalProperties: false },
    async (args = {}) => {
      const store = await getStore();
      const trash = store.trash();
      const buckets = { note: trash.notes, task: trash.tasks, branch: trash.branches, entry: trash.entries };
      const types = ['note', 'task', 'branch', 'entry'];
      if (args.type !== undefined && !types.includes(args.type)) fail('bad-type', '回收站类型无效');
      if (args.action === 'list') {
        const limit = limitOf(args.limit, 50, 200);
        const items = [];
        for (const type of args.type ? [args.type] : types) {
          for (const row of buckets[type]) items.push({ type, id: row.id, title: row.title, revision: row.revision, deletedAt: row.deletedAt,
            ...(type === 'note' ? { kind: row.kind, date: row.date, category: row.category } : {}),
            ...(type === 'task' ? { noteId: row.noteId, status: row.status } : {}),
            ...(type === 'branch' ? { projectId: row.projectId, parentId: row.parentId ?? null } : {}),
            ...(type === 'entry' ? { projectId: row.projectId, date: row.date, time: row.time } : {}),
          });
        }
        const counts = Object.fromEntries(types.map((type) => [type, buckets[type].length]));
        return { action: 'list', counts, items: items.slice(0, limit), total: items.length, hasMore: items.length > limit };
      }
      if (args.action === 'restore') {
        if (typeof args.id !== 'string' || !args.id) fail('bad-id', '缺少要恢复的条目 id');
        const type = args.type ?? types.find((name) => buckets[name].some((row) => row.id === args.id));
        const row = type ? buckets[type].find((item) => item.id === args.id) : null;
        if (!type || !row) fail('not-found', '回收站中没有这个条目');
        const revision = args.revision ?? row.revision;
        const restored = type === 'note' ? await store.restoreNote(args.id, revision)
          : type === 'task' ? await store.restoreTask(args.id, revision)
          : type === 'branch' ? await store.restoreBranch(args.id, revision)
          : await store.restoreEntry(args.id, revision);
        return { action: 'restore', type, item: restored };
      }
      fail('bad-action', '未知 action：' + String(args.action));
    });

  return tools;
}


// 渐进式披露：所有 detail 工具先被本 agent 作用域的 restrict({ deny }) 遮住。
// 只有 workbench_tools（发现/加载）常驻；load 之后重建遮罩，让这些工具在下一个
// model step 的 ctx.tools.getAll(agent) 里出现（DSH 会自动记 tool-addition）。
function trackActivity(definition, getStore, activity) {
  if (!activity) return definition;
  return { ...definition, async execute(args = {}, exec) {
    if (!exec?.agent?.id) return definition.execute(args, exec);
    const name = definition.name;
    let deleted;
    if (name === 'workbench_note_delete') {
      try { deleted = (await getStore()).getNote(args.id); } catch { /* the underlying tool reports missing notes */ }
    }
    const result = await definition.execute(args, exec);
    const noteEvent = (action, note, preview) => recordConversationNote(activity, exec, action, note, { preview });
    const searchEvent = (source, title, results = []) => activity.record({ sessionId: exec.agent.id,
      action: 'searched', source, title, hits: results.filter(note => note.kind === source) });
    switch (name) {
      case 'workbench_daily_get':
        if (result.daily) await noteEvent('read', result.daily, result.daily.body);
        else await searchEvent('daily', result.date);
        break;
      case 'workbench_note_get': await noteEvent('read', result.note, result.note?.body); break;
      case 'workbench_daily_add_line': await noteEvent('appended', { id: result.noteId, kind: 'daily', date: result.date }, result.line); break;
      case 'workbench_daily_update_line':
        if (result.changed !== false) await noteEvent('updated', { id: result.noteId, kind: 'daily', date: result.date }, result.line);
        break;
      case 'workbench_daily_delete_line': await noteEvent('updated', { id: result.noteId, kind: 'daily', date: result.date }); break;
      case 'workbench_note_update': await noteEvent('updated', result.note, args.body === undefined ? undefined : result.note?.body); break;
      case 'workbench_note_delete': await noteEvent('deleted', deleted); break;
      case 'workbench_agenda': await searchEvent('daily', result.from === result.to ? result.from : result.from + ' 至 ' + result.to); break;
      case 'workbench_notes':
      case 'workbench_search': {
        const sources = name === 'workbench_notes' && ['daily', 'note'].includes(args.kind) ? [args.kind] : ['daily', 'note'];
        const title = [String(args.query ?? '').trim(), args.tag && '标签：' + args.tag, args.category && '分类：' + args.category].filter(Boolean).join(' · ') || '列出条目';
        const store = await getStore();
        const hits = (result.notes ?? []).filter(note => sources.includes(note.kind)).slice(0, 40).map(hit => {
          try {
            const note = store.getNote(hit.id);
            if (note.revision === hit.revision && note.kind === hit.kind) {
              const body = note.body.trimEnd();
              return { ...hit, excerpt: body.length > 400 ? body.slice(0, 399).trimEnd() + '…' : body, markdown: true };
            }
          } catch { /* the search result itself is still valid */ }
          return hit;
        });
        await Promise.all(sources.map(source => searchEvent(source, title, hits)));
        break;
      }
    }
    return result;
  } };
}

export function createSessionTools({ getStore, addImageWorkflow, activity, getExam, getQa, listImageWorkflows, wikiTools = [] }) {
  const detail = buildDetailTools(getStore, addImageWorkflow, getExam, getQa, listImageWorkflows);
  for (const entry of detail) entry.definition = trackActivity(entry.definition, getStore, activity);
  const entries = [...detail, ...wikiTools.map((t) => ({ name: t.name, group: 'wiki', summary: t.summary }))];
  const byName = new Map(entries.map((t) => [t.name, t]));
  const names = entries.map((t) => t.name);
  const states = new Map();

  function setMask(agent, state) {
    if (state.dispose) { try { state.dispose(); } catch { /* ignore */ } state.dispose = null; }
    const deny = names.filter((name) => !state.active.has(name));
    if (!deny.length) return;
    if (!agent?.ctx?.tools?.restrict) return;
    state.dispose = agent.ctx.tools.restrict({ deny });
  }

  function attach(agent) {
    if (!agent || states.has(agent)) return;
    if (!agent?.ctx?.tools?.restrict) return;
    const state = { active: new Set(), dispose: null };
    states.set(agent, state);
    setMask(agent, state);
  }

  function detach(agent) {
    const state = states.get(agent);
    if (!state) return;
    states.delete(agent);
    try { state.dispose?.(); } catch { /* ignore */ }
    state.dispose = null;
  }

  function install(ctx) {
    if (!ctx?.agents?.list) return false;
    ctx.on?.('agent/created', ({ agent }) => attach(agent), { global: true });
    ctx.on?.('agent/disposed', ({ agent }) => detach(agent), { global: true });
    for (const agent of ctx.agents.list()) attach(agent);
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => () => { for (const agent of [...states.keys()]) detach(agent); }, 'my-workbench: session tool masks');
    }
    return true;
  }

  const gateway = {
    name: 'workbench_tools',
    description: 'Storage boundary: My Workbench notes are personal — things about the user: work, projects, plans, todos, timelines and reflections; 东宫 Wiki is reusable, impersonal knowledge (concepts, books, research, conventions, decisions). Discover and load My Workbench tools on demand: projects, tasks, Daily, 时间安排 agenda, notes, exams and questions, knowledge bases, the stakeholder outline, the recycle bin, image generation workflows, and Wiki note operations. Groups follow the left navigation tabs of the workbench. For action "list": with no group or query it returns only the grouped catalog with counts; pass group for that group\'s tools, and/or query to filter tool name, group and summary. Call "load" with exact names to expose them on the next step, and "unload" to hide them again.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'load', 'unload'], description: 'list: browse deferred tool names and purposes; load: expose the named tools for this conversation; unload: hide them again.' },
        group: S('list: exact group name from the grouped catalog (e.g. projects, daily). Omit to browse groups or to search all groups with query.'),
        query: S('list: case-insensitive filter over tool name, group and summary. With neither group nor query, list returns groups with counts.'),
        names: SA('load / unload: exact tool names from a list result (for unload, omit to unload all).'),
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: OBJECT_OUTPUT,
    async execute(args = {}, exec = {}) {
      const action = args.action ?? 'list';
      const state = exec?.agent ? states.get(exec.agent) : undefined;
      if (action === 'list') {
        const q = String(args.query ?? '').trim().toLowerCase();
        const group = String(args.group ?? '').trim().toLowerCase();
        const counts = new Map();
        for (const t of entries) counts.set(t.group, (counts.get(t.group) || 0) + 1);
        if (!group && !q) {
          const groups = [...counts].map(([name, count]) => ({ group: name, count, hint: GROUP_HINTS[name] ?? '' }))
            .sort((a, b) => (GROUP_ORDER.indexOf(a.group) + 1 || 99) - (GROUP_ORDER.indexOf(b.group) + 1 || 99));
          return { groups, total: entries.length, loaded: state ? [...state.active] : [],
            hint: 'Call action "list" with group: "<name>" to see a group\'s tools, or query to search all groups; then action "load" with exact names.' };
        }
        if (group && !counts.has(group)) fail('unknown-group', '未知分组：' + group + '。可用分组：' + [...counts.keys()].sort().join(', '));
        const pool = group ? entries.filter((t) => t.group === group) : entries;
        const catalog = pool.filter((t) => !q || (t.name + ' ' + t.group + ' ' + t.summary).toLowerCase().includes(q))
          .map((t) => ({ name: t.name, group: t.group, summary: t.summary, loaded: state ? state.active.has(t.name) : false }));
        return { ...(group ? { group } : {}), tools: catalog, total: catalog.length, loaded: state ? [...state.active] : [],
          hint: 'Call action "load" with names to make those tools callable in this conversation.' };
      }
      const agent = exec?.agent;
      if (!agent) fail('no-agent', 'workbench_tools ' + action + ' 需要会话上下文');
      if (!states.has(agent)) attach(agent);
      const st = states.get(agent);
      if (!st) fail('no-agent', '当前会话不支持按需加载工具（没有 agent 工具遮罩）');
      if (action === 'load') {
        const requested = Array.isArray(args.names) ? args.names.filter((n) => typeof n === 'string' && n.trim()).map((n) => n.trim()) : [];
        if (!requested.length) fail('bad-names', 'load 需要 names：先调用 action "list" 查看工具名');
        const unknown = requested.filter((n) => !byName.has(n));
        const ok = requested.filter((n) => byName.has(n));
        const newly = ok.filter((n) => !st.active.has(n));
        for (const name of ok) st.active.add(name);
        setMask(agent, st);
        return { loaded: [...st.active], newlyLoaded: newly, unknown,
          note: newly.length ? 'Loaded tools become callable in this conversation on the next step.' : 'Already loaded.' };
      }
      if (action === 'unload') {
        const requested = Array.isArray(args.names) ? args.names.filter((n) => typeof n === 'string' && n.trim()).map((n) => n.trim()) : [];
        const toRemove = requested.length ? requested : [...st.active];
        const unloaded = toRemove.filter((n) => st.active.has(n));
        for (const name of toRemove) st.active.delete(name);
        setMask(agent, st);
        return { loaded: [...st.active], unloaded };
      }
      fail('bad-action', '未知 action：' + String(action));
    },
  };

  return { gateway, tools: detail.map((t) => t.definition), catalog: entries.map((t) => ({ name: t.name, group: t.group, summary: t.summary })), names, states, install, attach, detach };
}
