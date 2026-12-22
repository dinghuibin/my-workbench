// 考试：一套考试 → 有序试题；每一次作答是一份独立记录。
//
// 独立存储域 my_workbench_exams（per-record）：作答文字会渐渐变多，
// 不能塞回 my_workbench 的单份 JSON 主文档。每份作答会冻结开始时的
// 题目快照（题干 / 提示 / 参考答案），后来改题或删题都不影响旧记录。
import { randomUUID } from 'node:crypto';
import z from 'zod';
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain';
import { WorkbenchError } from './store.js';

export const EXAM_KINDS = ['study', 'introspection'];
export const MASTERY_STATES = ['got', 'fuzzy', 'lost'];

const examSchema = z.object({
  id: z.string(), title: z.string(), description: z.string(), kind: z.enum(EXAM_KINDS),
  createdAt: z.string(), updatedAt: z.string(), deletedAt: z.string().nullable(),
  revision: z.number().int().positive(),
});
const questionSchema = z.object({
  id: z.string(), examId: z.string(), prompt: z.string(), hint: z.string(), reference: z.string(),
  order: z.number().int().nonnegative(),
  createdAt: z.string(), updatedAt: z.string(), deletedAt: z.string().nullable(),
  revision: z.number().int().positive(),
});
const snapshotQuestionSchema = z.object({
  questionId: z.string(), prompt: z.string(), hint: z.string(), reference: z.string(),
});
const attemptSchema = z.object({
  id: z.string(), examId: z.string(), examTitle: z.string(), kind: z.enum(EXAM_KINDS),
  items: z.array(snapshotQuestionSchema),
  answers: z.record(z.string(), z.string()),
  mastery: z.record(z.string(), z.enum(MASTERY_STATES)),
  review: z.string(),
  status: z.enum(['draft', 'submitted']),
  startedAt: z.string(), submittedAt: z.string().nullable(), updatedAt: z.string(),
  revision: z.number().int().positive(),
});

export const examDomain = defineDomain({
  name: 'my_workbench_exams', version: 1, layout: 'per-record',
  tables: {
    exams: domainTable(examSchema),
    exam_questions: domainTable(questionSchema),
    exam_attempts: domainTable(attemptSchema),
  },
});

const now = () => new Date().toISOString();
const fail = (code, message) => { throw new WorkbenchError(code, message); };
const text = (value, label, max, { required = false, code = 'bad-text', trim = true } = {}) => {
  if (value === undefined || value === null) value = '';
  if (typeof value !== 'string') fail(code, label + '须为文本');
  const out = trim ? value.trim() : value;
  if (required && !out) fail(code, '请填写' + label);
  if (out.length > max) fail(code, label + '不能超过 ' + max + ' 字');
  return out;
};
const allowedKeys = (value, keys, code = 'bad-patch') => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(code, '参数须为对象');
  const unknown = Object.keys(value).filter((key) => !keys.includes(key));
  if (unknown.length) fail(code, '不认识的字段：' + unknown.join('、'));
  return value;
};
const has = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const canonical = (map) => JSON.stringify(Object.keys(map || {}).sort().map((key) => [key, map[key]]));
const rev = (value) => {
  if (!Number.isSafeInteger(value) || value < 1) fail('bad-revision', '需提供正确的修订号');
  return value;
};

export function createExamService(domain) {
  const exams = domain.table('exams');
  const questions = domain.table('exam_questions');
  const attempts = domain.table('exam_attempts');
  const rows = (table) => [...table.entries()].map(([, value]) => value);
  const findExam = (id) => {
    const row = exams.get(id);
    if (!row || row.deletedAt) fail('not-found', '考试不存在或已删除');
    return row;
  };
  const questionsOf = (examId) => rows(questions)
    .filter((row) => row.examId === examId && !row.deletedAt)
    .sort((a, b) => a.order - b.order || a.createdAt.localeCompare(b.createdAt));
  const attemptSummary = (attempt) => {
    const masteryCounts = { got: 0, fuzzy: 0, lost: 0 };
    for (const state of Object.values(attempt.mastery || {})) if (masteryCounts[state] !== undefined) masteryCounts[state] += 1;
    const answeredCount = attempt.items.filter((item) => String(attempt.answers?.[item.questionId] ?? '').trim()).length;
    return { id: attempt.id, examId: attempt.examId, status: attempt.status,
      startedAt: attempt.startedAt, submittedAt: attempt.submittedAt, updatedAt: attempt.updatedAt,
      revision: attempt.revision, totalCount: attempt.items.length, answeredCount, masteryCounts };
  };
  const attemptsOf = (examId) => rows(attempts)
    .filter((attempt) => attempt.examId === examId)
    .sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))
    .map(attemptSummary);
  const checkPatch = (patch, keys = ['answers', 'mastery', 'review']) => allowedKeys(patch || {}, keys, 'bad-patch');

  // 把补丁校验成下一份完整作答。patch.answers / patch.mastery 是整张表替换：
  // 前端每次提交的都是当前全部草稿，这样才能把「清空某一题」正确落盘。
  const patchedAttempt = (old, patch, when) => {
    checkPatch(patch);
    const next = { ...old };
    if (has(patch, 'answers')) {
      const answers = patch.answers;
      if (!answers || typeof answers !== 'object' || Array.isArray(answers)) fail('bad-answers', '回答须按试题 id 传入');
      const ids = new Set(old.items.map((item) => item.questionId));
      for (const [id, value] of Object.entries(answers)) {
        if (!ids.has(id)) fail('bad-answers', '回答里包含未知试题：' + id);
        if (typeof value !== 'string') fail('bad-answers', '回答须为文本');
        if (value.length > 20000) fail('bad-answers', '单题回答不能超过 2 万字');
      }
      if (old.status === 'submitted' && canonical(old.answers) !== canonical(answers)) {
        fail('bad-submitted', '已交卷，不能再改答案；可以「再考一次」新开一轮');
      }
      next.answers = { ...answers };
    }
    if (has(patch, 'mastery')) {
      const mastery = patch.mastery;
      if (!mastery || typeof mastery !== 'object' || Array.isArray(mastery)) fail('bad-mastery', '掌握程度须按试题 id 传入');
      const ids = new Set(old.items.map((item) => item.questionId));
      const clean = {};
      for (const [id, value] of Object.entries(mastery)) {
        if (!ids.has(id)) fail('bad-mastery', '掌握程度里包含未知试题：' + id);
        if (value === '' || value === null || value === undefined) continue;
        if (!MASTERY_STATES.includes(value)) fail('bad-mastery', '掌握程度只能是掌握、模糊或不会');
        clean[id] = value;
      }
      next.mastery = clean;
    }
    if (has(patch, 'review')) next.review = text(patch.review, '回看备注', 5000, { trim: false });
    next.updatedAt = when;
    next.revision = old.revision + 1;
    return next;
  };

  return {
    list() {
      const all = rows(exams).filter((exam) => !exam.deletedAt);
      return { exams: all.map((exam) => {
        const attemptRows = rows(attempts).filter((attempt) => attempt.examId === exam.id);
        const last = attemptRows.slice().sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))[0];
        return { ...exam, questionCount: questionsOf(exam.id).length, attemptCount: attemptRows.length,
          lastAttempt: last ? attemptSummary(last) : null };
      }).sort((a, b) => String(b.lastAttempt?.updatedAt || b.updatedAt).localeCompare(String(a.lastAttempt?.updatedAt || a.updatedAt))
        || String(b.createdAt).localeCompare(String(a.createdAt))) };
    },
    get(id) {
      const exam = findExam(id);
      return { exam, questions: questionsOf(id), attempts: attemptsOf(id) };
    },
    async create(input = {}) {
      allowedKeys(input, ['title', 'description', 'kind'], 'bad-record');
      const title = text(input.title, '考试名称', 80, { required: true, code: 'bad-title' });
      const description = text(input.description, '说明', 1000);
      const kind = input.kind === undefined ? 'study' : input.kind;
      if (!EXAM_KINDS.includes(kind)) fail('bad-kind', '用途只能是课程自测或内省');
      const when = now();
      const record = { id: randomUUID(), title, description, kind, createdAt: when, updatedAt: when,
        deletedAt: null, revision: 1 };
      await exams.put(record.id, record);
      return record;
    },
    async update(id, expectedRevision, patch = {}) {
      allowedKeys(patch, ['title', 'description', 'kind']);
      if (!Object.keys(patch).length) fail('bad-patch', '没有要修改的考试字段');
      const change = {};
      if (has(patch, 'title')) change.title = text(patch.title, '考试名称', 80, { required: true, code: 'bad-title' });
      if (has(patch, 'description')) change.description = text(patch.description, '说明', 1000);
      if (has(patch, 'kind')) {
        if (!EXAM_KINDS.includes(patch.kind)) fail('bad-kind', '用途只能是课程自测或内省');
        change.kind = patch.kind;
      }
      return exams.update(id, (old) => {
        if (!old || old.deletedAt) fail('not-found', '考试不存在或已删除');
        if (old.revision !== rev(expectedRevision)) fail('conflict', '这套考试已发生变化，请刷新后重试');
        return { ...old, ...change, updatedAt: now(), revision: old.revision + 1 };
      });
    },
    async remove(id, expectedRevision) {
      return exams.update(id, (old) => {
        if (!old || old.deletedAt) fail('not-found', '考试不存在或已删除');
        if (old.revision !== rev(expectedRevision)) fail('conflict', '这套考试已发生变化，请刷新后重试');
        return { ...old, deletedAt: now(), updatedAt: now(), revision: old.revision + 1 };
      });
    },
    async addQuestion(examId, input = {}) {
      allowedKeys(input, ['prompt', 'hint', 'reference'], 'bad-record');
      findExam(examId);
      const prompt = text(input.prompt, '题干', 2000, { required: true, code: 'bad-prompt' });
      const hint = text(input.hint, '提示', 1000);
      const reference = text(input.reference, '参考答案', 5000);
      const current = questionsOf(examId);
      const order = current.reduce((max, item) => Math.max(max, item.order), -1) + 1;
      const when = now();
      const record = { id: randomUUID(), examId, prompt, hint, reference, order,
        createdAt: when, updatedAt: when, deletedAt: null, revision: 1 };
      await questions.put(record.id, record);
      return record;
    },
    async updateQuestion(id, expectedRevision, patch = {}) {
      allowedKeys(patch, ['prompt', 'hint', 'reference']);
      if (!Object.keys(patch).length) fail('bad-patch', '没有要修改的试题字段');
      const change = {};
      if (has(patch, 'prompt')) change.prompt = text(patch.prompt, '题干', 2000, { required: true, code: 'bad-prompt' });
      if (has(patch, 'hint')) change.hint = text(patch.hint, '提示', 1000);
      if (has(patch, 'reference')) change.reference = text(patch.reference, '参考答案', 5000);
      return questions.update(id, (old) => {
        if (!old || old.deletedAt) fail('not-found', '试题不存在或已删除');
        if (old.revision !== rev(expectedRevision)) fail('conflict', '这道试题已发生变化，请刷新后重试');
        return { ...old, ...change, updatedAt: now(), revision: old.revision + 1 };
      });
    },
    async removeQuestion(id, expectedRevision) {
      return questions.update(id, (old) => {
        if (!old || old.deletedAt) fail('not-found', '试题不存在或已删除');
        if (old.revision !== rev(expectedRevision)) fail('conflict', '这道试题已发生变化，请刷新后重试');
        return { ...old, deletedAt: now(), updatedAt: now(), revision: old.revision + 1 };
      });
    },
    async reorderQuestions(examId, ids) {
      findExam(examId);
      const current = questionsOf(examId);
      if (!Array.isArray(ids) || ids.length !== current.length || new Set(ids).size !== ids.length
        || ids.some((id) => !current.some((row) => row.id === id))) {
        fail('bad-order', '新的顺序须恰好包含这套考试的全部试题');
      }
      const when = now();
      for (let index = 0; index < ids.length; index += 1) {
        await questions.update(ids[index], (old) => {
          if (!old || old.deletedAt) fail('not-found', '试题已不存在，请刷新后重试');
          return { ...old, order: index, updatedAt: when, revision: old.revision + 1 };
        });
      }
      return questionsOf(examId);
    },
    async startAttempt(examId) {
      const exam = findExam(examId);
      const source = questionsOf(examId);
      if (!source.length) fail('bad-empty', '这套考试还没有试题，先添加一道题再开始');
      const when = now();
      const record = { id: randomUUID(), examId, examTitle: exam.title, kind: exam.kind,
        items: source.map((item) => ({ questionId: item.id, prompt: item.prompt, hint: item.hint ?? '', reference: item.reference ?? '' })),
        answers: {}, mastery: {}, review: '', status: 'draft', startedAt: when,
        submittedAt: null, updatedAt: when, revision: 1 };
      await attempts.put(record.id, record);
      return record;
    },
    getAttempt(id) {
      const attempt = attempts.get(id);
      if (!attempt) fail('not-found', '这份作答记录不存在');
      return attempt;
    },
    async saveAttempt(id, expectedRevision, patch = {}) {
      return attempts.update(id, (old) => {
        if (!old) fail('not-found', '这份作答记录不存在');
        if (old.revision !== rev(expectedRevision)) fail('conflict', '这份作答已被其他窗口更新，请刷新后重试');
        return patchedAttempt(old, patch, now());
      });
    },
    async submitAttempt(id, expectedRevision, patch = {}) {
      return attempts.update(id, (old) => {
        if (!old) fail('not-found', '这份作答记录不存在');
        if (old.revision !== rev(expectedRevision)) fail('conflict', '这份作答已被其他窗口更新，请刷新后重试');
        if (old.status === 'submitted') return old;
        const when = now();
        const next = patchedAttempt(old, patch, when);
        next.status = 'submitted';
        next.submittedAt = when;
        return next;
      });
    },
    backup() {
      return { exams: rows(exams), examQuestions: rows(questions), examAttempts: rows(attempts) };
    },
  };
}
