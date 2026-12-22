import { WorkbenchError } from './store.js';
import { ACTIVITY_LIMIT, SOURCES, emptyCounts } from './wiki/activity.mjs';

function checkedId(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 200) throw new WorkbenchError('bad-session-activity', '会话记录参数无效');
  return value;
}

export function recordConversationNote(log, exec, action, note, { preview } = {}) {
  if (!note) return;
  return log.record({ sessionId: exec?.agent?.id, action, id: note.id,
    source: note.kind === 'daily' ? 'daily' : 'note', title: note.title || note.date, preview });
}

export function createConversationActivity({ workbench, wiki, descendants }) {
  const scope = async (value) => {
    const sessionId = checkedId(value);
    let rows;
    try { rows = await descendants?.(sessionId); } catch { /* optional service; exact session still works */ }
    return [sessionId, ...(rows ?? []).filter(row => row.kind === 'child' && typeof row.id === 'string').map(row => row.id)];
  };
  const groups = async (sessionId, options) => {
    const ids = await scope(sessionId);
    return Promise.all([workbench.list(ids, options), wiki?.activity.list(ids, options)]);
  };
  return {
    async list(sessionId) {
      const counts = emptyCounts();
      const grouped = (await groups(sessionId)).filter(Boolean);
      for (const group of grouped) for (const bucket of Object.keys(counts)) counts[bucket] += group.counts[bucket];
      const items = grouped.flatMap(group => group.items).sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, ACTIVITY_LIMIT);
      return { items, counts, sessionId };
    },
    async preview(sessionId, source, eventId) {
      checkedId(eventId);
      if (!SOURCES.includes(source)) throw new WorkbenchError('bad-session-activity', '未知工作台来源');
      const [privateLog, wikiLog] = await groups(sessionId, { includePreview: true });
      const item = (source === 'wiki' ? wikiLog : privateLog)?.items.find(row => row.source === source && row.eventId === eventId);
      if (!item) throw new WorkbenchError('not-found', '本会话没有这条活动');
      if (source === 'wiki') {
        const note = item.id ? await wiki.getNote(item.id) : null;
        return note ? { title: note.title, text: note.text } : null;
      }
      return { title: item.title, text: item.preview, hits: item.hits };
    },
  };
}
