import { createWorkbench, workbenchDomain, WorkbenchError } from './store.js';
import { createAiService, toggleDailyTodo, deleteDailyLine, rewriteDailyLineText } from './ai.js';
import { createAudit, createNullAudit, auditDomain } from './audit.js';
import { listDossiers, readDossier } from './dossier.js';
import { createImageService } from './comfyui.js';
import { createImageWorkflowStore, imageWorkflowsDomain } from './image-workflows.js';
import { MACBOOK_PROVIDER_LABEL, createMacbookTunnel, macbookBase, macbookFetch, macbookRegistry } from './macbook.js';
import { createImageGallery, createNullGallery, imageGalleryDomain } from './gallery.js';
import { createQaService, QA_MAX_BYTES } from './qa.js';
import { createDayone, DayoneError } from './dayone.js';
import { readMedia } from './dayone-media.js';
import { createReading } from './reading.js';
import { createSessionTools } from './session-tools.js';
import { createExamService, examDomain } from './exam.js';
import { apply as applyWiki } from './wiki/index.js';
import { createActivity } from './wiki/activity.mjs';
import { createConversationActivity, recordConversationNote } from './conversation-activity.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const PLUGIN_ROOT = path.dirname(fileURLToPath(import.meta.url));

// 宿主构建号：前端拿它比对，能立刻看出「后端没重载」。每次改宿主代码就加一。
export const BUILD = 'b85';
// 协议号：接口契约变化才 +1；纯前端改动不必动它。
export const PROTOCOL = 18;
export const inject = ['webServer', 'connection', 'storageDomain', 'credentials', 'tools', 'attachments', 'agents'];
const ROUTE = '/my-workbench/api';
const QA_UPLOAD_ROUTE = '/my-workbench/qa/upload';
const MAX_BYTES = 110000;
// AI 审计可以整机关掉；保留天数与条数上限也可以从这里调（默认 90 天 / 2 万条）。
const AUDIT_OFF = String(process.env.MY_WORKBENCH_AUDIT ?? '').trim().toLowerCase() === 'off';
const envNumber = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};
const json = (res, status, value) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(value));
};
const errorStatus = (error) => error?.code === 'conflict' ? 409
  : error?.code === 'not-found' || error?.code === 'missing-key' || error?.code === 'image-not-found' ? 404
  : error?.code === 'comfy-unavailable' ? 503
  : error?.code === 'comfy-error' || error?.code === 'qa-upstream' ? 502
  : error?.code === 'qa-timeout' || error?.code === 'qa-busy' || error?.code === 'dayone-timeout' ? 504
  : error?.code === 'dayone-missing' ? 503
  : error?.code === 'media-missing' ? 404
  : error?.code === 'media-opaque' ? 415
  : error?.code === 'dayone-error' || error?.code === 'dayone-json' || error?.code === 'dayone-large' ? 502
  : error?.code?.startsWith?.('bad-') ? 400 : 400;
const actionKeys = {
  snapshot: ['action'], backup: ['action'], trash: ['action'],
  sessionActivity: ['action', 'session'], sessionActivityPreview: ['action', 'session', 'source', 'eventId'],
  createNote: ['action', 'record'], createTask: ['action', 'record'],
  updateNote: ['action', 'id', 'revision', 'patch'], updateTask: ['action', 'id', 'revision', 'patch'],
  deleteNote: ['action', 'id', 'revision'], deleteTask: ['action', 'id', 'revision'],
  restoreNote: ['action', 'id', 'revision'], restoreTask: ['action', 'id', 'revision'],
  createProject: ['action', 'record'], updateProject: ['action', 'id', 'revision', 'patch'],
  createBranch: ['action', 'record'], updateBranch: ['action', 'id', 'revision', 'patch'],
  deleteBranch: ['action', 'id', 'revision'], restoreBranch: ['action', 'id', 'revision'],
  createEntry: ['action', 'record'], updateEntry: ['action', 'id', 'revision', 'patch'],
  deleteEntry: ['action', 'id', 'revision'], restoreEntry: ['action', 'id', 'revision'],
  aiAsk: ['action', 'question', 'nonce', 'surface', 'noteId', 'date', 'selection', 'projectId', 'branchId', 'entryId', 'label'],
  promptRewrite: ['action', 'prompt', 'target', 'thinking'],
  imageWorkflows: ['action', 'provider'], imageHealth: ['action', 'provider'],
  imageGenerate: ['action', 'provider', 'workflow', 'tier', 'prompt', 'negative'],
  imageStatus: ['action', 'provider', 'id'], imageDownload: ['action', 'provider', 'id', 'index'],
  imageHistory: ['action', 'limit'], imageHistoryDetail: ['action', 'id'], imageHistoryDelete: ['action', 'id'],
  aiLog: ['action', 'surface', 'status', 'limit'], aiLogDetail: ['action', 'id'],
  aiLogExport: ['action', 'limit'], aiLogClear: ['action'],
  toggleTodo: ['action', 'id', 'revision', 'lineIndex', 'done'],
  updateLineText: ['action', 'id', 'revision', 'lineIndex', 'text'],
  appendLine: ['action', 'id', 'revision', 'marker'],
  updateLineSchedule: ['action', 'id', 'revision', 'lineIndex', 'date', 'time'],
  deleteLine: ['action', 'id', 'revision', 'lineIndex'], aiApprove: ['action', 'nonce', 'revision'], aiCancel: ['action', 'nonce'],
  dossierIndex: ['action'], dossier: ['action', 'name'],
  reading: ['action'],
  qaBanks: ['action'], qaCreateBank: ['action', 'name', 'description'], qaUpdateBank: ['action', 'id', 'name', 'description'],
  qaDeleteBank: ['action', 'id'], qaDocs: ['action', 'id'], qaDeleteDoc: ['action', 'id', 'docId'],
  qaTextIngest: ['action', 'id', 'name', 'text'], qaAsk: ['action', 'id', 'question', 'history', 'topK'],
  qaSearch: ['action', 'id', 'question', 'topK'], qaWarm: ['action'],
  qaHistory: ['action', 'id', 'limit'], qaClearHistory: ['action', 'id'],
  // Day One 日记：全部经官方 CLI，前端只做手动操作（不自动保存、不自动同步）。
  dayoneOverview: ['action'],
  dayoneEntries: ['action', 'journalId', 'limit', 'cursor'],
  dayoneEntry: ['action', 'journalId', 'entryId'],
  dayoneCreate: ['action', 'journalId', 'body', 'tags', 'date', 'starred'],
  dayoneUpdate: ['action', 'journalId', 'entryId', 'body', 'tags', 'starred'],
  dayoneDelete: ['action', 'journalId', 'entryId'],
  dayoneSearch: ['action', 'query', 'limit'],
  dayoneOnThisDay: ['action', 'monthDay'],
  dayoneMedia: ['action', 'md5', 'thumb'],
  dayoneSync: ['action'],
  examList: ['action'], examGet: ['action', 'id'],
  examCreate: ['action', 'record'], examUpdate: ['action', 'id', 'revision', 'patch'],
  examDelete: ['action', 'id', 'revision'],
  examQuestionCreate: ['action', 'examId', 'record'], examQuestionUpdate: ['action', 'id', 'revision', 'patch'],
  examQuestionDelete: ['action', 'id', 'revision'], examQuestionReorder: ['action', 'examId', 'ids'],
  examAttemptStart: ['action', 'examId'], examAttemptGet: ['action', 'id'],
  examAttemptSave: ['action', 'id', 'revision', 'patch'], examAttemptSubmit: ['action', 'id', 'revision', 'patch'],
};
const readJson = async (req) => {
  if (req.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') throw new WorkbenchError('bad-content-type', '需要 JSON 请求');
  let text = '';
  for await (const chunk of req) {
    text += chunk.toString('utf8');
    if (Buffer.byteLength(text) > MAX_BYTES) throw new WorkbenchError('bad-size', '请求过大');
  }
  let result;
  try { result = JSON.parse(text); } catch { throw new WorkbenchError('bad-json', 'JSON 无效'); }
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new WorkbenchError('bad-json', '请求必须为对象');
  return result;
};

export function apply(ctx, config = {}) {
  // Keep the old Wiki API, tool names and service in the Workbench lifecycle.
  const wiki = config.wiki === false ? null : applyWiki(ctx, config.wiki);
  const workbenchActivity = createActivity(config.activityRoot ?? path.resolve(PLUGIN_ROOT, '../my-workbench-data'), { defaultSource: 'note' });
  const conversationActivity = createConversationActivity({ workbench: workbenchActivity, wiki,
    descendants: id => ctx.get?.('subagents')?.listDescendants(id),
  });
  // Open asynchronously; the route awaits readiness, and the domain closes with this plugin.
  let closed = false;
  const ready = ctx.storageDomain.open(workbenchDomain).then(async (domain) => {
    if (closed) { await domain.close(); throw new Error('工作台已关闭'); }
    return { domain, store: createWorkbench(domain) };
  });
  // 图库是独立域：打不开就降级为空图库，出图本身照常。
  const galleryReady = ctx.storageDomain.open(imageGalleryDomain).then(async (domain) => {
    if (closed) { await domain.close(); throw new Error('工作台已关闭'); }
    return { domain, gallery: createImageGallery(domain, {
      days: envNumber('MY_WORKBENCH_IMAGES_DAYS', 180),
      max: envNumber('MY_WORKBENCH_IMAGES_MAX', 5000),
      onError: (error) => { try { ctx.logger?.warn?.('my-workbench: gallery write failed: %s', error?.message || String(error)); } catch { /* never propagate */ } },
    }) };
  }).catch((error) => {
    try { ctx.logger?.warn?.('my-workbench: gallery storage unavailable: %s', error?.message || String(error)); } catch { /* ignore */ }
    return { domain: null, gallery: createNullGallery(error?.message ? `图库存储不可用：${error.message}` : '图库存储不可用') };
  });
  const imageWorkflowsReady = ctx.storageDomain.open(imageWorkflowsDomain).then(async (domain) => {
    if (closed) { await domain.close(); return null; }
    return { domain, store: createImageWorkflowStore(domain) };
  }).catch((error) => {
    try { ctx.logger?.warn?.('my-workbench: workflow storage unavailable: %s', error?.message || String(error)); } catch { /* ignore */ }
    return null;
  });
  // 考试独立域：题目 + 每次作答（含题目快照）一条一条存，不把长文本塞进主文档。
  const examReady = ctx.storageDomain.open(examDomain).then(async (domain) => {
    if (closed) { await domain.close(); throw new Error('工作台已关闭'); }
    return { domain, exam: createExamService(domain) };
  });
  // Register the disposer synchronously; close awaits an in-flight domain open.
  // 审计域是独立单元：它开不起来（或整机被关掉）时降级为空实现，工作台照常用。
  const auditReady = AUDIT_OFF
    ? Promise.resolve({ domain: null, audit: createNullAudit('已关闭（MY_WORKBENCH_AUDIT=off）') })
    : ctx.storageDomain.open(auditDomain).then(async (domain) => {
      if (closed) { await domain.close(); throw new Error('工作台已关闭'); }
      return { domain, audit: createAudit(domain, {
        days: envNumber('MY_WORKBENCH_AUDIT_DAYS', 90),
        max: envNumber('MY_WORKBENCH_AUDIT_MAX', 20000),
        onError: (error) => { try { ctx.logger?.warn?.('my-workbench: audit write failed: %s', error?.message || String(error)); } catch { /* never propagate */ } },
      }) };
    }).catch((error) => {
      try { ctx.logger?.warn?.('my-workbench: audit storage unavailable: %s', error?.message || String(error)); } catch { /* ignore */ }
      return { domain: null, audit: createNullAudit(error?.message ? `审计存储不可用：${error.message}` : '审计存储不可用') };
    });
  ctx.effect(() => async () => {
    closed = true;
    const value = await ready.catch(() => null);
    if (value) await value.domain.close();
    const log = await auditReady.catch(() => null);
    if (log?.domain) await log.domain.close();
    const gallery = await galleryReady.catch(() => null);
    if (gallery?.domain) await gallery.domain.close();
    const imageWorkflows = await imageWorkflowsReady;
    if (imageWorkflows) await imageWorkflows.domain.close();
    const exams = await examReady.catch(() => null);
    if (exams?.domain) await exams.domain.close();
  }, 'my-workbench: storage');
  let service;
  // 问答（青藜）：SQLite + 本机 ONNX embedding，第一次用到才开库；模型首次加载较慢，
  // 所以不在插件启动时预热，避免拖慢 dsh 启动。
  let qa = null;
  // 问答的 embedding / rerank 都走 DashScope（与 Hindsight 记忆库同一个 qwen3.7 embedding，1024 维）。
  // key 优先级：DSH 凭据 DASHSCOPE_RAG_API_KEY > 环境变量 > 插件目录 .runtime/qa/embed.key。
  const qaOf = async () => {
    if (!qa) {
      let ragKey = '';
      try { ragKey = (await ctx.credentials.resolve('DASHSCOPE_RAG_API_KEY'))?.value || ''; } catch { /* 没配就退到文件/env */ }
      qa = createQaService({ credentials: ctx.credentials, embedKey: ragKey, rerankKey: ragKey });
    }
    return qa;
  };
  // Day One（日记页）：不占存储域，构造即可用；CLI 路径可用 MY_WORKBENCH_DAYONE 覆盖。
  const dayone = createDayone();
  // 阅读时长（只读）：从「我的书架」的 reading-time 目录取，书架是唯一写入方。
  const reading = createReading();
  // 图像服务按后端装配，第一次用到时才建；图库就绪是异步的，所以这里保持引用、按需注入。
  // 后端键：'local' / 'macbook'。图库与收尾按这个键隔离，别把两端记录混淆。
  const imageKeyOf = (provider) => (provider === MACBOOK_PROVIDER_LABEL ? MACBOOK_PROVIDER_LABEL : 'local');
  // 笔记本在 Wi-Fi 上，直连会成批丢 SYN：插件自己维持一条 SSH 本地转发，宿主退出时一起收掉。
  const macbookTunnel = createMacbookTunnel({
    onWarn: (message, error) => { try { ctx.logger?.warn?.('my-workbench: %s %s', message, error?.message || ''); } catch { /* ignore */ } },
  });
  ctx.effect(() => () => macbookTunnel.dispose(), 'my-workbench: macbook tunnel');
  // 联网与构造分开：装配服务不等于要连后端。只把隧道塞进 fetch 通道，
  // 这样查本机缓存的图片、读注册表默认值、执行参数校验都不会去拉 SSH。
  const macbookFetchViaTunnel = async (url, options) => {
    await macbookTunnel.ensure().catch(() => false);
    return macbookFetch(url, options);
  };
  const images = new Map();
  const imageService = async (provider) => {
    const key = imageKeyOf(provider);
    if (!images.has(key)) {
      const gallery = await galleryReady.catch(() => ({ gallery: createNullGallery('图库尚未就绪') }));
      const getCustomWorkflows = async () => (await imageWorkflowsReady)?.store.list(key) ?? [];
      // 两端共用出图逻辑，注册表和自定义工作流皆按后端隔离。
      const common = { gallery: gallery.gallery, attachments: ctx.attachments, getCustomWorkflows };
      images.set(key, key === MACBOOK_PROVIDER_LABEL
        ? createImageService({ ...common, base: macbookBase(), registry: macbookRegistry, providerLabel: MACBOOK_PROVIDER_LABEL,
          fetchImpl: macbookFetchViaTunnel })
        : createImageService(common));
    }
    return images.get(key);
  };

  ctx.effect(() => ctx.tools.register({
    name: 'workbench_note_create',
    description: 'Save an independent Markdown note to 我的工作台 → 笔记 — the personal side: things about the user (my work, projects, plans, todos, timelines, reflections). For reusable, impersonal knowledge use 东宫 Wiki (workbench_wiki_write), not this. Use only when the user explicitly asks to write a note there. This does not write to Daily, tasks or 东宫 Wiki. Same title and body is safe to retry; conflicting content is not overwritten. Link a note to the user as [标题](workbench-note:note/<id>) — clicking opens it in the right sidebar.',
    parameters: { type: 'object', properties: {
      title: { type: 'string', minLength: 1, maxLength: 200 },
      body: { type: 'string', minLength: 1, maxLength: 100000, description: 'Full Markdown body.' },
    }, required: ['title', 'body'], additionalProperties: false },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, id: { type: 'string' }, title: { type: 'string' }, revision: { type: 'number' }, chars: { type: 'number' } }, required: ['ok', 'id', 'title', 'revision', 'chars'], additionalProperties: false },
      render(_args, result) { return [{ type: 'text', text: JSON.stringify(result) }]; },
    },
    async execute({ title, body } = {}, exec) {
      if (typeof title !== 'string' || !title.trim() || title.length > 200) throw new WorkbenchError('bad-title', '请输入不超过 200 字的笔记标题');
      if (typeof body !== 'string' || !body.trim() || body.length > 100000) throw new WorkbenchError('bad-body', '请输入不超过 10 万字的 Markdown 正文');
      const { store } = await ready;
      let created = false;
      const record = await store.createNote({ kind: 'note', title, body }, { reuseIdenticalTitle: true, onCreated: () => { created = true; } });
      const saved = store.getNote(record.id);
      if (saved.kind !== 'note' || saved.body !== body) throw new WorkbenchError('conflict', '笔记保存后已发生变化，请到工作台核对');
      if (created) await recordConversationNote(workbenchActivity, exec, 'created', saved, { preview: body });
      return { ok: true, id: saved.id, title: saved.title, revision: saved.revision, chars: saved.body.length };
    },
  }), 'my-workbench: conversation note creation');

  ctx.effect(() => ctx.webServer.register({ kind: 'exact', auth: 'required', path: ROUTE, async handler(req, res, peer) {
    // dsh 0.2.3：路由准入由 webServer 统一完成（auth: 'required'），handler 末尾参数即准入后的 Peer。
    // 不再自己调 connection.admit(req)：它现在要读 connection.authentication，未显式 inject 会抛错，
    // 而 webServer 会把 handler 异常统一变成「400 空响应」，前端 res.json() 于是报解析失败。
    // API bearer 建出来的 Peer 声明 interactions: 'none'，只有工作台浏览器（answer）能操作。
    if (peer?.interactions !== 'answer') { json(res, 403, { ok: false, error: '仅限工作台浏览器操作' }); return; }
    const origin = req.headers.origin;
    let sameOrigin = false;
    try { const parsed = new URL(origin); sameOrigin = ['http:', 'https:'].includes(parsed.protocol) && parsed.host === req.headers.host; } catch { /* non-browser or malformed */ }
    if (!sameOrigin || req.headers['sec-fetch-site'] === 'cross-site' || req.headers['x-requested-with'] !== 'my-workbench') {
      json(res, 403, { ok: false, error: '需要同源工作台访问' }); return;
    }
    if (req.method !== 'POST') { json(res, 405, { ok: false, error: '仅支持 POST' }); return; }
    let action = 'unknown';
    try {
      const input = await readJson(req);
      action = String(input.action ?? 'unknown');
      // The browser interaction flag alone also admits scoped peers; these private previews are owner-only.
      if ((action === 'sessionActivity' || action === 'sessionActivityPreview') && peer.principal?.kind !== 'owner') {
        json(res, 403, { ok: false, error: '仅工作台所有者可查看会话记录' }); return;
      }
      // 前端比宿主新时，多出来的字段会落在这里：明确说是版本不一致，别只回「参数无效」。
      const allowed = actionKeys[input.action];
      const unknown = Array.isArray(allowed) ? Object.keys(input).filter((key) => !allowed.includes(key)) : [];
      if (!Array.isArray(allowed) || unknown.length) {
        throw new WorkbenchError('bad-action', unknown.length
          ? `操作参数无效：服务端不认识这些字段（${unknown.join('、')}）。多半是插件没重载——重启 dsh web 后再刷新页面。`
          : '操作参数无效');
      }
      if (action === 'sessionActivity' || action === 'sessionActivityPreview') {
        const result = action === 'sessionActivity' ? await conversationActivity.list(input.session)
          : await conversationActivity.preview(input.session, input.source, input.eventId);
        json(res, 200, { ok: true, result }); return;
      }
      const providerOf = (value) => (value?.provider === MACBOOK_PROVIDER_LABEL ? MACBOOK_PROVIDER_LABEL : 'local');
      const { store } = await ready;
      const { audit } = await auditReady;
      service ??= createAiService({ workbench: store, credentials: ctx.credentials, audit });
      let result;
      switch (input.action) {
        case 'snapshot': result = { ...store.snapshot(), build: BUILD, protocol: PROTOCOL,
          reading: await reading.snapshot(),
          audit: { enabled: audit.enabled === true, retentionDays: audit.retentionDays ?? 0, maxRecords: audit.maxRecords ?? 0 } }; break;
        // 日历在面板开着时也要能刷新阅读时长：单独一个轻量 action，不重拉整份快照。
        case 'reading': result = await reading.snapshot(); break;
        case 'backup': result = { ...store.backup(), ...(await examReady).exam.backup() }; break;
        case 'trash': result = store.trash(); break;
        case 'createNote': result = await store.createNote(input.record); break;
        case 'updateNote': result = await store.updateNote(input.id, input.revision, input.patch); break;
        case 'deleteNote': result = await store.deleteNote(input.id, input.revision); break;
        case 'restoreNote': result = await store.restoreNote(input.id, input.revision); break;
        case 'createTask': result = await store.createTask(input.record); break;
        case 'updateTask': result = await store.updateTask(input.id, input.revision, input.patch); break;
        case 'deleteTask': result = await store.deleteTask(input.id, input.revision); break;
        case 'restoreTask': result = await store.restoreTask(input.id, input.revision); break;
        case 'createProject': result = await store.createProject(input.record); break;
        case 'updateProject': result = await store.updateProject(input.id, input.revision, input.patch); break;
        case 'createBranch': result = await store.createBranch(input.record); break;
        case 'updateBranch': result = await store.updateBranch(input.id, input.revision, input.patch); break;
        case 'deleteBranch': result = await store.deleteBranch(input.id, input.revision); break;
        case 'restoreBranch': result = await store.restoreBranch(input.id, input.revision); break;
        case 'createEntry': result = await store.createEntry(input.record); break;
        case 'updateEntry': result = await store.updateEntry(input.id, input.revision, input.patch); break;
        case 'deleteEntry': result = await store.deleteEntry(input.id, input.revision); break;
        case 'restoreEntry': result = await store.restoreEntry(input.id, input.revision); break;
        case 'promptRewrite': result = await service.rewritePrompt(input.prompt, input.target, { thinking: input.thinking === true }); break;
        case 'imageWorkflows': result = await (await imageService(providerOf(input))).workflows(); break;
        case 'imageHealth': result = await (await imageService(providerOf(input))).health(); break;
        case 'imageGenerate': {
          result = await (await imageService(providerOf(input))).submit({ workflow: input.workflow, tier: input.tier, prompt: input.prompt, negative: input.negative });
          break;
        }
        case 'imageHistory': {
          result = await (await imageService()).history({ limit: input.limit });
          // 图库两端共用：MacBook 那端的 queued 记录也要有人收尾，否则会一直「排队中」。
          // 每个适配器只碰自己 provider 的记录；这里连服务获取一起放到后台，绝不阻塞本次列表
          // （MacBook 那条会按需拉 SSH，笔记本休眠时能等好几秒）。
          for (const other of [MACBOOK_PROVIDER_LABEL]) {
            imageService(other).then((service) => service.settle()).catch(() => {});
          }
          break;
        }
        case 'imageHistoryDetail': result = (await imageService()).historyItem(input.id); break;
        case 'imageHistoryDelete': result = await (await imageService()).forget(input.id); break;
        case 'imageStatus': result = await (await imageService(providerOf(input))).status(input.id); break;
        case 'imageDownload': {
          const image = await (await imageService(providerOf(input))).image(input.id, input.index);
          result = { contentType: image.contentType, base64: image.bytes.toString('base64') };
          break;
        }
        case 'aiAsk': result = await service.ask(input.question, input.nonce, { surface: input.surface, noteId: input.noteId, date: input.date, selection: input.selection, projectId: input.projectId, branchId: input.branchId, entryId: input.entryId, label: input.label }); break;
        case 'aiApprove': result = await service.approve(input.nonce, input.revision); break;
        case 'aiCancel': result = await service.cancel(input.nonce); break;
        case 'aiLog': result = { enabled: audit.enabled === true, stats: audit.stats(),
          turns: audit.list({ surface: input.surface, status: input.status, limit: input.limit }) }; break;
        case 'aiLogDetail': result = audit.detail(input.id); break;
        case 'aiLogExport': result = audit.exportJsonl(input.limit); break;
        case 'aiLogClear': result = await audit.clear(); break;
        case 'deleteLine': {
          const note = store.snapshot().notes.find((item) => !item.deletedAt && item.id === input.id);
          if (!note) throw new WorkbenchError('not-found', '笔记不存在');
          result = await store.updateNote(note.id, input.revision, { body: deleteDailyLine(note.body, input.lineIndex) });
          break;
        }
        case 'toggleTodo': {
          const note = store.snapshot().notes.find((item) => !item.deletedAt && item.id === input.id);
          if (!note) throw new WorkbenchError('not-found', '笔记不存在');
          result = await store.updateNote(note.id, input.revision, { body: toggleDailyTodo(note.body, input.lineIndex, input.done === true) });
          break;
        }
        // 手动改一行（Daily 直接编辑）：只重写这一行，其余字节原样保留。
        case 'updateLineText': {
          const note = store.snapshot().notes.find((item) => !item.deletedAt && item.id === input.id);
          if (!note) throw new WorkbenchError('not-found', '笔记不存在');
          result = await store.updateNote(note.id, input.revision, { body: rewriteDailyLineText(note.body, input.lineIndex, input.text) });
          break;
        }
        // 手动加一行空待办：先落盘再让前端接着编辑，回车即可继续写下一行。
        case 'appendLine': {
          const note = store.snapshot().notes.find((item) => !item.deletedAt && item.id === input.id);
          if (!note) throw new WorkbenchError('not-found', '笔记不存在');
          const marker = input.marker === 'info' ? '- [i]' : '- [ ]';
          const eol = /\r\n/.test(note.body) ? '\r\n' : '\n';
          const body = !note.body.trim() ? `${marker} `
            : note.body.endsWith('\n') ? `${note.body}${marker} ` : `${note.body}${eol}${marker} `;
          const updated = await store.updateNote(note.id, input.revision, { body });
          result = { ...updated, lineIndex: updated.body.split(/\r\n|\n|\r/).length - 1 };
          break;
        }
        case 'updateLineSchedule': {
          const note = store.snapshot().notes.find((item) => !item.deletedAt && item.id === input.id);
          if (!note) throw new WorkbenchError('not-found', '笔记不存在');
          if (!Number.isInteger(input.lineIndex) || input.lineIndex < 0) throw new WorkbenchError('bad-line', '行号无效');
          const date = typeof input.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.date) ? input.date : '';
          const time = input.time == null || input.time === '' ? '' : String(input.time);
          if (!date && !time) throw new WorkbenchError('bad-schedule', '请至少选择日期或时间');
          if (time && !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new WorkbenchError('bad-schedule', '时间格式无效');
          const parts = note.body.split(/(\r\n|\n|\r)/);
          const current = parts[input.lineIndex * 2];
          if (typeof current !== 'string') throw new WorkbenchError('bad-line', '行号无效');
          let next = current;
          if (date) {
            const re = /(?<!~)\[\[(\d{4}-\d{2}-\d{2})\]\]/g; let replaced = false;
            next = next.replace(re, (whole, old) => {
              if (old < new Date().toLocaleDateString('sv-SE', { timeZone:'Asia/Shanghai' })) return '~~' + whole + '~~';
              if (!replaced) { replaced = true; return '[[' + date + ']]'; } return whole;
            });
            if (!replaced && !next.includes('[[' + date + ']]')) next += ' [[' + date + ']]';
          }
          if (time) { const tm = /(?<!\d)(?:[01]\d|2[0-3]):[0-5]\d(?!\d)/; next = tm.test(next) ? next.replace(tm, time) : next.replace(/^(\s*(?:-\s*\[[ xXiI]\]\s*)?)/, '$1' + time + ' '); }
          parts[input.lineIndex * 2] = next;
          result = await store.updateNote(note.id, input.revision, { body: parts.join('') });
          break;
        }
        case 'qaBanks': result = { banks: await (await qaOf()).listBanks(), embedding: (await qaOf()).embedding() }; break;
        case 'qaCreateBank': result = await (await qaOf()).createBank({ name: input.name, description: input.description }); break;
        case 'qaUpdateBank': result = await (await qaOf()).updateBank(input.id, { name: input.name, description: input.description }); break;
        case 'qaDeleteBank': result = await (await qaOf()).deleteBank(input.id); break;
        case 'qaDocs': result = await (await qaOf()).listDocuments(input.id); break;
        case 'qaDeleteDoc': result = await (await qaOf()).removeDocument(input.id, input.docId); break;
        case 'qaTextIngest': result = await (await qaOf()).ingest(input.id, { name: input.name, text: input.text }); break;
        case 'qaAsk': {
          // 问答也进 AI 记录（surface=qa）：日志页能按「问答」筛出来，回答正文一起留。
          const turnId = randomUUID();
          const base = { ts: new Date().toISOString(), surface: 'qa', question: input.question };
          await audit.begin({ id: turnId, ...base }).catch(() => {});
          try {
            result = await (await qaOf()).ask(input.id, input.question, { history: input.history, topK: input.topK });
            await audit.finish(turnId, {
              status: 'answered', action: 'answer', latencyMs: result.latencyMs, model: result.model,
              answer: result.answer, context: { label: result.bank?.name ?? null },
            }).catch(() => {});
          } catch (error) {
            await audit.fail(turnId, error, base).catch(() => {});
            throw error;
          }
          break;
        }
        case 'qaSearch': result = await (await qaOf()).search(input.id, input.question, { topK: input.topK }); break;
        case 'qaWarm': result = await (await qaOf()).warm(); break;
        case 'qaHistory': result = await (await qaOf()).history(input.id, { limit: input.limit }); break;
        case 'qaClearHistory': result = await (await qaOf()).clearHistory(input.id); break;
        case 'dossierIndex': result = await listDossiers(); break;
        case 'dossier': result = await readDossier(input.name); break;
        // Day One 日记：读走本地库（快、离线可用），写/删先入 outbox，同步由用户手动触发。
        case 'dayoneOverview': result = await dayone.overview(); break;
        case 'dayoneEntries': result = await dayone.entries({ journalId: input.journalId, limit: input.limit, cursor: input.cursor }); break;
        case 'dayoneEntry': result = await dayone.entry({ journalId: input.journalId, entryId: input.entryId }); break;
        case 'dayoneCreate': result = await dayone.create({ journalId: input.journalId, body: input.body, tags: input.tags, date: input.date, starred: input.starred }); break;
        case 'dayoneUpdate': result = await dayone.update({ journalId: input.journalId, entryId: input.entryId, body: input.body, tags: input.tags, starred: input.starred }); break;
        case 'dayoneDelete': result = await dayone.remove({ journalId: input.journalId, entryId: input.entryId }); break;
        case 'dayoneSearch': result = await dayone.search({ query: input.query, limit: input.limit }); break;
        case 'dayoneOnThisDay': result = await dayone.onThisDay({ monthDay: input.monthDay }); break;
        // 图片：只读 Day One App 的本机媒体缓存（需要宿主有「完全磁盘访问权限」）。
        case 'dayoneMedia': {
          const media = readMedia({ md5: input.md5, thumb: input.thumb });
          if (!media) throw new DayoneError('media-missing', '这张图没有本机副本（Day One 只缓存它加载过的图）');
          result = { contentType: media.contentType, variant: media.variant, base64: media.bytes.toString('base64') };
          break;
        }
        case 'dayoneSync': result = await dayone.sync(); break;
        case 'examList': result = (await examReady).exam.list(); break;
        case 'examGet': result = (await examReady).exam.get(input.id); break;
        case 'examCreate': result = await (await examReady).exam.create(input.record); break;
        case 'examUpdate': result = await (await examReady).exam.update(input.id, input.revision, input.patch); break;
        case 'examDelete': result = await (await examReady).exam.remove(input.id, input.revision); break;
        case 'examQuestionCreate': result = await (await examReady).exam.addQuestion(input.examId, input.record); break;
        case 'examQuestionUpdate': result = await (await examReady).exam.updateQuestion(input.id, input.revision, input.patch); break;
        case 'examQuestionDelete': result = await (await examReady).exam.removeQuestion(input.id, input.revision); break;
        case 'examQuestionReorder': result = { questions: await (await examReady).exam.reorderQuestions(input.examId, input.ids) }; break;
        case 'examAttemptStart': result = await (await examReady).exam.startAttempt(input.examId); break;
        case 'examAttemptGet': result = (await examReady).exam.getAttempt(input.id); break;
        case 'examAttemptSave': result = await (await examReady).exam.saveAttempt(input.id, input.revision, input.patch); break;
        case 'examAttemptSubmit': result = await (await examReady).exam.submitAttempt(input.id, input.revision, input.patch); break;
        default: throw new WorkbenchError('bad-action', '未知操作');
      }
      json(res, 200, { ok: true, result });
    } catch (error) {
      // Unexpected failures were indistinguishable from each other in the panel; keep their
      // real shape in the server log (no prompt, question, or secret is ever logged).
      if (!(error instanceof WorkbenchError) && error?.expose !== true) {
        try { ctx.logger?.warn?.('my-workbench: %s failed: %s: %s', action, error?.name || 'Error', error?.message || String(error)); }
        catch { /* logging must never change the response */ }
      }
      const message = error instanceof WorkbenchError || error instanceof DayoneError || error instanceof SyntaxError || error?.expose === true ||
        (error instanceof Error && ['Strata', '模型', '审批', '预览', '问题', '请求标识', '未配置', '不支持', '人物']
          .some((word) => error.message.includes(word)))
        ? error.message : '工作台操作失败，请刷新后重试';
      json(res, errorStatus(error), { ok: false, code: error?.code || 'request-failed', error: message });
    }
  } }), 'my-workbench: authenticated API');

  // 文件上传走独立路由：正文是原始字节（application/octet-stream），不进 JSON 的 110KB 限制。
  // 准入检查与主接口一致：owner + 同源 + 自定义头，只允许工作台页面自己传。
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', auth: 'required', path: QA_UPLOAD_ROUTE, async handler(req, res, peer) {
    // 与主接口同一套 0.2.3 准入语义：webServer 认证 + 浏览器 Peer（answer）才能上传。
    if (peer?.interactions !== 'answer') { json(res, 403, { ok: false, error: '仅限工作台浏览器操作' }); return; }
    const origin = req.headers.origin;
    let sameOrigin = false;
    try { const parsed = new URL(origin); sameOrigin = ['http:', 'https:'].includes(parsed.protocol) && parsed.host === req.headers.host; } catch { /* non-browser or malformed */ }
    if (!sameOrigin || req.headers['sec-fetch-site'] === 'cross-site' || req.headers['x-requested-with'] !== 'my-workbench') {
      json(res, 403, { ok: false, error: '需要同源工作台访问' }); return;
    }
    if (req.method !== 'POST') { json(res, 405, { ok: false, error: '仅支持 POST' }); return; }
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      const bank = String(url.searchParams.get('bank') || '');
      const name = String(url.searchParams.get('name') || '').slice(0, 200);
      const declared = Number(req.headers['content-length'] || 0);
      if (declared && declared > QA_MAX_BYTES) throw new WorkbenchError('bad-size', '文件超过 ' + Math.round(QA_MAX_BYTES / 1024 / 1024) + 'MB 上限');
      const parts = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > QA_MAX_BYTES) throw new WorkbenchError('bad-size', '文件超过 ' + Math.round(QA_MAX_BYTES / 1024 / 1024) + 'MB 上限');
        parts.push(chunk);
      }
      if (!size) throw new WorkbenchError('bad-body', '没有收到文件内容');
      const result = await (await qaOf()).ingest(bank, { name, buffer: Buffer.concat(parts) });
      json(res, 200, { ok: true, result });
    } catch (error) {
      if (!(error instanceof WorkbenchError)) {
        try { ctx.logger?.warn?.('my-workbench: qa upload failed: %s: %s', error?.name || 'Error', error?.message || String(error)); } catch { /* logging must never change the response */ }
      }
      const message = error instanceof WorkbenchError ? error.message : '上传失败，请重试';
      json(res, errorStatus(error), { ok: false, code: error?.code || 'qa-upload', error: message });
    }
  } }), 'my-workbench: qa upload');



  // detail 工具默认被 agent 级 restrict 遮住；默认常驻的只有
  // workbench_tools、workbench_note_create 和 Wiki 的 4 个核心工具。
  const sessionTools = createSessionTools({ getStore: async () => (await ready).store,
    getExam: async () => (await examReady).exam,
    getQa: qaOf,
    wikiTools: wiki?.toolCatalog,
    activity: workbenchActivity,
    addImageWorkflow: async (args) => {
      const value = await imageWorkflowsReady;
      if (!value) throw new WorkbenchError('workflow-storage-unavailable', '自定义工作流存储不可用');
      return value.store.add(args);
    },
    listImageWorkflows: async (provider) => {
      const value = await imageWorkflowsReady;
      if (!value) throw new WorkbenchError('workflow-storage-unavailable', '自定义工作流存储不可用');
      return value.store.list(provider);
    },
  });
  ctx.effect(() => ctx.tools.register(sessionTools.gateway), 'my-workbench: session tools gateway');
  for (const tool of sessionTools.tools) {
    ctx.effect(() => ctx.tools.register(tool), 'my-workbench: session tool ' + tool.name);
  }
  sessionTools.install(ctx);
}
