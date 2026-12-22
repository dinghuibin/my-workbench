import { isDeepStrictEqual } from 'node:util';
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain';
import z from 'zod';
import { WorkbenchError } from './store.js';

const providers = ['local', 'macbook'];
const slots = ['positive', 'seed', 'negative', 'steps'];
const MAX_GRAPH_BYTES = 256 * 1024;
const MAX_WORKFLOWS = 32;
const nodeId = /^[0-9]+(?::[0-9]+)*$/;
const record = (value) => value && typeof value === 'object' && !Array.isArray(value);
const fail = (message, code = 'bad-workflow') => { throw new WorkbenchError(code, message); };

const row = z.object({ id: z.string(), provider: z.enum(providers), name: z.string(), note: z.string(),
  defaultNegative: z.string(), graphJson: z.string(), edit: z.record(z.string(), z.tuple([z.string(), z.string()])),
  steps: z.number().int().nullable() });
export const imageWorkflowsDomain = defineDomain({
  name: 'my_workbench_image_workflows', version: 1, layout: 'per-record', tables: { workflows: domainTable(row) },
});

function text(value, max, field, fallback = '') {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || value.length > max) fail(`${field}必须是 ${max} 字以内的文本`);
  return value.trim();
}

function normalize({ id, provider, name, note, graph, bindings, defaultNegative } = {}) {
  if (!providers.includes(provider)) fail('算力须为 local（本地 / DeskOne）或 macbook');
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(id)) fail('工作流 ID 须为 1–48 位小写字母、数字或连字符，且以字母或数字开头');
  name = text(name, 100, '名称');
  if (!name) fail('请填写工作流名称');
  if (!record(graph)) fail('请提供 ComfyUI 导出的 API 格式 JSON，不是画布格式');
  let graphJson;
  try { graphJson = JSON.stringify(graph); } catch { fail('工作流不是可保存的 JSON'); }
  if (Buffer.byteLength(graphJson) > MAX_GRAPH_BYTES) fail('工作流过大（最大 256 KiB）');
  graph = JSON.parse(graphJson);
  const nodes = Object.entries(graph);
  if (!nodes.length || nodes.length > 256) fail('工作流须包含 1–256 个节点');
  for (const [id, node] of nodes) {
    if (!nodeId.test(id) || !record(node) || typeof node.class_type !== 'string' || !node.class_type.trim() || !record(node.inputs)) {
      fail(`节点 ${id} 无效：请导出 API 格式 JSON（节点应有 class_type 和 inputs）`);
    }
    for (const value of Object.values(node.inputs)) {
      if (Array.isArray(value) && value.length === 2 && typeof value[0] === 'string'
          && nodeId.test(value[0]) && Number.isInteger(value[1]) && (!Object.hasOwn(graph, value[0]) || value[1] < 0)) {
        fail(`节点 ${id} 的连线无效：${value[0]}`);
      }
    }
  }
  if (!nodes.some(([, node]) => node.class_type === 'SaveImage')) fail('工作流须包含 SaveImage 输出节点（工作台不回读 PreviewImage）');
  if (!record(bindings) || Object.keys(bindings).some((key) => !slots.includes(key))) fail('工作流输入映射无效');
  const edit = {};
  const used = new Set();
  let steps = null;
  for (const slot of slots) {
    const binding = bindings[slot];
    if (binding === undefined && slot !== 'positive' && slot !== 'seed') continue;
    const { nodeId: id, input } = record(binding) ? binding : {};
    if (typeof id !== 'string' || !nodeId.test(id) || typeof input !== 'string' || !input || !Object.hasOwn(graph, id)
        || ['__proto__', 'prototype', 'constructor'].includes(input) || !Object.hasOwn(graph[id].inputs, input)) {
      fail(`请为 ${slot} 指定图中有效的节点 ID 和输入字段`);
    }
    const value = graph[id].inputs[input];
    const isText = slot === 'positive' || slot === 'negative';
    if (isText ? typeof value !== 'string' : (!Number.isSafeInteger(value) || value < (slot === 'steps' ? 1 : 0))) {
      fail(`${slot} 必须映射到${isText ? '文本' : '整数'}常量输入，不能映射到连线`);
    }
    const key = id + '\0' + input;
    if (used.has(key)) fail(`输入字段 ${id}.${input} 不能映射多次`);
    used.add(key);
    edit[slot] = [id, input];
    if (slot === 'steps') steps = value;
  }
  if (defaultNegative !== undefined && !edit.negative) fail('有默认负向提示词时须指定 negative 映射');
  return { id: `custom-${id}`, provider, name, note: text(note, 300, '备注'),
    defaultNegative: text(defaultNegative, 3000, '默认负向提示词', edit.negative ? graph[edit.negative[0]].inputs[edit.negative[1]].slice(0, 3000) : ''),
    graphJson, edit, steps };
}

export function createImageWorkflowStore(domain) {
  const rows = domain.table('workflows');
  const entries = (provider) => [...rows.entries()].map(([, value]) => value).filter((value) => value.provider === provider);
  let pending = Promise.resolve();
  return {
    add(args) {
      const next = pending.then(async () => {
        const value = normalize(args);
        const key = `${value.provider}-${value.id}`;
        const before = rows.get(key);
        const { id, name, provider } = value;
        if (before) {
          const comparable = ({ graphJson, ...rest }) => ({ ...rest, graph: JSON.parse(graphJson) });
          if (!isDeepStrictEqual(comparable(before), comparable(value))) {
            fail('该算力下已有同 ID 的工作流；请改用新的 ID，不会覆盖原工作流', 'workflow-conflict');
          }
          return { id, name, provider, status: 'unchanged' };
        }
        if (entries(provider).length >= MAX_WORKFLOWS) fail('该算力的自定义工作流已达上限（32 个）', 'workflow-limit');
        await rows.put(key, value);
        return { id, name, provider, status: 'added' };
      });
      pending = next.catch(() => {});
      return next;
    },
    list(provider) {
      return entries(provider).map(({ id, name, note, defaultNegative, graphJson, edit, steps }) => ({
        id, name, note, defaultNegative, inlineGraph: JSON.parse(graphJson), edit,
        tiers: [{ id: 'standard', label: '标准', steps, negative: !!edit.negative }],
      }));
    },
  };
}
