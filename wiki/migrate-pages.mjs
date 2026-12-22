import { promises as fs } from "node:fs";
import path from "node:path";
import { createStore, encodePage, parsePage, MAX_PAGE_BYTES } from "./store.mjs";

// One-off migration: put a YAML frontmatter header on every existing body file,
// then regenerate _index.md. Content itself is unchanged; --dry-run only reports.
const args = process.argv.slice(2);
const dry = args.includes("--dry-run");
const at = args.indexOf("--data-root");
const root = path.resolve(at >= 0 ? args[at + 1] : "donggong-wiki-data");

const store = createStore(root);
const isoOf = (value) => {
  const digits = String(value ?? "").replace(/\D/g, "");
  if (digits.length < 14) return null;
  return `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}T${digits.slice(8, 10)}:${digits.slice(10, 12)}:${digits.slice(12, 14)}+08:00`;
};
const notes = await store.allNotes();
let migrated = 0, already = 0, tooLarge = 0; const samples = [];
for (const note of notes) {
  if (note.attachment) continue;
  const file = note.bodyFile ?? `${note.id}.md`;
  const record = { id: note.id, title: note.title, tags: note.tags ?? [], rev: note.rev ?? 1,
    updatedAt: note.updatedAt ?? isoOf(note.fields?.modified) ?? isoOf(note.source?.modified) ?? new Date().toISOString(), source: note.source };
  let page;
  try { page = encodePage(record, note.text); } catch { tooLarge += 1; samples.push(note.title); continue; }
  const target = path.join(root, "bodies", file);
  let current = null;
  try { current = await fs.readFile(target, "utf8"); } catch { /* missing body is handled below */ }
  // Only compare against the file itself: already-migrated pages keep their header.
  if (current !== null && parsePage(current).meta.id === note.id) { already += 1; continue; }
  if (!dry) {
    const tmp = `${target}.${process.pid}.tmp`;
    await fs.writeFile(tmp, page, { mode: 0o600 });
    await fs.rename(tmp, target);
  }
  migrated += 1;
}
if (!dry) await store.reindex();
console.log(JSON.stringify({ dryRun: dry, total: notes.length, migrated, already, tooLarge, samples: samples.slice(0, 5), maxBytes: MAX_PAGE_BYTES }));
