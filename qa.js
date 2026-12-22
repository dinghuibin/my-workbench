/**
 * 问答（青藜）——本地知识库检索与问答。
 *
 * 后端边界：本模块自己管「知识库 → 文档 → 切片 → 向量」，
 * 不依赖 ChromaDB / Python / 豆包 / 任何常驻服务；embedding 走本机
 * transformers.js（ONNX），向量与元数据落在插件目录下的 SQLite 里。
 *
 * 约定：
 * - 一个知识库一个 bank 行；文档先落 docs(status=processing) 再写 chunks，
 *   失败把 docs 标成 failed 并删掉半个文档的片段，不把坏数据留进检索。
 * - 所有向量在入库时 L2 归一化，检索就是点积；查询同样归一化。
 * - 答题交给 DeskOne Strata（与 ai.js 同一套凭据/模型约定），本模块只
 *   负责把检索片段拼成带编号的上下文。
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdir } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import { WorkbenchError } from './store.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const requireFromHere = createRequire(import.meta.url);
const DEFAULT_ROOT = path.join(HERE, '.runtime', 'qa');

// 默认走 DashScope 的 qwen3.7-text-embedding-flash（1024 维，与 Hindsight 记忆库同一个模型）。
// 想回到本地 ONNX：MY_WORKBENCH_QA_EMBED_PROVIDER=local（默认 bge-small-zh 512 维）。
export const QA_EMBED_PROVIDER = (process.env.MY_WORKBENCH_QA_EMBED_PROVIDER || 'dashscope').toLowerCase();
export const QA_EMBED_BASE_URL = process.env.MY_WORKBENCH_QA_EMBED_BASE_URL || 'https://dashscope.aliyuncs.com/compatible-mode/v1';
export const QA_EMBED_MODEL = process.env.MY_WORKBENCH_QA_EMBED_MODEL || 'qwen3.7-text-embedding-flash';
export const QA_EMBED_DIM = Number(process.env.MY_WORKBENCH_QA_EMBED_DIM) || 1024;
export const QA_LOCAL_MODEL = process.env.MY_WORKBENCH_QA_MODEL || 'Xenova/bge-small-zh-v1.5';
export const QA_HF_HOST = process.env.MY_WORKBENCH_QA_HF_HOST || 'https://hf-mirror.com';
// 重排：DashScope qwen3-rerank（同一把 key 实测可用；接口是 DashScope 原生 rerank，不是 OpenAI 兼容）。
export const QA_RERANK_URL = process.env.MY_WORKBENCH_QA_RERANK_URL || 'https://dashscope.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank';
export const QA_RERANK_MODEL = process.env.MY_WORKBENCH_QA_RERANK_MODEL || 'qwen3-rerank';
export const QA_RERANK_CANDIDATES = Number(process.env.MY_WORKBENCH_QA_RERANK_CANDIDATES) || 24;
const RERANK_OFF = String(process.env.MY_WORKBENCH_QA_RERANK || '').trim().toLowerCase() === 'off';
export const QA_MAX_BYTES = Number(process.env.MY_WORKBENCH_QA_MAX_BYTES) || 40 * 1024 * 1024;
export const QA_TOP_K = Number(process.env.MY_WORKBENCH_QA_TOP_K) || 8;
export const STRATA_BASE_URL = process.env.MY_WORKBENCH_STRATA_BASE_URL || 'http://127.0.0.1:8099/v1';
export const STRATA_MODEL = process.env.MY_WORKBENCH_STRATA_MODEL || 'qwen3.8-flash-next-q2_0';
const STRATA_KEY_REF = 'DESKONE_STRATA_API_KEY';
const ANSWER_TIMEOUT_MS = 120000;
// Strata 默认会先「想」再答：同一问题实测 33s，关掉 thinking 后能省掉大半
// （小样本 2059ms/62 reasoning tokens → 729ms/0）。要长推理可 MY_WORKBENCH_QA_THINKING=on。
const QA_THINKING = String(process.env.MY_WORKBENCH_QA_THINKING || '').trim().toLowerCase() === 'on';

const CHUNK_SIZE = 1200;
const CHUNK_OVERLAP = 150;
const CHUNK_MIN = 400;
const MAX_QUESTION = 2000;
const MAX_NAME = 120;

const nowIso = () => new Date().toISOString();
const fail = (message, code = 'bad-qa') => new WorkbenchError(code, message);
const clean = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const cleanMultiline = (value, max) => String(value ?? '').replace(/\r\n/g, '\n').trim().slice(0, max);

const toBlob = (vector) => new Uint8Array(Float32Array.from(vector).buffer);
const fromBlob = (blob) => {
  const bytes = blob instanceof Uint8Array ? blob : new Uint8Array(blob);
  const copy = new Uint8Array(bytes);
  return new Float32Array(copy.buffer, copy.byteOffset, copy.byteLength / 4);
};
const dot = (a, b) => {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += a[i] * b[i];
  return sum;
};
const safeJson = (value) => { try { return JSON.parse(value || '{}'); } catch { return {}; } };

// ── 文本切分 ──────────────────────────────────────────────────────────────
// 双层结构照抄青藜：先按 Markdown 标题分节，再在节内按段落/句子打包，
// 最后向前合并过小的碎片。标题路径写进每个切片的 meta，答题时能标明出处章节。
const HEADING_RE = /^(#{1,6})[ \t]+(.+?)[ \t]*$/;
const SEPARATORS = ['\n\n', '\n', '。', '！', '？', '；', '，', ' ', ''];

function splitLong(text, size, overlap, separators = SEPARATORS) {
  if (text.length <= size) return [text];
  const [sep, ...rest] = separators;
  if (sep === '' || sep === undefined) {
    const out = [];
    for (let start = 0; start < text.length; start += Math.max(size - overlap, 1)) {
      out.push(text.slice(start, start + size));
    }
    return out;
  }
  const pieces = text.split(sep);
  if (pieces.length === 1) return splitLong(text, size, overlap, rest);
  const out = [];
  let buffer = '';
  const flush = () => { if (buffer.trim()) out.push(buffer); buffer = ''; };
  for (const piece of pieces) {
    const part = piece + sep;
    if (part.length > size) {
      flush();
      out.push(...splitLong(part, size, overlap, rest));
      continue;
    }
    if (buffer.length + part.length > size) {
      flush();
      // 带上一点前文，避免句子被切断后两个切片都不完整。
      const tail = out.length && overlap > 0 ? out[out.length - 1].slice(-overlap) : '';
      buffer = tail ? tail + part : part;
    } else {
      buffer += part;
    }
  }
  flush();
  return out;
}

export function splitDocument(text, { chunkSize = CHUNK_SIZE, overlap = CHUNK_OVERLAP, minSize = CHUNK_MIN } = {}) {
  const source = String(text ?? '').replace(/\r\n/g, '\n').trim();
  if (!source) return [];
  // 第一层：按标题分节；标题行保留在正文里，方便模型看到结构。
  const sections = [];
  let current = { heading: '', path: [], lines: [] };
  for (const line of source.split('\n')) {
    const match = HEADING_RE.exec(line);
    if (match) {
      if (current.lines.some((item) => item.trim())) sections.push(current);
      const level = match[1].length;
      const title = match[2].trim();
      const kept = current.path.slice(0, Math.max(level - 1, 0));
      kept[level - 1] = title;
      current = { heading: title, path: kept.filter(Boolean), lines: [line] };
    } else {
      current.lines.push(line);
    }
  }
  if (current.lines.some((item) => item.trim())) sections.push(current);

  const chunks = [];
  for (const section of sections) {
    const body = section.lines.join('\n').trim();
    if (!body) continue;
    for (const piece of splitLong(body, chunkSize, overlap)) {
      const value = piece.trim();
      if (!value) continue;
      chunks.push({ text: value, meta: { section: section.heading, headingPath: section.path.join(' › ') } });
    }
  }

  // 第二层：向前合并小碎片（与青藜的 ChunkMinSizeTarget 一致）。
  const merged = [];
  for (const chunk of chunks) {
    const last = merged[merged.length - 1];
    // 只在同一节里合并：跨章节合并会把「实践论」「矛盾论」揉进一片，检索反而更糊。
    if (last && last.meta.section === chunk.meta.section && last.text.length < minSize
      && last.text.length + chunk.text.length + 2 <= chunkSize) {
      last.text = last.text + '\n\n' + chunk.text;
    } else {
      merged.push({ ...chunk, meta: { ...chunk.meta } });
    }
  }
  return merged;
}

// ── 文档加载 ──────────────────────────────────────────────────────────────
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ldquo: '“', rdquo: '”', mdash: '—', hellip: '…' };
const decodeEntities = (value) => value.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (all, body) => {
  if (body[0] === '#') {
    const code = body[1].toLowerCase() === 'x' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
    return Number.isFinite(code) ? String.fromCodePoint(code) : all;
  }
  return ENTITIES[body.toLowerCase()] ?? all;
});
const htmlToText = (html) => {
  // 只保留与阅读相关的块级语义；脚本、样式整段丢弃，避免把 CSS 喂进切片。
  let value = String(html ?? '').replace(/<\s*(script|style)[\s\S]*?<\s*\/\s*\1\s*>/gi, '');
  value = value.replace(/<\s*h([1-6])\b[^>]*>([\s\S]*?)<\s*\/\s*h\1\s*>/gi,
    (_, level, body) => '\n\n' + '#'.repeat(Number(level)) + ' ' + decodeEntities(body.replace(/<[^>]+>/g, '')).trim() + '\n\n');
  value = value.replace(/<\s*li\b[^>]*>([\s\S]*?)<\s*\/\s*li\s*>/gi,
    (_, body) => '\n- ' + decodeEntities(body.replace(/<[^>]+>/g, '')).trim());
  value = value.replace(/<\s*(p|div|section|article|blockquote|tr|table|pre)\b[^>]*>/gi, '\n\n');
  value = value.replace(/<\s*br\s*\/?\s*>/gi, '\n');
  value = value.replace(/<[^>]+>/g, '');
  return decodeEntities(value)
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
};

async function loadPdf(buffer) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  // 中文 PDF 大量用 CID 字体：不带 cMap 时 pdfjs 会丢字，只留一堆警告。
  let pdfRoot = HERE;
  try { pdfRoot = path.dirname(requireFromHere.resolve('pdfjs-dist/package.json')); } catch { /* fall back to plugin root */ }
  const task = pdfjs.getDocument({
    data: new Uint8Array(buffer),
    isEvalSupported: false,
    useSystemFonts: true,
    disableFontFace: true,
    useWorkerFetch: false,
    cMapUrl: path.join(pdfRoot, 'cmaps') + path.sep,
    cMapPacked: true,
    standardFontDataUrl: path.join(pdfRoot, 'standard_fonts') + path.sep,
  });
  const doc = await task.promise;
  const parts = [];
  try {
    for (let index = 1; index <= doc.numPages; index += 1) {
      const page = await doc.getPage(index);
      const content = await page.getTextContent();
      let text = '';
      for (const item of content.items) {
        if (typeof item.str === 'string') text += item.str;
        if (item.hasEOL) text += '\n';
      }
      const body = text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
      if (body) parts.push('\n\n<!-- page ' + index + ' -->\n\n' + body);
      page.cleanup();
    }
  } finally {
    await task.destroy();
  }
  return parts.join('\n');
}

async function loadEpub(buffer) {
  const { default: JSZip } = await import('jszip');
  const zip = await JSZip.loadAsync(buffer);
  const container = await zip.file('META-INF/container.xml')?.async('string');
  const opfPath = /full-path="([^"]+)"/.exec(container || '')?.[1];
  if (!opfPath) throw fail('epub 缺少 container.xml，无法定位书脊', 'qa-load');
  const opf = await zip.file(opfPath)?.async('string');
  if (!opf) throw fail('epub 的 opf 文件读不到', 'qa-load');
  const base = path.posix.dirname(opfPath);

  const manifest = new Map();
  for (const match of opf.matchAll(/<item\b[^>]*>/g)) {
    const tag = match[0];
    const id = /id="([^"]+)"/.exec(tag)?.[1];
    const href = /href="([^"]+)"/.exec(tag)?.[1];
    const type = /media-type="([^"]+)"/.exec(tag)?.[1] || '';
    if (id && href && /html|xhtml|xml/.test(type)) manifest.set(id, href);
  }
  const spine = [...opf.matchAll(/<itemref\b[^>]*idref="([^"]+)"/g)].map((match) => match[1]);
  const ordered = spine.length ? spine : [...manifest.keys()];
  const parts = [];
  for (const id of ordered) {
    const href = manifest.get(id);
    if (!href) continue;
    const file = zip.file(path.posix.join(base, href));
    if (!file) continue;
    const body = htmlToText(await file.async('string'));
    if (body) parts.push(body);
  }
  return parts.join('\n\n');
}

async function loadDocx(buffer) {
  const { default: JSZip } = await import('jszip');
  const zip = await JSZip.loadAsync(buffer);
  const xml = await zip.file('word/document.xml')?.async('string');
  if (!xml) throw fail('docx 缺少 word/document.xml', 'qa-load');
  const paragraphs = [];
  for (const match of xml.matchAll(/<w:p\b[\s\S]*?<\/w:p>/g)) {
    const paragraph = match[0];
    const texts = [...paragraph.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g)].map((item) => decodeEntities(item[1]));
    const line = texts.join('').trim();
    if (!line) continue;
    const heading = /<w:pStyle\b[^>]*w:val="(?:Heading|heading)([1-6])"/.exec(paragraph)?.[1];
    paragraphs.push(heading ? '#'.repeat(Number(heading)) + ' ' + line : line);
  }
  return paragraphs.join('\n\n');
}

const decoder = new TextDecoder('utf-8', { fatal: false });
const decodeText = (buffer) => {
  // 先按 UTF-8 解，失败再试 GB18030（TextDecoder 支持）；都失败就宽容解码。
  try {
    const strict = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    if (!strict.includes('\uFFFD')) return strict;
  } catch { /* not utf-8 */ }
  try { return new TextDecoder('gb18030').decode(buffer); } catch { /* not gb18030 */ }
  return decoder.decode(buffer);
};

export function documentKindOf(name) {
  const ext = path.extname(String(name || '')).toLowerCase();
  if (['.txt', '.md', '.markdown', '.text', '.log'].includes(ext)) return 'text';
  if (ext === '.pdf') return 'pdf';
  if (ext === '.epub') return 'epub';
  if (ext === '.docx') return 'docx';
  return null;
}

async function loadDocument(name, buffer) {
  const kind = documentKindOf(name);
  if (!kind) throw fail('只支持 txt / md / pdf / epub / docx 文档', 'qa-load');
  if (kind === 'text') return decodeText(buffer);
  if (kind === 'pdf') return loadPdf(buffer);
  if (kind === 'epub') return loadEpub(buffer);
  return loadDocx(buffer);
}

// ── 本地 embedding（可选，默认不装）─────────────────────────────────────────
// 默认走 DashScope；这条路径需要手动装 @huggingface/transformers（约 320MB，含 onnxruntime-node）。
// 注意：本地模型和云端模型是不同向量空间，切过去必须重建知识库。
export function createLocalEmbedder({ model = QA_LOCAL_MODEL, cacheDir, host = QA_HF_HOST } = {}) {
  let pipe = null;
  let loading = null;
  let dimension = 0;
  const load = () => {
    if (pipe) return Promise.resolve(pipe);
    if (loading) return loading;
    loading = (async () => {
      let pipeline; let env;
      try {
        ({ pipeline, env } = await import('@huggingface/transformers'));
      } catch {
        throw fail('本地模型未安装（现在默认用云端 DashScope）：需要本地时先执行 '
          + 'cd ' + HERE + ' && npm install @huggingface/transformers，已装再切 MY_WORKBENCH_QA_EMBED_PROVIDER=local；'
          + '否则请保持 MY_WORKBENCH_QA_EMBED_PROVIDER=dashscope。', 'qa-local-missing');
      }
      if (cacheDir) env.cacheDir = cacheDir;
      if (host) env.remoteHost = host;
      env.allowLocalModels = true;
      const instance = await pipeline('feature-extraction', model, { dtype: 'q8' });
      pipe = instance;
      return instance;
    })().finally(() => { loading = null; });
    return loading;
  };
  return {
    provider: 'local',
    model,
    get dimension() { return dimension; },
    async warm() { await load(); },
    async embed(texts) {
      const instance = await load();
      const out = [];
      const batch = 16;
      for (let start = 0; start < texts.length; start += batch) {
        const slice = texts.slice(start, start + batch);
        // bge 系列：短文本用 cls pooling + L2 归一化；归一化后检索就是点积。
        const result = await instance(slice, { pooling: 'cls', normalize: true });
        const rows = result.tolist();
        for (const row of rows) out.push(row);
        if (!dimension && rows[0]) dimension = rows[0].length;
      }
      return out;
    },
  };
}

/**
 * OpenAI 兼容的 embedding（自建 llama.cpp/TEI、DashScope、任何 /v1/embeddings 都行）。
 * 与本地 ONNX 是**不同的向量空间**：两套模型不能混着检索，服务里按 model 记录并拦截。
 */
// DashScope 有 RPM/TPM 配额：一次性灌一本大书会被 429。批小一点、批间留间隔、429 指数退避，
// 比"失败就整篇重来"温和得多（实测 20 条/批连发会被限流，10 条/批 + 250ms 间隔能跑完）。
const QA_EMBED_BATCH = Number(process.env.MY_WORKBENCH_QA_EMBED_BATCH) || 10;
const QA_EMBED_INTERVAL = process.env.MY_WORKBENCH_QA_EMBED_INTERVAL_MS === undefined
  ? 250 : Number(process.env.MY_WORKBENCH_QA_EMBED_INTERVAL_MS);
const QA_EMBED_RETRIES = Number(process.env.MY_WORKBENCH_QA_EMBED_RETRIES) || 5;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createOpenAIEmbedder({ baseUrl, apiKey, model = 'qwen3.7-text-embedding-flash', dimensions = 0, timeoutMs = 30000 } = {}) {
  if (!baseUrl) throw fail('缺少 embedding 接口地址（MY_WORKBENCH_QA_EMBED_BASE_URL）', 'qa-embed');
  const root = baseUrl.endsWith('/') ? baseUrl : baseUrl + '/';
  const url = new URL('embeddings', root);
  let dimension = dimensions || 0;
  const call = async (inputs) => {
    const response = await fetch(url, {
      method: 'POST', signal: AbortSignal.timeout(timeoutMs),
      headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: 'Bearer ' + apiKey } : {}) },
      body: JSON.stringify({ model, input: inputs, encoding_format: 'float', ...(dimensions ? { dimensions } : {}) }),
    });
    if (!response.ok) {
      let detail = '';
      try { detail = (await response.text()).slice(0, 160); } catch { /* unreadable */ }
      const error = fail('embedding 接口返回 HTTP ' + response.status + (detail ? '：' + detail : ''), 'qa-embed');
      error.upstreamStatus = response.status;
      const retryAfter = Number(response.headers?.get?.('retry-after'));
      if (Number.isFinite(retryAfter) && retryAfter > 0) error.retryAfterSeconds = retryAfter;
      throw error;
    }
    const data = await response.json();
    const rows = [...(data?.data || [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((item) => item.embedding);
    if (rows.length !== inputs.length) throw fail('embedding 接口返回条数不对（' + rows.length + '/' + inputs.length + '）', 'qa-embed');
    if (rows[0]?.length) dimension = dimension || rows[0].length;
    return rows;
  };
  return {
    provider: 'openai',
    model,
    get dimension() { return dimension; },
    async warm() { return undefined; },
    async embed(texts) {
      const out = [];
      for (let start = 0; start < texts.length; start += QA_EMBED_BATCH) {
        const slice = texts.slice(start, start + QA_EMBED_BATCH);
        let attempt = 0;
        for (;;) {
          try { out.push(...(await call(slice))); break; }
          catch (error) {
            const status = error?.upstreamStatus || 0;
            const retryable = status === 429 || (status >= 500 && status < 600);
            if (!retryable || attempt >= QA_EMBED_RETRIES) throw error;
            attempt += 1;
            const wait = (error.retryAfterSeconds ? error.retryAfterSeconds * 1000 : Math.min(1000 * 2 ** (attempt - 1), 15000));
            await sleep(wait + Math.floor(Math.random() * 250));
          }
        }
        if (QA_EMBED_INTERVAL > 0 && start + QA_EMBED_BATCH < texts.length) await sleep(QA_EMBED_INTERVAL);
      }
      return out;
    },
  };
}

const envNumber = (value) => { const parsed = Number(value); return Number.isFinite(parsed) && parsed > 0 ? parsed : 0; };

// 默认本地；设了 MY_WORKBENCH_QA_EMBED_BASE_URL 就改用 OpenAI 兼容端点。
export function createDefaultEmbedder(rootDir, { apiKey = '' } = {}) {
  if (QA_EMBED_PROVIDER === 'local') return createLocalEmbedder({ cacheDir: path.join(rootDir, 'models') });
  // key 的优先级：显式传入（DSH 凭据）> 环境变量 > 插件目录里的 embed.key 文件。
  const fromFile = () => {
    try { return readFileSync(path.join(rootDir, 'embed.key'), 'utf8').trim(); } catch { return ''; }
  };
  const key = apiKey || process.env.MY_WORKBENCH_QA_EMBED_API_KEY || fromFile();
  if (!key) {
    throw fail('没有 DashScope API key：设置 DSH 凭据 DASHSCOPE_RAG_API_KEY、环境变量 MY_WORKBENCH_QA_EMBED_API_KEY，'
      + '或把 key 写进 ' + path.join(rootDir, 'embed.key') + '；也可以 MY_WORKBENCH_QA_EMBED_PROVIDER=local 用本地模型。', 'missing-key');
  }
  return createOpenAIEmbedder({
    baseUrl: QA_EMBED_BASE_URL,
    apiKey: key,
    model: QA_EMBED_MODEL,
    dimensions: QA_EMBED_DIM,
  });
}

/** DashScope qwen3-rerank：一次请求把候选片段按与问题的相关性重排。 */
export function createDashScopeReranker({ apiKey, url = QA_RERANK_URL, model = QA_RERANK_MODEL, timeoutMs = 20000 } = {}) {
  return {
    provider: 'dashscope', model,
    async rerank(query, documents, { topN } = {}) {
      const response = await fetch(url, {
        method: 'POST', signal: AbortSignal.timeout(timeoutMs),
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
        body: JSON.stringify({
          model,
          input: { query, documents },
          parameters: { return_documents: false, top_n: Math.max(1, Math.min(topN || documents.length, documents.length)) },
        }),
      });
      if (!response.ok) {
        let detail = '';
        try { detail = (await response.text()).slice(0, 160); } catch { /* unreadable */ }
        throw fail('重排接口返回 HTTP ' + response.status + (detail ? '：' + detail : ''), 'qa-rerank');
      }
      const data = await response.json();
      const rows = data?.output?.results;
      if (!Array.isArray(rows) || !rows.length) throw fail('重排接口没有返回结果', 'qa-rerank');
      return rows
        .map((row) => ({ index: Number(row.index), score: Number(row.relevance_score) || 0 }))
        .filter((row) => Number.isInteger(row.index) && row.index >= 0)
        .sort((a, b) => b.score - a.score);
    },
  };
}

// ── 服务 ──────────────────────────────────────────────────────────────────
export function createQaService({
  rootDir = process.env.MY_WORKBENCH_QA_DIR || DEFAULT_ROOT,
  credentials,
  embedder = null,
  embedKey = '',
  rerankKey = '',
  reranker,
  strata = {},
} = {}) {
  const dbPath = path.join(rootDir, 'qa.db');
  let db = null;
  let embedderInstance = null;
  const embedderOf = () => embedder || (embedderInstance ??= createDefaultEmbedder(rootDir, { apiKey: embedKey }));
  let rerankerInstance = reranker;
  const rerankerOf = () => {
    if (RERANK_OFF || reranker === null) return null;
    if (reranker) return reranker;
    if (!rerankKey) return null;
    rerankerInstance ??= createDashScopeReranker({ apiKey: rerankKey });
    return rerankerInstance;
  };
  const open = async () => {
    if (db) return db;
    await mkdir(rootDir, { recursive: true });
    const database = new DatabaseSync(dbPath);
    database.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS banks (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS docs (
        id TEXT PRIMARY KEY, bank_id TEXT NOT NULL REFERENCES banks(id) ON DELETE CASCADE,
        name TEXT NOT NULL, kind TEXT NOT NULL, bytes INTEGER NOT NULL DEFAULT 0,
        chars INTEGER NOT NULL DEFAULT 0, chunks INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chunks (
        id TEXT PRIMARY KEY, doc_id TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
        bank_id TEXT NOT NULL REFERENCES banks(id) ON DELETE CASCADE,
        ord INTEGER NOT NULL, text TEXT NOT NULL, meta TEXT NOT NULL DEFAULT '{}', vec BLOB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS chunks_bank ON chunks(bank_id);
      CREATE INDEX IF NOT EXISTS docs_bank ON docs(bank_id);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS turns (
        id TEXT PRIMARY KEY, bank_id TEXT NOT NULL REFERENCES banks(id) ON DELETE CASCADE,
        question TEXT NOT NULL, answer TEXT NOT NULL, sources TEXT NOT NULL DEFAULT '[]',
        model TEXT, reranked INTEGER NOT NULL DEFAULT 0, candidates INTEGER NOT NULL DEFAULT 0,
        rerank_ms INTEGER NOT NULL DEFAULT 0, latency_ms INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS turns_bank ON turns(bank_id, created_at);
    `);
    db = database;
    return db;
  };

  // 同一进程里 embedding 是 CPU 密集型，串行排队；两个文件同时灌库只会互相拖慢。
  let queue = Promise.resolve();
  const serialize = (task) => {
    const next = queue.then(task, task);
    queue = next.catch(() => {});
    return next;
  };

  // 向量空间身份：模型一换，旧向量就和查询向量不可比，必须拦住而不是算出垃圾相似度。
  const readMeta = (database, key) => database.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value ?? null;
  const writeMeta = (database, key, value) => database
    .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value));
  const identityOf = (active) => (active.provider || 'local') + '::' + active.model;
  const assertSameSpace = (database, active) => {
    const stored = readMeta(database, 'embedder.model');
    const current = identityOf(active);
    if (!stored || stored === current) return;
    const total = database.prepare('SELECT COUNT(*) AS n FROM chunks').get().n;
    if (total > 0) {
      throw fail('当前 embedding 与库里已有向量不是一个模型（库内 ' + stored + '，现在 ' + current + '）：'
        + '换模型后旧向量不可比，请重建知识库（删库重灌）或改回原模型。', 'qa-embed-mismatch');
    }
  };

  const bankRow = (database, id) => database.prepare('SELECT * FROM banks WHERE id = ?').get(id);
  const bankView = (row) => row && {
    id: row.id, name: row.name, description: row.description,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
  const docView = (row) => row && {
    id: row.id, bankId: row.bank_id, name: row.name, kind: row.kind, bytes: row.bytes,
    chars: row.chars, chunks: row.chunks, status: row.status, error: row.error || null,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
  const requireBank = (database, id) => {
    const row = bankRow(database, String(id || ''));
    if (!row) throw fail('知识库不存在，可能已被删除', 'not-found');
    return row;
  };
  const stats = (database, bankId) => {
    const row = database.prepare("SELECT COUNT(*) AS docs, COALESCE(SUM(chunks),0) AS chunks, COALESCE(SUM(chars),0) AS chars FROM docs WHERE bank_id = ? AND status = 'ready'").get(bankId);
    return { docs: row.docs, chunks: row.chunks, chars: row.chars };
  };

  return {
    model: () => { try { return embedderOf().model; } catch { return QA_EMBED_PROVIDER === 'local' ? QA_LOCAL_MODEL : QA_EMBED_MODEL; } },
    embedding: () => {
      try {
        const active = embedderOf();
        return { provider: active.provider || 'local', model: active.model, dimension: active.dimension || (active.provider === 'openai' ? QA_EMBED_DIM : 0) };
      } catch { return { provider: QA_EMBED_PROVIDER, model: QA_EMBED_MODEL, dimension: QA_EMBED_DIM, missingKey: true }; }
    },

    async warm() { await open(); await embedderOf().warm(); return { model: embedderOf().model, root: rootDir }; },

    async listBanks() {
      const database = await open();
      const rows = database.prepare('SELECT * FROM banks ORDER BY updated_at DESC').all();
      return rows.map((row) => ({ ...bankView(row), ...stats(database, row.id) }));
    },

    async createBank({ name, description = '' } = {}) {
      const label = clean(name, MAX_NAME);
      if (!label) throw fail('知识库需要一个名字');
      const database = await open();
      if (database.prepare('SELECT 1 FROM banks WHERE name = ?').get(label)) throw fail('同名知识库已存在', 'conflict');
      const id = 'kb_' + randomUUID().slice(0, 8);
      const stamp = nowIso();
      database.prepare('INSERT INTO banks (id, name, description, created_at, updated_at) VALUES (?,?,?,?,?)')
        .run(id, label, cleanMultiline(description, 500), stamp, stamp);
      return { ...bankView(bankRow(database, id)), docs: 0, chunks: 0, chars: 0 };
    },

    async updateBank(id, patch = {}) {
      const database = await open();
      const row = requireBank(database, id);
      const name = patch.name === undefined ? row.name : clean(patch.name, MAX_NAME);
      if (!name) throw fail('知识库名不能为空');
      if (database.prepare('SELECT 1 FROM banks WHERE name = ? AND id <> ?').get(name, row.id)) throw fail('同名知识库已存在', 'conflict');
      const description = patch.description === undefined ? row.description : cleanMultiline(patch.description, 500);
      database.prepare('UPDATE banks SET name = ?, description = ?, updated_at = ? WHERE id = ?')
        .run(name, description, nowIso(), row.id);
      return { ...bankView(bankRow(database, row.id)), ...stats(database, row.id) };
    },

    async deleteBank(id) {
      const database = await open();
      const row = requireBank(database, id);
      database.prepare('DELETE FROM banks WHERE id = ?').run(row.id);
      return { deleted: true, id: row.id };
    },

    async listDocuments(bankId) {
      const database = await open();
      const row = requireBank(database, bankId);
      const docs = database.prepare('SELECT * FROM docs WHERE bank_id = ? ORDER BY created_at DESC').all(row.id);
      return { bank: { ...bankView(row), ...stats(database, row.id) }, documents: docs.map(docView) };
    },

    async removeDocument(bankId, docId) {
      const database = await open();
      const row = requireBank(database, bankId);
      const doc = database.prepare('SELECT * FROM docs WHERE id = ? AND bank_id = ?').get(String(docId || ''), row.id);
      if (!doc) throw fail('文档不存在', 'not-found');
      database.prepare('DELETE FROM docs WHERE id = ?').run(doc.id);
      database.prepare('UPDATE banks SET updated_at = ? WHERE id = ?').run(nowIso(), row.id);
      return { deleted: true, id: doc.id };
    },

    async ingest(bankId, { name, buffer, text } = {}) {
      const database = await open();
      const bank = requireBank(database, bankId);
      const label = clean(name, 200) || '未命名文档';
      const bytes = buffer ? buffer.length : Buffer.byteLength(String(text ?? ''), 'utf8');
      if (bytes > QA_MAX_BYTES) throw fail('文档超过 ' + Math.round(QA_MAX_BYTES / 1024 / 1024) + 'MB 上限', 'bad-size');
      const docId = 'doc_' + randomUUID().slice(0, 8);
      const stamp = nowIso();
      database.prepare("INSERT INTO docs (id, bank_id, name, kind, bytes, chars, chunks, status, error, created_at, updated_at) VALUES (?,?,?,?,?,0,0,'processing',NULL,?,?)")
        .run(docId, bank.id, label, documentKindOf(label) || 'text', bytes, stamp, stamp);

      try {
        const body = buffer ? await loadDocument(label, buffer) : String(text ?? '');
        const normalized = String(body || '').trim();
        if (!normalized) throw fail('文档里没有可入库的文本（扫描版 PDF 需要先 OCR）', 'qa-empty');
        const pieces = splitDocument(normalized);
        if (!pieces.length) throw fail('文档切分后没有内容', 'qa-empty');
        const active = embedderOf();
        assertSameSpace(database, active);
        const vectors = await serialize(() => active.embed(pieces.map((piece) => piece.text)));
        if (!vectors.length || vectors.length !== pieces.length) throw fail('向量化结果不完整，请重试', 'qa-embed');
        const insert = database.prepare('INSERT INTO chunks (id, doc_id, bank_id, ord, text, meta, vec) VALUES (?,?,?,?,?,?,?)');
        database.exec('BEGIN');
        try {
          pieces.forEach((piece, index) => {
            insert.run(docId + '_' + index, docId, bank.id, index, piece.text,
              JSON.stringify({ ...piece.meta, name: label }), toBlob(vectors[index]));
          });
          database.prepare("UPDATE docs SET chars = ?, chunks = ?, status = 'ready', updated_at = ? WHERE id = ?")
            .run(normalized.length, pieces.length, nowIso(), docId);
          database.prepare('UPDATE banks SET updated_at = ? WHERE id = ?').run(nowIso(), bank.id);
          writeMeta(database, 'embedder.model', identityOf(active));
          writeMeta(database, 'embedder.dim', vectors[0].length);
          database.exec('COMMIT');
        } catch (error) {
          database.exec('ROLLBACK');
          throw error;
        }
        const doc = database.prepare('SELECT * FROM docs WHERE id = ?').get(docId);
        return { document: docView(doc), bank: { ...bankView(bankRow(database, bank.id)), ...stats(database, bank.id) } };
      } catch (error) {
        database.prepare('DELETE FROM chunks WHERE doc_id = ?').run(docId);
        database.prepare("UPDATE docs SET status = 'failed', error = ?, updated_at = ? WHERE id = ?")
          .run(String(error?.message || error).slice(0, 300), nowIso(), docId);
        throw error instanceof WorkbenchError ? error : fail(String(error?.message || error), 'qa-ingest');
      }
    },

    async history(bankId, { limit = 50 } = {}) {
      const database = await open();
      const bank = requireBank(database, bankId);
      const size = Math.min(Math.max(Number(limit) || 50, 1), 200);
      const rows = database.prepare('SELECT * FROM turns WHERE bank_id = ? ORDER BY created_at DESC LIMIT ?').all(bank.id, size);
      return {
        bank: bankView(bank),
        turns: rows.map((row) => ({
          id: row.id, question: row.question, answer: row.answer, sources: safeJson(row.sources),
          model: row.model || null, reranked: row.reranked === 1, candidates: row.candidates,
          rerankMs: row.rerank_ms, latencyMs: row.latency_ms, createdAt: row.created_at,
        })),
      };
    },

    async clearHistory(bankId) {
      const database = await open();
      const bank = requireBank(database, bankId);
      const info = database.prepare('DELETE FROM turns WHERE bank_id = ?').run(bank.id);
      return { cleared: Number(info?.changes) || 0 };
    },

    async search(bankId, query, { topK = QA_TOP_K } = {}) {
      const question = cleanMultiline(query, MAX_QUESTION);
      if (!question) throw fail('先写下要检索的问题');
      const database = await open();
      const bank = requireBank(database, bankId);
      const active = embedderOf();
      if (active.warm) await active.warm();
      const [vector] = await serialize(() => active.embed([question]));
      assertSameSpace(database, active);
      const storedDim = Number(readMeta(database, 'embedder.dim') || 0);
      if (storedDim && vector.length !== storedDim) {
        throw fail('查询向量是 ' + vector.length + ' 维、库里存的是 ' + storedDim + ' 维：embedding 模型被换过，请重建知识库。', 'qa-embed-mismatch');
      }
      const sql = "SELECT c.id, c.doc_id, c.ord, c.text, c.meta, c.vec, d.name AS doc_name FROM chunks c JOIN docs d ON d.id = c.doc_id WHERE c.bank_id = ? AND d.status = 'ready'";
      // 短碎片（旧库里的版权页、卷首）不参与检索；全是短碎片时才退回不筛。
      let rows = database.prepare(sql + " AND length(c.text) >= 60").all(bank.id);
      if (!rows.length) rows = database.prepare(sql).all(bank.id);
      let hits = rows.map((row) => ({
        id: row.id, docId: row.doc_id, ord: row.ord, text: row.text, docName: row.doc_name,
        score: dot(vector, fromBlob(row.vec)), meta: safeJson(row.meta),
      }));
      hits.sort((a, b) => b.score - a.score);
      // 向量先取一批候选（默认 24），再交给 reranker 按「问题 vs 片段」重排；重排失败退回向量顺序，
      // 不让一次 401/超时把整个提问打挂。
      const candidates = Math.max(topK * 3, QA_RERANK_CANDIDATES);
      hits = hits.slice(0, Math.min(candidates, hits.length));
      const candidateCount = hits.length;
      let reranked = false;
      let rerankMs = 0;
      const activeReranker = rerankerOf();
      if (activeReranker && hits.length > 1) {
        try {
          const startedAt = Date.now();
          const ranked = await activeReranker.rerank(question, hits.map((hit) => hit.text.slice(0, 2000)), { topN: topK });
          rerankMs = Date.now() - startedAt;
          const picked = [];
          const seen = new Set();
          for (const row of ranked) {
            const hit = hits[row.index];
            if (!hit || seen.has(row.index)) continue;
            seen.add(row.index);
            picked.push({ ...hit, vectorScore: hit.score, score: row.score, rerankScore: row.score });
          }
          if (picked.length) { hits = picked; reranked = true; }
        } catch { reranked = false; rerankMs = 0; }
      }
      return { bank: { ...bankView(bank), ...stats(database, bank.id) }, question, hits: hits.slice(0, topK), reranked, rerankMs, candidates: candidateCount };
    },

    async ask(bankId, question, { topK = QA_TOP_K, history = [] } = {}) {
      const startedAt = Date.now();
      const found = await this.search(bankId, question, { topK });
      const credential = (await credentials?.resolve?.(STRATA_KEY_REF))?.value;
      if (!credential) throw fail('未配置 DeskOne Strata API key', 'missing-key');
      const answer = await answerWithStrata({
        credential, question: found.question, hits: found.hits, history, model: strata.model, baseUrl: strata.baseUrl,
      });
      const result = {
        bank: found.bank, question: found.question,
        answer: answer.text, model: answer.model, usage: answer.usage ?? null,
        reranked: found.reranked === true, rerankMs: found.rerankMs || 0, candidates: found.candidates || found.hits.length,
        sources: found.hits.map((hit, index) => ({
          n: index + 1, docId: hit.docId, docName: hit.docName,
          section: hit.meta?.headingPath || hit.meta?.section || '',
          score: Number(hit.score.toFixed(4)),
          ...(hit.vectorScore != null ? { vectorScore: Number(hit.vectorScore.toFixed(4)) } : {}),
          excerpt: hit.text.slice(0, 260),
        })),
        latencyMs: Date.now() - startedAt,
      };
      // 落一条历史：重开页面/切库回来还能翻到之前问过什么。写失败不影响这次回答。
      try {
        const database = await open();
        const turnId = 'turn_' + randomUUID().slice(0, 8);
        database.prepare("INSERT INTO turns (id, bank_id, question, answer, sources, model, reranked, candidates, rerank_ms, latency_ms, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
          .run(turnId, result.bank.id, result.question, result.answer, JSON.stringify(result.sources),
            result.model || null, result.reranked ? 1 : 0, result.candidates, result.rerankMs, result.latencyMs, nowIso());
        database.prepare("DELETE FROM turns WHERE bank_id = ? AND id NOT IN (SELECT id FROM turns WHERE bank_id = ? ORDER BY created_at DESC LIMIT 500)")
          .run(result.bank.id, result.bank.id);
      } catch { /* history is best-effort */ }
      return result;
    },
  };
}

function answerPrompt(question, hits, history) {
  const passages = hits.map((hit, index) => {
    const where = [hit.docName, hit.meta?.headingPath || hit.meta?.section].filter(Boolean).join(' · ');
    return '[' + (index + 1) + ']（' + (where || '出处未知') + '）\n' + hit.text;
  }).join('\n\n');
  const system = [
    '你是「青藜」知识库问答助手：只依据用户提供的检索片段回答，不编造片段之外的事实。',
    '要求：',
    '1. 先用一两句话给出结论，再按逻辑分点展开；语言与用户提问一致（默认简体中文）。',
    '2. 关键论断后用 [1] [2] 标注片段编号，编号必须对应下面给出的片段。',
    '3. 片段不足以回答时，直接说明「知识库里没有找到足够的信息」，并指出还缺什么；不要用常识硬答。',
    '4. 不要复述检索过程，不要输出 JSON。',
  ].join('\n');
  const turns = [];
  for (const item of Array.isArray(history) ? history.slice(-4) : []) {
    if (!item || typeof item !== 'object') continue;
    const content = cleanMultiline(item.content, 4000);
    if (content) turns.push({ role: item.role === 'assistant' ? 'assistant' : 'user', content });
  }
  return [{ role: 'system', content: system }, ...turns, { role: 'user', content: '检索片段：\n\n' + passages + '\n\n用户问题：' + question }];
}

// Strata 里同时装着几个模型，/health 会报「当前在服务哪一个」；写死模型名会在换模型后 404
// （实测 qwen3.8-flash-next-q2_0 与 iq2_xs 不是同一个名字）。所以先问 /health，缓存 5 分钟。
const servedModels = new Map();
async function servedModel(baseUrl, credential) {
  const cacheKey = baseUrl || STRATA_BASE_URL;
  const cached = servedModels.get(cacheKey);
  if (cached && Date.now() - cached.at < 5 * 60 * 1000) return cached.model;
  try {
    const root = (baseUrl || STRATA_BASE_URL).replace(/\/v1\/?$/, '');
    const response = await fetch(new URL('/health', root), { signal: AbortSignal.timeout(5000),
      headers: credential ? { Authorization: 'Bearer ' + credential } : {} });
    const data = await response.json();
    if (typeof data?.model === 'string' && data.model.trim()) {
      servedModels.set(cacheKey, { model: data.model.trim(), at: Date.now() });
      return data.model.trim();
    }
  } catch { /* health 不可用就用配置值，下面还有 404 兜底 */ }
  return null;
}

async function answerWithStrata({ credential, question, hits, history, model, baseUrl }) {
  if (!hits.length) {
    return { text: '知识库里没有检索到相关内容。可以先往这个知识库灌入文档，或换个说法再试。', model: null, usage: null };
  }
  const root = baseUrl || STRATA_BASE_URL;
  const url = new URL('chat/completions', root.endsWith('/') ? root : root + '/');
  if (!['http:', 'https:'].includes(url.protocol) || url.hostname !== new URL(STRATA_BASE_URL).hostname) throw fail('Strata 仅允许连接预设 DeskOne 主机');
  const requested = model || process.env.MY_WORKBENCH_STRATA_MODEL || await servedModel(root, credential) || STRATA_MODEL;
  const send = (name) => fetch(url, {
    method: 'POST', signal: AbortSignal.timeout(ANSWER_TIMEOUT_MS),
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + credential },
    body: JSON.stringify({
      model: name, stream: false, temperature: 0.2, max_tokens: 2000,
      ...(QA_THINKING ? {} : { chat_template_kwargs: { enable_thinking: false } }),
      messages: answerPrompt(question, hits, history),
    }),
  });
  // 502/503/504：DeskOne 显卡刚切给图像服务、或 Strata 引擎还在加载时会出现。
  // 引擎重启大约 10–20 秒，这里退避重试两次，别把一次切换抖动直接丢给用户。
  const sendWithRetry = async (name) => {
    const base = Number(process.env.MY_WORKBENCH_QA_RETRY_MS ?? 4000);
    let attempt = 0;
    for (;;) {
      let response = null;
      let failure = null;
      try { response = await send(name); } catch (error) { failure = error; }
      // 显卡切回 Strata 要 40–50 秒：这段时间端口先 refused、再 502，都要等一等。
      const retryable = failure
        ? /ECONNREFUSED|ECONNRESET|EAI_AGAIN|fetch failed/i.test(String(failure?.message || ''))
        : [502, 503, 504].includes(response.status);
      if (!retryable || attempt >= 4) {
        if (failure) throw failure;
        return response;
      }
      attempt += 1;
      await sleep(base * attempt);
    }
  };
  let response;
  try {
    response = await sendWithRetry(requested);
    // 模型名漂移时网关回 404 model_not_found；按 /health 或错误里的「currently serving」再试一次。
    if (response.status === 404) {
      let detail = '';
      try { detail = await response.text(); } catch { /* ignore */ }
      const serving = /currently serving '([^']+)'/.exec(detail)?.[1];
      const fallback = serving || await servedModel(root, credential);
      if (fallback && fallback !== requested) {
        servedModels.set(root, { model: fallback, at: Date.now() });
        response = await sendWithRetry(fallback);
        if (response.ok) return parseAnswer(await response.json(), fallback, fallback);
      }
      throw fail('Strata 没有加载可用的模型' + (detail ? '：' + detail.slice(0, 160) : ''), 'qa-upstream');
    }
  } catch (error) {
    if (error instanceof WorkbenchError) throw error;
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      throw fail('模型超过 ' + Math.round(ANSWER_TIMEOUT_MS / 1000) + ' 秒没有返回，请重试，或把问题拆小', 'qa-timeout');
    }
    throw fail('连不上 DeskOne Strata（' + (error?.message || '网络错误') + '）：多半是 DeskOne 显卡正被图像服务占用'
      + '（Strata 没在运行），等约 3 分钟自动切回、或在 DeskOne 上 POST 8287/__gate/strata 后再试', 'qa-upstream');
  }
  if (!response.ok) {
    let detail = '';
    try {
      const raw = await response.text();
      try { detail = JSON.parse(raw)?.error?.message || JSON.parse(raw)?.message || ''; } catch { detail = raw.slice(0, 160); }
    } catch { /* body unreadable */ }
    const hint = [502, 503, 504].includes(response.status)
      ? '：DeskOne 显卡可能正被图像服务占用，或 Strata 引擎还在加载；等几秒重试，连续失败就先停掉图像任务'
      : '';
    throw fail('Strata 请求失败（HTTP ' + response.status + '）' + (detail ? '：' + detail : '') + hint, 'qa-upstream');
  }
  let data;
  try { data = await response.json(); } catch { throw fail('Strata 返回的不是 JSON：可能被网关拦截', 'qa-upstream'); }
  return parseAnswer(data, requested);
}

function parseAnswer(data, requested, served) {
  const text = data?.choices?.[0]?.message?.content;
  if (typeof text !== 'string' || !text.trim()) throw fail('Strata 返回了空回答，请重试', 'qa-upstream');
  const finish = data?.choices?.[0]?.finish_reason;
  return {
    text: text.trim() + (finish === 'length' ? '\n\n（回答达到长度上限，可能还没说完）' : ''),
    model: data?.model || served || requested || STRATA_MODEL,
    usage: data?.usage ?? null,
  };
}
