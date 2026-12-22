#!/usr/bin/env node
import { constants as FS } from "node:fs";
import { lstat, open, readdir, mkdir, link, unlink } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { dirname, extname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";

// TiddlyWiki 5 filesystem tiddlers, not rendered HTML, and never a boot of the source wiki.
const WIKITEXT = "text/vnd.tiddlywiki";
const MARKDOWN = new Set(["text/markdown", "text/x-markdown"]);
const types = new Map(Object.entries({
  ".md": "text/markdown", ".markdown": "text/markdown", ".txt": "text/plain",
  ".css": "text/css", ".js": "application/javascript", ".html": "text/html", ".htm": "text/html",
  ".json": "application/json", ".xml": "application/xml", ".svg": "image/svg+xml", ".csv": "text/csv",
  ".bib": "text/x-bibtex", ".pdf": "application/pdf", ".zip": "application/zip",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".gif": "image/gif",
  ".webp": "image/webp", ".heic": "image/heic", ".heif": "image/heif", ".avif": "image/avif",
  ".ico": "image/x-icon", ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf",
  ".mp3": "audio/mpeg", ".ogg": "video/ogg", ".ogm": "video/ogg", ".ogv": "video/ogg",
  ".mp4": "video/mp4", ".webm": "video/webm", ".m4a": "audio/mp4", ".wav": "audio/wav",
  ".epub": "application/epub+zip", ".wasm": "application/wasm", ".octet-stream": "application/octet-stream",
  ".doc": "application/msword", ".xls": "application/vnd.ms-excel", ".ppt": "application/mspowerpoint",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
}));
const binaryType = (type) => /^(?:image|audio|video|font)\//.test(type) ||
  /^application\/(?:pdf|zip|x-zip-compressed|epub\+zip|octet-stream|wasm|msword|mspowerpoint|excel|vnd\.ms-excel|vnd\.openxmlformats-officedocument\.[\w.]+)$/.test(type);
const textualType = (type) => type === "image/svg+xml" || type.startsWith("text/") ||
  /^application\/(?:javascript|x-javascript|json|xml|x-bibtex|[\w.-]+\+(?:json|xml))$/.test(type);
const mimePattern = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/;
const excludedName = /^(?:\.DS_Store|\._.*|\..*\.swp|\.git|\.github|\.vscode|\.hg|\.svn|CVS|\.lock-wscript|\.wafpickle-.*|npm-debug\.log|plugin\.info)$/;
const unsupportedContainer = new Set([".multids", ".tiddler", ".recipe", ".hta", ".enex"]);
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const idFor = (...parts) => sha256(JSON.stringify(parts)).slice(0, 32);
const decode = (bytes) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
const jsonDocument = (text) => JSON.parse(text.replace(/^\uFEFF/, ""));

async function statMaybe(path) {
  try { return await lstat(path); }
  catch (e) { if (e.code !== "ENOENT") throw e; return null; }
}

// Reject directory symlinks at every path component, not only the final file.
async function checkedDir(path, { missing = false, create = false } = {}) {
  const root = parse(path).root;
  let current = root;
  for (const name of relative(root, path).split(sep).filter(Boolean)) {
    current = join(current, name);
    let info = await statMaybe(current);
    if (!info && create) {
      try { await mkdir(current, { mode: 0o700 }); }
      catch (e) { if (e.code !== "EEXIST") throw e; }
      info = await statMaybe(current);
    }
    if (!info && missing) return false;
    if (!info?.isDirectory()) throw new Error(`Missing directory, symlink, or non-directory: ${current}`);
  }
  return true;
}

async function readRegular(path) {
  await checkedDir(dirname(path));
  const before = await lstat(path);
  if (!before.isFile()) throw new Error(`Not a regular file: ${path}`);
  const handle = await open(path, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || before.ino !== opened.ino || before.dev !== opened.dev) {
      throw new Error(`File changed while opening: ${path}`);
    }
    const bytes = await handle.readFile();
    const after = await handle.stat();
    if (opened.mtimeMs !== after.mtimeMs || opened.ctimeMs !== after.ctimeMs || opened.size !== bytes.length) {
      throw new Error(`File changed while reading: ${path}`);
    }
    return bytes;
  } finally { await handle.close(); }
}

// Stage a complete file privately, then publish with an atomic no-overwrite link.
async function publish(path, value) {
  const directory = dirname(path);
  await checkedDir(directory);
  const temporary = join(directory, `.import-${randomUUID()}.tmp`);
  const handle = await open(temporary, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, 0o600);
  try {
    try { await handle.writeFile(value); await handle.sync(); }
    finally { await handle.close(); }
    await checkedDir(directory);
    await link(temporary, path);
  } finally {
    await checkedDir(directory);
    await unlink(temporary);
  }
}

function fieldsFrom(header) {
  const fields = Object.create(null);
  for (const row of header.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    if (!row.trim() || row.startsWith("#")) continue;
    const colon = row.indexOf(":");
    const key = colon < 0 ? "" : row.slice(0, colon).trim();
    if (!key || /[\x00-\x1f]/.test(key)) throw new Error("Malformed TiddlyWiki field header");
    if (Object.hasOwn(fields, key)) throw new Error(`Duplicate TiddlyWiki field: ${key}`);
    fields[key] = row.slice(colon + 1).trim();
  }
  return fields;
}

function parseTid(text) {
  const divider = /\r?\n\r?\n/.exec(text);
  const fields = fieldsFrom(divider ? text.slice(0, divider.index) : text);
  if (divider) {
    if (Object.hasOwn(fields, "text")) throw new Error("Both a text field and body are present");
    fields.text = text.slice(divider.index + divider[0].length);
  }
  return fields;
}

function parseTags(tags) {
  if (tags === undefined) return [];
  if (Array.isArray(tags) && tags.every((tag) => typeof tag === "string")) return [...new Set(tags)];
  if (typeof tags !== "string") throw new Error("Invalid tags field");
  // Same token boundaries as TW5 parseStringArray, including NBSP inside an unbracketed tag.
  const members = tags.matchAll(/(?:^|[^\S\xA0])(?:\[\[(.*?)\]\])(?=[^\S\xA0]|$)|([\S\xA0]+)/mg);
  return [...new Set(Array.from(members, (match) => match[1] || match[2]).filter(Boolean))];
}

function parseBase64(text) {
  const bare = text.replace(/[ \t\r\n]/g, "");
  const bytes = Buffer.from(bare, "base64");
  const canonical = bytes.toString("base64");
  if (bare !== canonical && bare !== canonical.replace(/=+$/, "")) {
    throw new Error("Invalid base64 attachment body");
  }
  return bytes;
}

function isRecord(value) { return value !== null && typeof value === "object" && !Array.isArray(value); }
function isExportRecord(value) {
  return isRecord(value) && typeof value.title === "string" &&
    Object.entries(value).every(([key, field]) => !/[\x00-\x1f]/.test(key) &&
      (typeof field === "string" || (key === "tags" && Array.isArray(field) && field.every((tag) => typeof tag === "string"))));
}

function mimeFor(value) {
  if (value === undefined || value === "") return WIKITEXT;
  if (typeof value !== "string") throw new Error("Invalid content type");
  const type = value.split(";", 1)[0].trim().toLowerCase();
  if (!mimePattern.test(type)) throw new Error(`Invalid content type: ${value}`);
  return type;
}

function attachmentName(id, mime) {
  if (mime === "image/jpg") return `${id}.jpg`;
  if (mime === "application/x-zip-compressed") return `${id}.zip`;
  const ext = [...types].find(([, type]) => mime === type)?.[0] ?? ".bin";
  return id + ext;
}

async function parseFile(path, file, metaFile) {
  const ext = extname(file).toLowerCase();
  const bytes = await readRegular(path);
  const sidecar = metaFile ? fieldsFrom(decode(await readRegular(`${path}.meta`))) : null;
  if (ext === ".tid") {
    const fields = parseTid(decode(bytes));
    for (const [key, value] of Object.entries(sidecar ?? {})) {
      if (Object.hasOwn(fields, key) && fields[key] !== value) throw new Error(`Sidecar disagrees with .tid field: ${key}`);
      fields[key] = value;
    }
    return [{ fields }];
  }
  if (unsupportedContainer.has(ext)) throw new Error(`Unsupported TiddlyWiki container: ${ext}`);
  if (ext === ".json" && !sidecar) {
    const text = decode(bytes);
    const parsed = jsonDocument(text);
    if (isExportRecord(parsed)) return [{ fields: parsed }];
    if (Array.isArray(parsed) && parsed.length && parsed.every(isExportRecord)) {
      return parsed.map((fields, index) => ({ fields, index }));
    }
    if ((Array.isArray(parsed) ? parsed : [parsed]).some((entry) => isRecord(entry) && Object.hasOwn(entry, "title"))) {
      throw new Error("Ambiguous or malformed tiddler JSON; use a .meta sidecar to import this JSON as plain text");
    }
    return [{ fields: { title: file, type: "application/json", text } }];
  }
  // With a sidecar, JSON (like any ordinary file) is one raw body, not an export.
  const declaredType = sidecar?.type || types.get(ext);
  if (!declaredType) throw new Error(`Unknown source file format: ${ext || "(no extension)"}`);
  if (sidecar && Object.hasOwn(sidecar, "text")) throw new Error("Sidecar text would mask the original file body");
  const mime = mimeFor(declaredType);
  const fields = { title: file, ...sidecar, type: declaredType };
  if (textualType(mime)) fields.text = decode(bytes);
  else if (binaryType(mime)) return [{ fields, bytes }];
  else throw new Error(`Unsupported source content type: ${mime}`);
  return [{ fields }];
}

async function* sourceFiles(dir, base, onError, onIgnore) {
  await checkedDir(dir);
  const entries = await readdir(dir, { withFileTypes: true });
  const names = new Map(entries.map((entry) => [entry.name, entry]));
  if (names.has("tiddlywiki.files")) {
    throw new Error(`tiddlywiki.files specifications are unsupported (may reference external paths): ${dir}`);
  }
  for (const name of [...names.keys()].sort()) {
    const entry = names.get(name);
    const path = join(dir, name);
    const file = relative(base, path).split(sep).join("/");
    if (excludedName.test(name)) { onIgnore(); continue; }
    if (entry.isDirectory()) {
      try { yield* sourceFiles(path, base, onError, onIgnore); }
      catch (e) { onError(file, e); }
    } else if (!entry.isFile()) {
      onError(file, new Error("Symlink or non-regular source file"));
    } else if (name.endsWith(".meta")) {
      if (!names.get(name.slice(0, -5))?.isFile() || name.slice(0, -5).endsWith(".meta")) {
        onError(file, new Error("Orphan metadata sidecar"));
      }
    } else {
      yield { path, file, metaFile: names.has(`${name}.meta`) ? `${file}.meta` : undefined };
    }
  }
}

// Treat names that fold to the same path as overlapping even on case-sensitive filesystems.
const folded = (path) => path.normalize("NFC").toLowerCase();
function contains(a, b) {
  const rel = relative(folded(a), folded(b));
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

async function validateSource(root) {
  await checkedDir(root);
  const infoPath = join(root, "tiddlywiki.info");
  if (await statMaybe(infoPath)) {
    const wikiInfo = jsonDocument(decode(await readRegular(infoPath)));
    if (!isRecord(wikiInfo)) throw new Error("tiddlywiki.info must contain an object");
    if (wikiInfo.includeWikis !== undefined && (!Array.isArray(wikiInfo.includeWikis) || wikiInfo.includeWikis.length)) {
      throw new Error("includeWikis is unsupported; pass each source wiki explicitly using --wiki");
    }
    const location = wikiInfo.config?.["default-tiddler-location"];
    if (location && location !== "tiddlers") throw new Error("Custom default-tiddler-location is unsupported");
  }
  const tiddlers = join(root, "tiddlers");
  await checkedDir(tiddlers);
  return tiddlers;
}

function convert({ fields: { title, tags: rawTags, text = "", ...fields }, bytes }, id, source) {
  if (typeof text !== "string") throw new Error("Tiddler body must be text");
  const mime = mimeFor(fields.type);
  const tags = parseTags(rawTags);
  let format;
  if (MARKDOWN.has(mime)) format = "markdown";
  else if (mime === WIKITEXT) format = "wikitext";
  else if (textualType(mime)) format = "plain";
  else if (binaryType(mime)) {
    if (bytes === undefined) {
      if (!text && fields._canonical_uri) return textNote({ id, title, format: "plain", tags, fields, source }, text);
      bytes = parseBase64(text);
    }
    const attachment = { file: attachmentName(id, mime), size: bytes.length, mime };
    return { note: { id, title, text: "", format: "binary", tags, fields, source, attachment }, bytes };
  } else throw new Error(`Unsupported tiddler content type: ${mime}`);
  return textNote({ id, title, format, tags, fields, source }, text);
}

function textNote(note, text) {
  const extension = { markdown: ".md", wikitext: ".wiki", plain: ".txt" }[note.format];
  return { note: { ...note, bodyFile: `${note.id}${extension}` }, bytes: Buffer.from(text, "utf8") };
}

export async function importWikis({ dataRoot, wikis, dryRun = false }) {
  if (typeof dataRoot !== "string" || !dataRoot.trim() || !Array.isArray(wikis) || !wikis.length) {
    throw new Error("Specify a destination --data-root and at least one --wiki NAME=PATH");
  }
  const root = resolve(dataRoot);
  const known = new Set();
  const sourceRoots = new Set();
  const inputs = wikis.map(({ wiki, path }) => {
    if (typeof wiki !== "string" || !wiki.trim() || /[\x00-\x1f=]/.test(wiki) || known.has(wiki)) {
      throw new Error(`Missing, invalid, or duplicate wiki name: ${wiki}`);
    }
    if (typeof path !== "string" || !path.trim()) throw new Error(`Missing source path: ${wiki}`);
    const sourceRoot = resolve(path);
    if (contains(root, sourceRoot) || contains(sourceRoot, root)) {
      throw new Error(`Destination and source wiki must not overlap: ${sourceRoot}`);
    }
    if (sourceRoots.has(folded(sourceRoot))) throw new Error(`Duplicate source directory: ${sourceRoot}`);
    sourceRoots.add(folded(sourceRoot));
    known.add(wiki);
    return { wiki, sourceRoot };
  });
  const notes = join(root, "notes");
  const assets = join(root, "assets");
  const bodies = join(root, "bodies");
  await checkedDir(dirname(root));
  await checkedDir(notes, { missing: true });
  await checkedDir(assets, { missing: true });
  await checkedDir(bodies, { missing: true });
  const report = { ok: true, dryRun, dataRoot: root, wikis: [], conflicts: [], warnings: [], errors: [] };
  const counts = () => ({ files: 0, found: 0, system: 0, trash: 0, ignored: 0, existing: 0,
    written: 0, planned: 0, attachments: 0, attachmentBytes: 0 });
  const allTitles = new Map();
  const seenIds = new Map();
  let dirsReady = false;
  for (const { wiki, sourceRoot } of inputs) {
    const stat = { wiki, sourceRoot, ...counts() };
    report.wikis.push(stat);
    const onError = (file, e, title, index) => {
      report.errors.push({ wiki, file, title, index, message: e.message });
    };
    try {
      const base = await validateSource(sourceRoot);
      const wikiTitles = new Map();
      for await (const { path, file, metaFile } of sourceFiles(base, base, onError, () => stat.ignored++)) {
        stat.files++;
        let entries;
        try { entries = await parseFile(path, file, metaFile); }
        catch (e) { onError(file, e); continue; }
        for (const item of entries) {
          const { index, fields: { title } } = item;
          const source = { wiki, file, title, ...(metaFile && { metaFile }), ...(index !== undefined && { index }) };
          try {
            if (typeof title !== "string" || !title.trim()) throw new Error("Missing or invalid tiddler title");
            if (/^\$:\/(?:trashbin|(?:plugins\/)?dsh-tiddlywiki\/trash)(?:\/|$)/.test(title) ||
                parseTags(item.fields.tags).includes("$:/tags/trashbin")) { stat.trash++; continue; }
            if (title.startsWith("$:/")) { stat.system++; continue; }
            stat.found++;
            const firstInWiki = wikiTitles.get(title);
            const id = firstInWiki ? idFor(wiki, title, file, index ?? null) : idFor(wiki, title);
            if (seenIds.has(id)) throw new Error(`ID collision with ${seenIds.get(id).file}`);
            const { note, bytes } = convert(item, id, source);
            const firstInAnyWiki = allTitles.get(title);
            if (firstInWiki || firstInAnyWiki) {
              report.conflicts.push({ kind: "duplicate-title", resolution: "separate-ids", id, source,
                other: firstInWiki ?? firstInAnyWiki });
            }
            wikiTitles.set(title, firstInWiki ?? { id, ...source });
            allTitles.set(title, firstInAnyWiki ?? { id, ...source });
            seenIds.set(id, source);
            if (note.fields._canonical_uri) {
              report.warnings.push({ kind: "external-uri-not-followed", source });
            }
            const dest = join(notes, `${id}.json`);
            const payload = note.attachment ? join(assets, note.attachment.file) : join(bodies, note.bodyFile);
            if (note.attachment) { stat.attachments++; stat.attachmentBytes += bytes.length; }
            const previous = await statMaybe(dest);
            if (previous) {
              stat.existing++;
              const saved = jsonDocument(decode(await readRegular(dest)));
              if (!isDeepStrictEqual(saved, note)) {
                report.conflicts.push({ kind: "existing-note-differs", resolution: "existing-kept", id, source });
                continue;
              }
            }
            const previousPayload = await statMaybe(payload);
            if (previousPayload && !(await readRegular(payload)).equals(bytes)) {
              const kind = note.attachment ? "existing-asset-differs" : "existing-body-differs";
              report.conflicts.push({ kind, resolution: "existing-kept", id, source });
              continue;
            }
            if (previous && previousPayload) continue;
            if (dryRun) { stat.planned++; continue; }
            if (!dirsReady) {
              // Do not create intermediate paths above the explicitly supplied dataRoot.
              await checkedDir(notes, { create: true });
              await checkedDir(assets, { create: true });
              await checkedDir(bodies, { create: true });
              dirsReady = true;
            }
            // A crash before publishing the record may leave an orphan payload. A retry
            // adopts identical bytes, but never overwrites a different orphan.
            if (!previousPayload) await publish(payload, bytes);
            if (!previous) await publish(dest, `${JSON.stringify(note, null, 2)}
`);
            stat.written++;
          } catch (e) { onError(file, e, title, index); }
        }
      }
    } catch (e) { onError("", e); }
  }
  report.totals = counts();
  for (const item of report.wikis) for (const key of Object.keys(report.totals)) report.totals[key] += item[key];
  report.ok = report.errors.length === 0 && report.conflicts.every((entry) => entry.resolution !== "existing-kept");
  return report;
}

const USAGE = `Usage: node import.mjs --data-root PATH --wiki NAME=PATH [--wiki NAME=PATH ...] [--dry-run]

Read each Node.js TiddlyWiki root (PATH/tiddlers) without modifying it or loading its plugins.
Text bodies go to bodies/ (.md, .wiki, .txt); binary attachments go to assets/.
The destination and source must not overlap. The parent of --data-root must exist.
--dry-run validates source and destination and reports planned copies without writing anything.
Stdout is a JSON report of copies, exclusions, conflicts, warnings, and errors. Existing files
are never overwritten. Exit 1 signals errors or differing destination content; exit 2 signals
a bad invocation or destination. The report may describe a partial import. Save it if needed.
`;

export async function cli(args = process.argv.slice(2)) {
  try {
    const { values } = parseArgs({ args, options: {
      "data-root": { type: "string" }, wiki: { type: "string", multiple: true },
      "dry-run": { type: "boolean" }, help: { type: "boolean", short: "h" },
    } });
    if (values.help) { process.stdout.write(USAGE); return 0; }
    const wikis = (values.wiki ?? []).map((input) => {
      const p = input.indexOf("=");
      if (p < 1) throw new Error("--wiki expects NAME=PATH");
      return { wiki: input.slice(0, p), path: input.slice(p + 1) };
    });
    const report = await importWikis({ dataRoot: values["data-root"], wikis, dryRun: values["dry-run"] });
    process.stdout.write(`${JSON.stringify(report, null, 2)}
`);
    return report.ok ? 0 : 1;
  } catch (e) {
    process.stderr.write(`Import aborted: ${e.message}
${USAGE}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await cli();
}
