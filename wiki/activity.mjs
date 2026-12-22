import { promises as fs } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";

const ACTIONS = new Set(["created","updated","read","searched","deleted","restored","appended","renamed"]);
export const SOURCES = ["wiki", "daily", "note"];
export const ACTIVITY_LIMIT = 500;
const clean = value => typeof value === "string" ? value.slice(0, 400) : "";
export const emptyCounts = () => ({ created: 0, read: 0, searched: 0, deleted: 0 });
const bucket = action => ["created", "updated", "appended", "renamed", "restored"].includes(action) ? "created" : action;

/** Append-only activity, with separate files for Wiki and private Workbench sources. */
export function createActivity(dataRoot, { defaultSource = "wiki" } = {}) {
  const file = path.join(dataRoot, "session-activity.jsonl");
  let queue = Promise.resolve();
  const record = (entry) => {
    const sessionId = clean(entry?.sessionId), action = entry?.action;
    const source = entry?.source ?? defaultSource;
    if (!sessionId || !ACTIONS.has(action) || !SOURCES.includes(source)) return Promise.resolve();
    const row = { sessionId, eventId: randomUUID(), source, action, id: clean(entry.id), title: clean(entry.title).slice(0, 300), at: new Date().toISOString() };
    if (typeof entry.preview === "string") row.preview = entry.preview.slice(0, 12000);
    if (Array.isArray(entry.hits)) row.hits = entry.hits.slice(0, 20).map(hit => ({
      id: clean(hit.id), title: clean(hit.title).slice(0, 300), excerpt: clean(hit.excerpt),
      ...(hit.markdown === true ? { markdown: true } : {}),
    }));
    queue = queue.then(async () => {
      await fs.mkdir(dataRoot, { recursive: true, mode: 0o700 });
      await fs.appendFile(file, JSON.stringify(row) + "\n", { mode: 0o600 });
    }).catch(() => {});
    return queue;
  };
  const list = async (sessionId, { includePreview = false } = {}) => {
    const keys = new Set((Array.isArray(sessionId) ? sessionId : [sessionId]).map(clean).filter(Boolean));
    const counts = emptyCounts();
    if (!keys.size) return { items: [], counts };
    let raw = "";
    try { raw = await fs.readFile(file, "utf8"); } catch (error) { if (error.code !== "ENOENT") throw error; }
    const items = [];
    const lines = raw.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line) continue;
      let row; try { row = JSON.parse(line); } catch { continue; }
      if (!keys.has(row?.sessionId) || !ACTIONS.has(row.action)) continue;
      counts[bucket(row.action)] += 1;
      const { preview, hits, ...publicRow } = row;
      items.push({ ...publicRow, source: row.source ?? defaultSource, eventId: row.eventId ?? `legacy-${i}`,
        ...(includePreview ? { preview, hits } : { hasPreview: typeof preview === "string" || (Array.isArray(hits) && hits.length > 0) }),
      });
    }
    return { items: items.slice(-ACTIVITY_LIMIT).reverse(), counts, sessionId: [...keys][0] };
  };
  return { record, list };
}
