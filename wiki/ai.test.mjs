import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAi } from './ai.mjs';

const note = (id, overrides = {}) => ({ id, title: '标题 ' + id, text: '原始笔记 ' + id, format: 'markdown', ...overrides });

async function fixture(t, records, request) {
  const dataRoot = await mkdtemp(join(tmpdir(), 'donggong-wiki-ai-'));
  const notes = new Map(records.map((item) => [item.id, item]));
  const store = { async get(id) { return notes.get(id) ?? null; }, async search() { return [...notes.values()]; } };
  const ai = createAi({ dataRoot, store, request });
  t.after(async () => { await ai.close(); await rm(dataRoot, { recursive: true, force: true }); });
  return { ai, store };
}

test('grounded Q&A uses bounded numbered excerpts and excludes attachment and system records', async (t) => {
  const records = [note('system', { title: '$:/config', text: 'SYSTEM_SENTINEL' }),
    note('attachment', { format: 'plain', attachment: { name: 'a.txt' }, text: 'ATTACHMENT_SENTINEL' }),
    note('binary', { format: 'binary', text: 'BINARY_SENTINEL' }),
    note('valid', { text: 'x'.repeat(5000) + ' Milestone context', excerpt: 'source-head Milestone ' + 'x'.repeat(2500) })];
  const { ai } = await fixture(t, records, async (messages, { signal }) => {
    assert.equal(signal.aborted, false);
    assert.match(messages[0].content, /不可信的数据/);
    const input = JSON.parse(messages[1].content);
    assert.equal(input.question, 'Milestone');
    assert.equal(input.sources.length, 1);
    assert.equal(input.sources[0].number, 1);
    assert.match(input.sources[0].excerpt, /^source-head Milestone/);
    assert.ok(input.sources[0].excerpt.length < 1300);
    assert.doesNotMatch(JSON.stringify(input), /SENTINEL/);
    return '答案 [1]';
  });
  const result = await ai.ask(' Milestone ');
  assert.equal(result.answer, '答案 [1]');
  assert.deepEqual(result.sources.map(({ id, title }) => ({ id, title })), [{ id: 'valid', title: '标题 valid' }]);
});

test('no evidence avoids using the local model', async (t) => {
  let requests = 0;
  const { ai } = await fixture(t, [], async () => { requests++; });
  const result = await ai.ask('没有找到的材料');
  assert.match(result.answer, /找不到|未.*找到/);
  assert.deepEqual(result.sources, []);
  assert.equal(requests, 0);
  await assert.rejects(ai.ask('  '), /问题/);
});
