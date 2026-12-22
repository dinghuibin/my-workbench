import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createQaService, splitDocument, documentKindOf } from './qa.js';

// 用字符三元组哈希做 64 维向量：确定性、不依赖模型，但足以验证「相关文本排前面」。
function fakeEmbedder() {
  const dim = 64;
  return {
    model: 'fake-embedder',
    async warm() {},
    async embed(texts) {
      return texts.map((text) => {
        const vector = new Array(dim).fill(0);
        const value = String(text).replace(/\s+/g, '');
        for (let i = 0; i < value.length - 2; i += 1) {
          const gram = value.slice(i, i + 3);
          let hash = 0;
          for (const ch of gram) hash = (hash * 31 + ch.codePointAt(0)) % 100003;
          vector[hash % dim] += 1;
        }
        const norm = Math.hypot(...vector) || 1;
        return vector.map((item) => item / norm);
      });
    },
  };
}

async function withService(run) {
  const root = await mkdtemp(path.join(tmpdir(), 'mwb-qa-'));
  try {
    const service = createQaService({ rootDir: root, embedder: fakeEmbedder(), credentials: { async resolve() { return { value: 'test-key' }; } } });
    await run(service, root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('splitDocument keeps the heading path and merges small fragments', () => {
  const text = ['# 第一章', '', '短句。', '', '## 小节', '', '另一段话。'.repeat(200)].join('\n');
  const chunks = splitDocument(text);
  assert.ok(chunks.length >= 2);
  assert.ok(chunks.every((chunk) => chunk.text.length <= 1200));
  assert.ok(chunks.some((chunk) => chunk.meta.headingPath.includes('第一章')));
  assert.equal(documentKindOf('a.EPUB'), 'epub');
  assert.equal(documentKindOf('a.pdf'), 'pdf');
  assert.equal(documentKindOf('a.bin'), null);
});

test('知识库：建库、灌文本、检索、删文档、删库', async () => {
  await withService(async (service) => {
    const bank = await service.createBank({ name: '毛选', description: '测试' });
    assert.equal(bank.name, '毛选');
    await assert.rejects(service.createBank({ name: '毛选' }), /同名/);

    const text = ['# 实践论', '', '认识从实践开始，经过实践得到理论，再回到实践去。', '',
      '# 矛盾论', '', '事物的矛盾法则是唯物辩证法的最根本的法则。'].join('\n');
    const ingested = await service.ingest(bank.id, { name: '两论.md', buffer: Buffer.from(text) });
    assert.equal(ingested.document.status, 'ready');
    assert.ok(ingested.document.chunks >= 2);

    const found = await service.search(bank.id, '矛盾法则是唯物辩证法');
    assert.ok(found.hits.length >= 1);
    assert.ok(found.hits[0].text.includes('矛盾'));

    const docs = await service.listDocuments(bank.id);
    assert.equal(docs.documents.length, 1);
    assert.equal(docs.bank.docs, 1);

    await service.removeDocument(bank.id, ingested.document.id);
    const after = await service.listDocuments(bank.id);
    assert.equal(after.documents.length, 0);
    assert.equal(after.bank.chunks, 0);

    await service.deleteBank(bank.id);
    assert.deepEqual(await service.listBanks(), []);
  });
});

test('空文档记为 failed，且不留下片段', async () => {
  await withService(async (service) => {
    const bank = await service.createBank({ name: '空' });
    await assert.rejects(service.ingest(bank.id, { name: '空白.md', text: '   ' }), /没有可入库/);
    const docs = await service.listDocuments(bank.id);
    assert.equal(docs.documents.length, 1);
    assert.equal(docs.documents[0].status, 'failed');
    assert.equal(docs.bank.chunks, 0);
    const found = await service.search(bank.id, '任何问题');
    assert.deepEqual(found.hits, []);
  });
});

test('入错了知识库会报 not-found', async () => {
  await withService(async (service) => {
    await assert.rejects(service.listDocuments('kb_missing'), /不存在/);
  });
});

test('ask 把检索片段拼成带编号的上下文，并解析 Strata 的回答与来源', async () => {
  await withService(async (service) => {
    const bank = await service.createBank({ name: '问答' });
    const text = ['# 实践论', '', '认识从实践开始，经过实践得到理论，再回到实践去。'].join('\n');
    await service.ingest(bank.id, { name: '实践论.md', buffer: Buffer.from(text) });
    const original = globalThis.fetch;
    const seen = [];
    globalThis.fetch = async (url, init) => {
      seen.push({ url: String(url), body: JSON.parse(init.body) });
      return {
        ok: true, status: 200,
        async json() {
          return { model: 'qwen-test', usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            choices: [{ message: { content: '认识从实践开始 [1]。' }, finish_reason: 'stop' }] };
        },
      };
    };
    try {
      const result = await service.ask(bank.id, '认识从哪里开始？');
      assert.equal(result.answer, '认识从实践开始 [1]。');
      assert.equal(result.model, 'qwen-test');
      assert.equal(result.usage.total_tokens, 15);
      assert.equal(result.sources.length, 1);
      assert.equal(result.sources[0].docName, '实践论.md');
      assert.ok(String(seen[0].url).endsWith('/chat/completions'));
      assert.equal(seen[0].body.model, 'qwen3.8-flash-next-q2_0');
      assert.ok(seen[0].body.messages.at(-1).content.includes('[1]'));
    } finally {
      globalThis.fetch = original;
    }
  });
});

test('检索不到片段时不去打模型，直接说明知识库没有内容', async () => {
  await withService(async (service) => {
    const bank = await service.createBank({ name: '空库' });
    let called = 0;
    const original = globalThis.fetch;
    globalThis.fetch = async () => { called += 1; throw new Error('should not be called'); };
    try {
      const result = await service.ask(bank.id, '任何问题');
      assert.equal(called, 0);
      assert.match(result.answer, /没有检索到/);
    } finally {
      globalThis.fetch = original;
    }
  });
});


test('换 embedding 模型后拒绝在有旧向量的库上检索/入库（qa-embed-mismatch）', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'mwb-qa-switch-'));
  try {
    const a = createQaService({ rootDir: root, embedder: fakeEmbedder(), credentials: { async resolve() { return { value: 'k' }; } } });
    const bank = await a.createBank({ name: '切换' });
    await a.ingest(bank.id, { name: 'a.md', text: '# 一\n\n' + '认识从实践开始。'.repeat(30) });
    const other = { ...fakeEmbedder(), model: 'another-model', provider: 'openai' };
    const b = createQaService({ rootDir: root, embedder: other, credentials: { async resolve() { return { value: 'k' }; } } });
    await assert.rejects(b.search(bank.id, '认识'), (error) => error.code === 'qa-embed-mismatch');
    await assert.rejects(b.ingest(bank.id, { name: 'b.md', text: '再来一段' }), (error) => error.code === 'qa-embed-mismatch');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('OpenAI 兼容 embedder：按 index 归位、记住维度、请求体正确', async () => {
  const { createOpenAIEmbedder } = await import('./qa.js');
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url: String(url), body });
    const data = body.input.map((text, index) => ({ index, embedding: new Array(1024).fill(index === 0 ? 0.5 : 0.25) }));
    return { ok: true, status: 200, async json() { return { data: [...data].reverse() }; } };
  };
  try {
    const embedder = createOpenAIEmbedder({ baseUrl: 'http://127.0.0.1:8099/v1', apiKey: 'x', model: 'm', dimensions: 1024 });
    const vectors = await embedder.embed(['甲', '乙']);
    assert.equal(vectors.length, 2);
    assert.equal(vectors[0][0], 0.5);
    assert.equal(vectors[1][0], 0.25);
    assert.equal(embedder.dimension, 1024);
    assert.ok(String(calls[0].url).endsWith('/embeddings'));
    assert.equal(calls[0].body.model, 'm');
    assert.equal(calls[0].body.dimensions, 1024);
    assert.deepEqual(calls[0].body.input, ['甲', '乙']);
  } finally {
    globalThis.fetch = original;
  }
});


test('rerank 后按相关度排序，并保留向量分数', async () => {
  await withService(async (service, root) => {
    const bank = await service.createBank({ name: '重排' });
    await service.ingest(bank.id, { name: 't.md', text: '# 甲\n\n' + '苹果香蕉。'.repeat(40) + '\n\n# 乙\n\n' + '橘子葡萄。'.repeat(40) });
    const reranker = { async rerank() { return [{ index: 1, score: 0.91 }, { index: 0, score: 0.12 }]; } };
    const svc = createQaService({ rootDir: root, embedder: fakeEmbedder(), reranker,
      credentials: { async resolve() { return { value: 'test-key' }; } } });
    const found = await svc.search(bank.id, '橘子');
    assert.equal(found.reranked, true);
    assert.equal(found.hits[0].ord, 1);
    assert.equal(found.hits[0].score, 0.91);
    assert.ok(found.hits[0].vectorScore != null);
    assert.equal(found.candidates >= 2, true);
  });
});

test('rerank 失败时退回向量顺序，不影响检索', async () => {
  await withService(async (service, root) => {
    const bank = await service.createBank({ name: '重排失败' });
    await service.ingest(bank.id, { name: 't.md', text: '# 甲\n\n' + '苹果香蕉。'.repeat(40) + '\n\n# 乙\n\n' + '橘子葡萄。'.repeat(40) });
    const reranker = { async rerank() { throw new Error('401 unauthorized'); } };
    const svc = createQaService({ rootDir: root, embedder: fakeEmbedder(), reranker,
      credentials: { async resolve() { return { value: 'test-key' }; } } });
    const found = await svc.search(bank.id, '橘子');
    assert.equal(found.reranked, false);
    assert.ok(found.hits.length >= 1);
    assert.equal(typeof found.hits[0].score, 'number');
  });
});

test('DashScope rerank 客户端：解析 output.results 并按分数降序', async () => {
  const { createDashScopeReranker } = await import('./qa.js');
  const original = globalThis.fetch;
  let seen = null;
  globalThis.fetch = async (url, init) => {
    seen = { url: String(url), body: JSON.parse(init.body) };
    return { ok: true, status: 200, async json() {
      return { output: { results: [{ index: 2, relevance_score: 0.2 }, { index: 0, relevance_score: 0.9 }, { index: 1, relevance_score: 0.5 }] } };
    } };
  };
  try {
    const reranker = createDashScopeReranker({ apiKey: 'k', model: 'qwen3-rerank' });
    const rows = await reranker.rerank('问题', ['甲', '乙', '丙'], { topN: 2 });
    assert.deepEqual(rows.map((row) => row.index), [0, 1, 2]);
    assert.equal(rows[0].score, 0.9);
    assert.ok(seen.url.endsWith('/text-rerank/text-rerank'));
    assert.equal(seen.body.input.query, '问题');
    assert.equal(seen.body.parameters.top_n, 2);
  } finally {
    globalThis.fetch = original;
  }
});


test('检索不返回只有标题的短碎片（旧库里的版权页/卷首）', async () => {
  await withService(async (service) => {
    const bank = await service.createBank({ name: '短碎片' });
    const text = '# 版权页\n\n毛泽东选集：第一卷\n\n# 正文\n\n' + '实践是检验真理的唯一标准。'.repeat(40);
    await service.ingest(bank.id, { name: 'x.md', text });
    const found = await service.search(bank.id, '实践', { topK: 5 });
    assert.ok(found.hits.length >= 1);
    assert.ok(found.hits.every((hit) => hit.text.length >= 60));
  });
});


test('Strata 502 会退避重试，第二次成功则正常返回', async () => {
  process.env.MY_WORKBENCH_QA_RETRY_MS = '0';
  await withService(async (service) => {
    const bank = await service.createBank({ name: '重试' });
    await service.ingest(bank.id, { name: 'a.md', text: '# 一\n\n认识从实践开始。'.repeat(6) });
    const original = globalThis.fetch;
    let chatCalls = 0;
    globalThis.fetch = async (url) => {
      if (String(url).includes('/health')) return { ok: true, status: 200, async json() { return { model: 'qwen-test' }; } };
      chatCalls += 1;
      if (chatCalls === 1) return { ok: false, status: 502, async text() { return 'Bad Gateway'; } };
      return { ok: true, status: 200, async json() { return { model: 'qwen-test', choices: [{ message: { content: '答案 [1]' }, finish_reason: 'stop' }] }; } };
    };
    try {
      const result = await service.ask(bank.id, '认识从哪里开始？');
      assert.equal(chatCalls, 2);
      assert.match(result.answer, /答案/);
    } finally {
      globalThis.fetch = original;
      delete process.env.MY_WORKBENCH_QA_RETRY_MS;
    }
  });
});

test('Strata 连续 502 的报错要点明显卡可能被图像服务占用', async () => {
  process.env.MY_WORKBENCH_QA_RETRY_MS = '0';
  await withService(async (service) => {
    const bank = await service.createBank({ name: '总是502' });
    await service.ingest(bank.id, { name: 'a.md', text: '# 一\n\n认识从实践开始。'.repeat(6) });
    const original = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (String(url).includes('/health')) return { ok: true, status: 200, async json() { return { model: 'qwen-test' }; } };
      return { ok: false, status: 502, async text() { return 'Bad Gateway'; } };
    };
    try {
      await assert.rejects(service.ask(bank.id, '认识从哪里开始？'), (error) => error.code === 'qa-upstream' && /图像服务/.test(error.message));
    } finally {
      globalThis.fetch = original;
      delete process.env.MY_WORKBENCH_QA_RETRY_MS;
    }
  });
});


test('Strata 端口暂时 refused（切卡中）也会重试到成功', async () => {
  process.env.MY_WORKBENCH_QA_RETRY_MS = '0';
  await withService(async (service) => {
    const bank = await service.createBank({ name: '切卡重试' });
    await service.ingest(bank.id, { name: 'a.md', text: '# 一\n\n认识从实践开始。'.repeat(6) });
    const original = globalThis.fetch;
    let chatCalls = 0;
    globalThis.fetch = async (url) => {
      if (String(url).includes('/health')) return { ok: true, status: 200, async json() { return { model: 'qwen-test' }; } };
      chatCalls += 1;
      if (chatCalls <= 2) { const error = new TypeError('fetch failed'); error.cause = { code: 'ECONNREFUSED' }; throw error; }
      return { ok: true, status: 200, async json() { return { model: 'qwen-test', choices: [{ message: { content: '答案 [1]' }, finish_reason: 'stop' }] }; } };
    };
    try {
      const result = await service.ask(bank.id, '认识从哪里开始？');
      assert.equal(chatCalls, 3);
      assert.match(result.answer, /答案/);
    } finally {
      globalThis.fetch = original;
      delete process.env.MY_WORKBENCH_QA_RETRY_MS;
    }
  });
});


test('ask 会把问答落历史，history 能取回、clearHistory 能清空', async () => {
  await withService(async (service) => {
    const bank = await service.createBank({ name: '历史' });
    await service.ingest(bank.id, { name: 'a.md', text: '# 一\n\n认识从实践开始。'.repeat(8) });
    const original = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (String(url).includes('/health')) return { ok: true, status: 200, async json() { return { model: 'qwen-test' }; } };
      return { ok: true, status: 200, async json() { return { model: 'qwen-test', choices: [{ message: { content: '认识从实践开始 [1]' }, finish_reason: 'stop' }] }; } };
    };
    try {
      await service.ask(bank.id, '认识从哪里开始？');
      const stored = await service.history(bank.id, { limit: 10 });
      assert.equal(stored.turns.length, 1);
      assert.equal(stored.turns[0].question, '认识从哪里开始？');
      assert.match(stored.turns[0].answer, /实践/);
      assert.equal(stored.turns[0].model, 'qwen-test');
      assert.ok(Array.isArray(stored.turns[0].sources));
      assert.equal((await service.clearHistory(bank.id)).cleared, 1);
      assert.equal((await service.history(bank.id)).turns.length, 0);
    } finally {
      globalThis.fetch = original;
    }
  });
});

test('删库会级联删掉它的历史', async () => {
  await withService(async (service) => {
    const bank = await service.createBank({ name: '级联' });
    await service.ingest(bank.id, { name: 'a.md', text: '# 一\n\n实践是检验真理的标准。'.repeat(8) });
    const original = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (String(url).includes('/health')) return { ok: true, status: 200, async json() { return { model: 'qwen-test' }; } };
      return { ok: true, status: 200, async json() { return { model: 'qwen-test', choices: [{ message: { content: '答案 [1]' }, finish_reason: 'stop' }] }; } };
    };
    try {
      await service.ask(bank.id, '实践是什么？');
      await service.deleteBank(bank.id);
      await assert.rejects(service.history(bank.id), (error) => error.code === 'not-found');
    } finally {
      globalThis.fetch = original;
    }
  });
});
