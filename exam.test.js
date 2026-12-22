import test from 'node:test';
import assert from 'node:assert/strict';
import { createExamService } from './exam.js';
import { createSessionTools } from './session-tools.js';

function memoryDomain() {
  const map = { exams: new Map(), exam_questions: new Map(), exam_attempts: new Map() };
  return { map, table(name) { const rows = map[name]; if (!rows) throw new Error('unknown table ' + name);
    return { get: (id) => rows.get(id), entries: () => rows.entries(), keys: () => rows.keys(),
      async put(id, record) { rows.set(id, record); }, async update(id, fn) { const value = fn(rows.get(id)); rows.set(id, value); return value; },
      async delete(id) { return rows.delete(id); } }; } };
}
const setup = () => { const domain = memoryDomain(); return { domain, svc: createExamService(domain) }; };
const code = (promise, expected) => assert.rejects(promise, (error) => error?.code === expected);

test('exam and question lifecycle keeps an explicit order and revision guards', async () => {
  const { svc } = setup();
  assert.deepEqual((await svc.list()).exams, []);
  const exam = await svc.create({ title: '机会成本自测', description: '第一章', kind: 'study' });
  assert.equal(exam.revision, 1);
  assert.equal(exam.kind, 'study');
  const q1 = await svc.addQuestion(exam.id, { prompt: '解释机会成本' });
  const q2 = await svc.addQuestion(exam.id, { prompt: '举一个例子', hint: '想想时间' });
  const q3 = await svc.addQuestion(exam.id, { prompt: '它的边界', reference: '别只看钱' });
  assert.deepEqual([q1.order, q2.order, q3.order], [0, 1, 2]);
  assert.deepEqual(svc.get(exam.id).questions.map((q) => q.id), [q1.id, q2.id, q3.id]);
  const reordered = await svc.reorderQuestions(exam.id, [q3.id, q1.id, q2.id]);
  assert.deepEqual(reordered.map((q) => q.id), [q3.id, q1.id, q2.id]);
  assert.deepEqual(reordered.map((q) => q.order), [0, 1, 2]);
  const q1r = reordered.find((q) => q.id === q1.id);
  const q2r = reordered.find((q) => q.id === q2.id);
  const edited = await svc.updateQuestion(q1.id, q1r.revision, { prompt: '用一句话解释机会成本', hint: '成本之外' });
  assert.equal(edited.revision, q1r.revision + 1);
  await code(svc.updateQuestion(q1.id, q1r.revision, { prompt: '旧修订号' }), 'conflict');
  await svc.removeQuestion(q2.id, q2r.revision);
  assert.equal(svc.get(exam.id).questions.length, 2);
  const updated = await svc.update(exam.id, exam.revision, { title: '机会成本 · 自测' });
  assert.equal(updated.revision, 2);
  await code(svc.update(exam.id, exam.revision, { title: '过期的修订号' }), 'conflict');
  await code(svc.reorderQuestions(exam.id, [q1.id]), 'bad-order');
  await svc.remove(exam.id, updated.revision);
  assert.throws(() => svc.get(exam.id), (error) => error?.code === 'not-found');
  assert.equal((await svc.list()).exams.length, 0);
});

test('attempts freeze the question snapshot and a new attempt sees later edits', async () => {
  const { svc } = setup();
  const exam = await svc.create({ title: '内省', kind: 'introspection' });
  await code(svc.startAttempt(exam.id), 'bad-empty');
  const q = await svc.addQuestion(exam.id, { prompt: '这周我在回避什么？', hint: '先写事实', reference: '不必马上有答案' });
  const first = await svc.startAttempt(exam.id);
  assert.equal(first.status, 'draft');
  assert.equal(first.items[0].prompt, '这周我在回避什么？');
  assert.equal(first.kind, 'introspection');
  await svc.updateQuestion(q.id, q.revision, { prompt: '换个问法', reference: '新的参考' });
  assert.equal(svc.getAttempt(first.id).items[0].prompt, '这周我在回避什么？');
  assert.equal(svc.getAttempt(first.id).items[0].reference, '不必马上有答案');
  const second = await svc.startAttempt(exam.id);
  assert.equal(second.items[0].prompt, '换个问法');
  assert.equal(second.items[0].reference, '新的参考');
  assert.notEqual(first.id, second.id);
});

test('attempt answers autosave with revisions, submit locks answers, review and mastery stay editable', async () => {
  const { svc } = setup();
  const exam = await svc.create({ title: '自测' });
  const q1 = await svc.addQuestion(exam.id, { prompt: '第一题', reference: '要点一' });
  const q2 = await svc.addQuestion(exam.id, { prompt: '第二题' });
  const attempt = await svc.startAttempt(exam.id);
  const saved = await svc.saveAttempt(attempt.id, attempt.revision, {
    answers: { [q1.id]: '初稿', [q2.id]: '' }, mastery: { [q1.id]: 'fuzzy' }, review: '先记着',
  });
  assert.equal(saved.revision, attempt.revision + 1);
  assert.equal(saved.answers[q1.id], '初稿');
  assert.equal(saved.mastery[q1.id], 'fuzzy');
  const summary = svc.get(exam.id).attempts[0];
  assert.equal(summary.answeredCount, 1);
  assert.equal(summary.totalCount, 2);
  assert.equal(summary.masteryCounts.fuzzy, 1);
  await code(svc.saveAttempt(attempt.id, attempt.revision, { review: '旧修订号' }), 'conflict');
  const submitted = await svc.submitAttempt(saved.id, saved.revision, { answers: { [q1.id]: '交卷答案', [q2.id]: '' } });
  assert.equal(submitted.status, 'submitted');
  assert.ok(submitted.submittedAt);
  assert.equal(submitted.answers[q1.id], '交卷答案');
  await code(svc.saveAttempt(submitted.id, submitted.revision, { answers: { [q1.id]: '想改答案' } }), 'bad-submitted');
  const reviewed = await svc.saveAttempt(submitted.id, submitted.revision, { mastery: { [q1.id]: 'got' }, review: '下次注意边界' });
  assert.equal(reviewed.mastery[q1.id], 'got');
  assert.equal(reviewed.review, '下次注意边界');
  assert.equal(reviewed.answers[q1.id], '交卷答案');
  await code(svc.saveAttempt(submitted.id, reviewed.revision, { mastery: { [q1.id]: '掌握' } }), 'bad-mastery');
  assert.equal(svc.get(exam.id).attempts[0].status, 'submitted');
});

test('exam tools are deferred catalog entries when getExam is supplied', async () => {
  const { svc } = setup();
  const toolkit = createSessionTools({ getStore: async () => null, getExam: async () => svc });
  const names = toolkit.names.filter((name) => name.includes('exam') || name.includes('question'));
  assert.deepEqual(names.sort(), ['workbench_exam_create', 'workbench_exam_delete', 'workbench_exam_update',
    'workbench_exams', 'workbench_question_create', 'workbench_question_delete', 'workbench_question_update',
    'workbench_questions_reorder'].sort());
  const listed = await toolkit.gateway.execute({ action: 'list', query: 'exam' }, {});
  assert.equal(listed.tools.length, 8);
  assert.ok(listed.tools.every((item) => item.loaded === false && item.group === 'exam'));
  const create = toolkit.tools.find((tool) => tool.name === 'workbench_exam_create');
  const made = await create.execute({ title: '工具建的考试', kind: 'study', questions: [
    { prompt: '第一题', reference: '答案' }, { prompt: '第二题' },
  ] }, {});
  assert.equal(made.exam.title, '工具建的考试');
  assert.deepEqual(made.questions.map((q) => q.prompt), ['第一题', '第二题']);
  const get = toolkit.tools.find((tool) => tool.name === 'workbench_exams');
  const detail = await get.execute({ id: made.exam.id }, {});
  assert.equal(detail.exam.id, made.exam.id);
  assert.equal(detail.questions.length, 2);
});

test('exam tools are masked until the agent loads them', async () => {
  const { svc } = setup();
  const toolkit = createSessionTools({ getStore: async () => null, getExam: async () => svc });
  assert.equal(toolkit.tools.length, 33);
  let mask = null;
  const agent = { ctx: { tools: { restrict(filter) { mask = filter; return () => { mask = null; }; } } } };
  toolkit.attach(agent);
  assert.ok(mask.deny.includes('workbench_exams'));
  assert.ok(mask.deny.includes('workbench_question_create'));
  await toolkit.gateway.execute({ action: 'load', names: ['workbench_exams'] }, { agent });
  assert.equal(mask.deny.includes('workbench_exams'), false);
  assert.equal(mask.deny.includes('workbench_question_create'), true);
  await toolkit.gateway.execute({ action: 'unload' }, { agent });
  assert.ok(mask.deny.includes('workbench_exams'));
});
