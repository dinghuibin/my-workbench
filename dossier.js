import { readdir, readFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';

const DEFAULT_DIR = './profiles';
export const dossierDir = () => process.env.MY_WORKBENCH_DOSSIER_DIR || DEFAULT_DIR;
const NAME_RE = /^[\p{Script=Han}A-Za-z0-9 _-]{1,24}$/u;

const stripQuotes = (value) => value.replace(/^["']|["']$/g, '');

export function parseFrontmatter(raw) {
  const text = String(raw ?? '');
  if (!text.startsWith('---')) return { meta: {}, body: text };
  const end = text.indexOf('\n---', 3);
  if (end < 0) return { meta: {}, body: text };
  const header = text.slice(3, end).split('\n');
  const meta = {};
  for (const line of header) {
    const match = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line.trim());
    if (match) meta[match[1]] = stripQuotes(match[2].trim());
  }
  return { meta, body: text.slice(end + 4).replace(/^\s*\n/, '') };
}

export async function listDossiers() {
  const dir = dossierDir();
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); }
  catch { return { available: false, dir, names: [] }; }
  const names = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    names.push(entry.name.replace(/\.md$/, '').split('__')[0]);
  }
  return { available: true, dir, names: [...new Set(names)].sort((a, b) => a.localeCompare(b, 'zh')) };
}

export async function readDossier(name) {
  if (typeof name !== 'string' || !NAME_RE.test(name)) throw new Error('人物名称无效');
  const dir = resolve(dossierDir());
  let files;
  try { files = await readdir(dir); }
  catch { return { found: false, available: false, name }; }
  const fileName = files.find((file) => file.endsWith('.md')
    && (file === `${name}.md` || file.startsWith(`${name}__`)));
  if (!fileName) return { found: false, available: true, name };
  const path = resolve(join(dir, fileName));
  if (!path.startsWith(dir + sep)) return { found: false, available: true, name };
  const raw = await readFile(path, 'utf8');
  if (Buffer.byteLength(raw) > 512 * 1024) return { found: false, available: true, name, tooLarge: true };
  const { meta, body } = parseFrontmatter(raw);
  return { found: true, available: true, name, fileName, meta, markdown: body };
}
