import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";

const NOTE_ID = /^[a-f0-9]{32}$/;
const ASSET = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,220}$/;
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const normal = (s) => String(s ?? "").normalize("NFKC").toLowerCase();
const short = (s, n) => typeof s === "string" ? s.slice(0,n) : "";
const clamp = (value, fallback, min, max) => Number.isSafeInteger(value) ? Math.min(max, Math.max(min,value)) : fallback;
const dataError = (message, code) => Object.assign(new Error(message), {code});
const MAX_TEXT = 200_000;
const MAX_TITLE = 300;
const MAX_PAGE_BYTES = 100 * 1024;
const yamlString = (value) => JSON.stringify(String(value ?? ""));
const frontmatterOf = (record) => [
  "---",
  `id: ${yamlString(record.id)}`,
  `title: ${yamlString(record.title)}`,
  `tags: ${JSON.stringify(Array.isArray(record.tags) ? record.tags : [])}`,
  `rev: ${record.rev ?? 1}`,
  `updated: ${yamlString(record.updatedAt ?? new Date().toISOString())}`,
  `source: ${yamlString(record.source?.note ?? record.source?.wiki ?? "")}`,
  "---",
  "",
  "",
].join("\n");
const parsePage = (raw) => {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n(?:\r?\n)?/.exec(raw);
  if (!match) return { meta: {}, text: raw };
  const meta = {};
  for (const line of match[1].split(/\r?\n/)) {
    const at = line.indexOf(":");
    if (at < 1) continue;
    const key = line.slice(0, at).trim();
    const value = line.slice(at + 1).trim();
    if (key === "tags") {
      try { meta.tags = JSON.parse(value); }
      catch { meta.tags = value.replace(/^\[|\]$/g, "").split(",").map((s) => s.trim().replace(/^"|"$/g, "")).filter(Boolean); }
    } else if (key === "rev") {
      const number = Number(value);
      if (Number.isSafeInteger(number)) meta.rev = number;
    } else if (value.startsWith('"')) {
      try { meta[key] = JSON.parse(value); } catch { meta[key] = value.slice(1, -1); }
    } else {
      meta[key] = value;
    }
  }
  // Only treat a leading block as our front matter when it identifies a page:
  // a legacy body that merely starts with a horizontal rule must stay intact.
  if (typeof meta.id !== "string" || !meta.id || typeof meta.title !== "string" || !meta.title || !Number.isSafeInteger(meta.rev)) {
    return { meta: {}, text: raw };
  }
  return { meta, text: raw.slice(match[0].length) };
};
const encodePage = (record, text) => {
  const page = frontmatterOf(record) + text;
  if (Buffer.byteLength(page, "utf8") > MAX_PAGE_BYTES) {
    throw dataError("单篇超过 100KB 上限，请拆分为多页", "too-large");
  }
  return page;
};
export { encodePage, parsePage, MAX_PAGE_BYTES };
const text = (value) => {
  if (typeof value !== "string") throw dataError("正文必须是文本", "bad-body");
  if (value.length > MAX_TEXT) throw dataError("正文超过 20 万字上限", "bad-body");
  return value;
};
const titleOf = (value) => {
  if (typeof value !== "string") throw dataError("标题必须是文本", "bad-title");
  const title = value.replace(/\s+$/u, "").trim();
  if (!title) throw dataError("标题不能为空", "bad-title");
  if (title.length > MAX_TITLE) throw dataError("标题超过 300 字上限", "bad-title");
  if (title.startsWith("$:/")) throw dataError("标题不能使用系统前缀", "bad-title");
  return title;
};
const tagsOf = (value) => {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 40) throw dataError("标签必须是最多 40 个字符串", "bad-tags");
  return [...new Set(value.map((tag) => {
    if (typeof tag !== "string" || !tag.trim() || tag.length > 60) throw dataError("标签无效", "bad-tags");
    return tag.trim();
  }))];
};
const bodyExt = (format) => (format === "wikitext" ? ".wiki" : format === "plain" ? ".txt" : ".md");
const sameTags = (a, b) => JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
const bodyName = (id, format, rev) => `${id}.r${Number.isSafeInteger(rev) && rev > 0 ? rev : 1}${bodyExt(format)}`;
// Legacy pages were stored as <id>.md; new commits use a fresh <id>.rN.md per revision,
// so the JSON rename is the only commit point and a crash cannot pair new text with old metadata.
const validBodyName = (id, name) => typeof name === "string" && [".md", ".wiki", ".txt"].some((ext) => name === id + ext || new RegExp(`^${id}\\.r[0-9]+\\${ext}$`).test(name));
const wikiLinkTitles = (body) => {
  const titles = new Set();
  let fence;
  for (const line of body.split(/\r?\n/u)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
      continue;
    }
    if (marker) { fence = marker[1]; continue; }
    for (const link of line.matchAll(/(?<!`)(`+)(?!`)([^`\n]+)\1(?!`)|`+|\[\[([^\[\]\r\n]{1,600})\]\]/g)) {
      if (!link[3]) continue;
      const title = link[3].split("|").at(-1).split("#")[0].trim();
      if (title && !/^https?:\/\//iu.test(title)) titles.add(title);
    }
  }
  return titles;
};
const authorOf = n => {
  if (typeof n.fields?.author === "string" && n.fields.author.trim()) return n.fields.author;
  return /^-[ \t]*作者：[ \t]*(.+)$/mu.exec(n.text)?.[1].trim() ?? "";
};
const fieldValues = (note, name) => {
  const value = name === "author" ? authorOf(note)
    : name === "title" || name === "format" ? note[name]
    : note.fields && Object.hasOwn(note.fields, name) ? note.fields[name] : undefined;
  return (Array.isArray(value) ? value : [value])
    .filter(item => ["string", "number", "boolean"].includes(typeof item) && String(item).trim())
    .map(item => normal(item).trim());
};
const rewriteLinks = (text, from, to) => {
  let changed = 0;
  const out = String(text).replace(/\[\[([^\[\]\r\n]{1,600})\]\]/g, (whole, inner) => {
    const bar = inner.lastIndexOf("|");
    const display = bar >= 0 ? inner.slice(0, bar) : "";
    const target = bar >= 0 ? inner.slice(bar + 1) : inner;
    const hash = target.indexOf("#");
    const base = (hash >= 0 ? target.slice(0, hash) : target).trim();
    if (base !== from) return whole;
    changed += 1;
    const next = to + (hash >= 0 ? target.slice(hash) : "");
    return display ? `[[${display}|${next}]]` : `[[${next}]]`;
  });
  return { out, changed };
};
const writeAtomic = async (directory, name, value, mode = 0o600) => {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = path.join(directory, `.${name}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    const handle = await fs.open(temporary, "wx", mode);
    try { await handle.writeFile(value); await handle.sync(); } finally { await handle.close(); }
    await fs.rename(temporary, path.join(directory, name));
  } catch (error) { await fs.unlink(temporary).catch(() => {}); throw error; }
};

export function searchTerms(query) {
  const stop = new Set(["这些","这个","什么","如何","怎么","哪些","是否","哪些","之间","可以","请问","为什么","现在","相关","介绍","一下","告诉","多少","有什么","有关","情况"]);
  const q = normal(query).trim();
  const words = q.match(/[a-z0-9][a-z0-9._-]*|[\p{Script=Han}]+/gu) ?? [];
  const terms = new Set();
  for (const word of words) {
    if (!stop.has(word)) terms.add(word);
    if (/^[\p{Script=Han}]+$/u.test(word) && word.length > 2) {
      for (let i=0; i<word.length-1; i++) {
        const gram = word.slice(i,i+2);
        if (!stop.has(gram)) terms.add(gram);
      }
    }
  }
  return [...terms].slice(0,64);
}

async function openRegular(directory, name) {
  const type = await fs.lstat(directory);
  if (!type.isDirectory() || type.isSymbolicLink()) throw dataError("目录不是普通目录", "unsafe-file");
  const handle = await fs.open(path.join(directory, name), constants.O_RDONLY | NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw dataError("非普通文件", "unsafe-file");
    return {handle, stat};
  } catch (error) { await handle.close(); throw error; }
}

const stripSystem = (note, id) => {
  if (note?.id !== id || typeof note.title !== "string" || note.title.startsWith("$:/")) return null;
  if (!note.source || typeof note.source.wiki !== "string") return null;
  return note;
};
/** TiddlyWiki field stamps (YYYYMMDDHHmmss[SSS]) and ISO strings both become an ISO instant. */
const stamp = (value) => {
  const text = typeof value === "string" ? value.trim() : "";
  const match = /^(\d{4})(\d{2})(\d{2})(?:(\d{2})(\d{2})(\d{2})(\d{3})?)?$/.exec(text);
  if (match) return `${match[1]}-${match[2]}-${match[3]}T${match[4] ?? "00"}:${match[5] ?? "00"}:${match[6] ?? "00"}`;
  const at = Date.parse(text);
  return Number.isNaN(at) ? "" : new Date(at).toISOString();
};
const noteStamp = (n) => stamp(n.fields?.modified ?? n.source?.modified) || stamp(n.updatedAt) || stamp(n.fields?.created ?? n.source?.created);
const summary = (n, excerpt) => ({
  id:n.id, title:n.title, format:n.format, tags:n.tags ?? [], source:{wiki:n.source.wiki}, modified:noteStamp(n),
  isOrganizable:!n.attachment && ["markdown","wikitext","plain"].includes(n.format) && Boolean(n.text.trim()),
  ...(n.attachment ? {attachment:{mime:n.attachment.mime, size:n.attachment.size}} : {}),
  excerpt: excerpt ?? n.text.slice(0,180),
});
const normalizeAssetName = (name) => ASSET.test(name ?? "") ? name : null;

export function createStore(dataRoot) {
  const noteDir = path.join(dataRoot,"notes"), assetDir = path.join(dataRoot,"assets"), bodyDir = path.join(dataRoot,"bodies");
  const versionsDir = path.join(dataRoot, "versions");
  const VERSIONS_KEPT = 50;
  let loaded, loading, loadingGen;
  let generation = 0;
  const snapshot = async () => {
    let stat;
    try { stat = await fs.lstat(noteDir); } catch(e) { if(e.code === "ENOENT") return {notes:[], wikis:[], byId:new Map(), skipped:0}; throw e; }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw dataError("笔记目录无效","unsafe-file");
    let bodyStat;
    try { bodyStat = await fs.lstat(bodyDir); } catch { bodyStat = { ino: 0, mtimeMs: 0, ctimeMs: 0 }; }
    const key = `${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${bodyStat.ino}:${bodyStat.mtimeMs}:${bodyStat.ctimeMs}`;
    if (loaded?.key === key) return loaded;
    if (loading && loadingGen === generation) return loading;
    const startedAt = generation;
    loadingGen = startedAt;
    loading = (async () => {
      const entries = await fs.readdir(noteDir, {withFileTypes:true});
      const notes = []; let skipped = 0;
      for (const entry of entries) {
        const id = entry.name.slice(0,-5);
        if (!entry.isFile() || !entry.name.endsWith(".json") || !NOTE_ID.test(id)) continue;
        let f;
        try {
          f = await openRegular(noteDir, entry.name);
          if (f.stat.size > 32*1024*1024) {skipped++; continue;}
          const n = stripSystem(JSON.parse(await f.handle.readFile("utf8")), id);
          if (!n) {skipped++; continue;}
          if (!n.attachment && n.bodyFile !== undefined) {
            if (!validBodyName(id, n.bodyFile)) {skipped++; continue;}
            const body = await openRegular(bodyDir,n.bodyFile);
            try {
              if (body.stat.size > 32*1024*1024) {skipped++; continue;}
              const parsed = parsePage(await body.handle.readFile("utf8"));
              n.text = parsed.text;
              if (typeof parsed.meta.title === "string" && parsed.meta.title) n.title = parsed.meta.title;
              if (Array.isArray(parsed.meta.tags)) n.tags = parsed.meta.tags;
              if (Number.isSafeInteger(parsed.meta.rev)) n.rev = parsed.meta.rev;
            } finally {await body.handle.close();}
          }
          if (n.attachment && n.text === undefined) n.text = "";
          if (typeof n.text !== "string") {skipped++; continue;}
          notes.push({n, title:normal(n.title), body:normal(n.text), tags:normal((Array.isArray(n.tags)?n.tags:[]).join(" "))});
        } catch { skipped++; } finally { await f?.handle.close(); }
      }
      notes.sort((a,b) => String(b.n.fields?.modified ?? b.n.source.modified ?? "").localeCompare(String(a.n.fields?.modified ?? a.n.source.modified ?? "")) || a.n.title.localeCompare(b.n.title,"zh-CN") || a.n.id.localeCompare(b.n.id));
      const result = {key, notes, byId:new Map(notes.map(e=>[e.n.id,e.n])), wikis:[...new Set(notes.map(e=>e.n.source.wiki))].sort(), skipped};
      if (startedAt === generation) loaded = result;
      return result;
    })();
    try { return await loading; } finally { loading = null; }
  };
  const ranked = (notes, query, wiki, textOnly = false) => {
    const q = normal(short(query,400)).trim(), tokens = searchTerms(q);
    const rows = notes.filter(({n}) => (!wiki || n.source.wiki === wiki) && (!textOnly || !n.attachment && n.text.trim()));
    if (!q) return textOnly ? [] : rows.map(row=>({row,at:0}));
    return rows.flatMap((row,index) => {
      const {title,body,tags} = row;
      const phrase = body.indexOf(q);
      let score = (title === q ? 150 : title.includes(q) ? 85 : 0) + (tags.includes(q) ? 25 : 0) + (phrase >= 0 ? 35 : 0);
      let at = phrase >= 0 ? phrase : -1;
      let seen = 0;
      for (const token of tokens) {
        const pos = body.indexOf(token);
        const t = title.includes(token), g = tags.includes(token);
        if (t || g || pos >= 0) {
          seen++; score += (t ? 9 : 0)+(g ? 5 : 0)+(pos >= 0 ? 3 : 0);
          if (at < 0 || phrase < 0 && pos >= 0 && pos < at) at = pos;
        }
      }
      if (!score || (tokens.length >= 6 && seen < 2 && score < 25)) return [];
      return [{row,at:Math.max(0,at),score,index}];
    }).sort((a,b)=>b.score-a.score||a.index-b.index);
  };
  const get = async id => NOTE_ID.test(id ?? "") ? (await snapshot()).byId.get(id) ?? null : null;
  const raw = async id => {
    if (!NOTE_ID.test(id ?? "")) return null;
    try { return JSON.parse(await fs.readFile(path.join(noteDir, id + ".json"), "utf8")); }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
  };
  const invalidate = () => { generation += 1; loaded = undefined; };
  const save = async (record, body) => {
    const file = bodyName(record.id, record.format, record.rev);
    const page = encodePage(record, body);
    // A fresh body file per revision: overwriting the live body is never needed,
    // so a crash before the JSON rename leaves the previous commit fully intact.
    await writeAtomic(bodyDir, file, page);
    const meta = { ...record, bodyFile: file, updatedAt: new Date().toISOString() };
    try {
      await writeAtomic(noteDir, record.id + ".json", JSON.stringify(meta, null, 1) + "\n");
    } catch (error) {
      await fs.unlink(path.join(bodyDir, file)).catch(() => {});
      throw error;
    }
    if (record.bodyFile && record.bodyFile !== file) {
      await fs.unlink(path.join(bodyDir, record.bodyFile)).catch(() => {});
    }
    invalidate();
    scheduleIndex();
    return meta;
  };
 /** Append the pre-write content to the note's version log (best effort). */
  let indexTimer;
  const scheduleIndex = () => {
    clearTimeout(indexTimer);
    indexTimer = setTimeout(() => { void writeIndex().catch(() => {}); }, 1500);
    indexTimer.unref?.();
  };
  /** Regenerate the human-readable _index.md map (YAML header + [[links]]). */
  const writeIndex = async () => {
    invalidate();
    const { notes } = await snapshot();
    const textNotes = notes.map(({ n }) => n).filter((n) => !n.attachment).sort((a, b) => a.title.localeCompare(b.title, "zh-CN"));
    const lines = [
      "---",
      'type: "index"',
      `updated: ${yamlString(new Date().toISOString())}`,
      `pages: ${textNotes.length}`,
      "---",
      "",
      "# 东宫 Wiki 索引",
      "",
      `共 ${textNotes.length} 篇。此文件由存储层自动生成，修改笔记后约 2 秒更新。`,
      "",
    ];
    for (const note of textNotes) {
      const tags = (note.tags ?? []).length ? ` · ${note.tags.map((tag) => "#" + tag).join(" ")}` : "";
      lines.push(`- [[${note.title}]]${tags}`);
    }
    lines.push("");
    try { await writeAtomic(dataRoot, "_index.md", lines.join("\n")); } catch { /* the map is advisory */ }
  };

  // A failed snapshot aborts the destructive write that follows: losing the old
  // version is worse than refusing the edit. Trim + write is one atomic rename.
  const saveVersion = async (record, body, reason) => {
    await fs.mkdir(versionsDir, { recursive: true, mode: 0o700 });
    const line = JSON.stringify({
      rev: record.rev ?? 1, title: record.title, tags: record.tags ?? [],
      savedAt: new Date().toISOString(), reason: reason ?? "update", text: String(body ?? ""), format: record.format ?? "markdown",
    });
    const file = path.join(versionsDir, `${record.id}.jsonl`);
    let lines = [];
    try { lines = (await fs.readFile(file, "utf8")).split("\n").filter(Boolean); }
    catch (error) { if (error.code !== "ENOENT") throw dataError("无法读取历史版本，已中止写入", "version-failed"); }
    lines.push(line);
    const kept = lines.slice(-VERSIONS_KEPT);
    await writeAtomic(versionsDir, `${record.id}.jsonl`, kept.join("\n") + "\n");
  };
  let writeChain = Promise.resolve();
  // Cross-process guard: a lock file inside the store root. Writes are short, so a
  // stale lock (older than 30s or owned by a dead pid) is safe to break.
  const lockPath = path.join(dataRoot, "write.lock");
  const LOCK_TTL_MS = 30_000, LOCK_WAIT_MS = 15_000;
  const pidAlive = (pid) => {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
  };
  const acquireLock = async () => {
    await fs.mkdir(dataRoot, { recursive: true, mode: 0o700 });
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        const handle = await fs.open(lockPath, "wx", 0o600);
        try { await handle.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() })); } finally { await handle.close(); }
        return;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        let info = null;
        try { info = JSON.parse(await fs.readFile(lockPath, "utf8")); } catch { /* unreadable lock counts as stale */ }
        const stale = !info || Date.now() - Number(info.at ?? 0) > LOCK_TTL_MS || (Number.isInteger(info.pid) && !pidAlive(info.pid));
        if (stale) { await fs.unlink(lockPath).catch(() => {}); continue; }
        if (Date.now() > deadline) throw dataError("其他进程正在写入知识库，请稍后重试", "locked");
        await new Promise((resolve) => setTimeout(resolve, 25 + Math.floor(Math.random() * 50)));
      }
    }
  };
  const releaseLock = async () => { await fs.unlink(lockPath).catch(() => {}); };
  // Every mutating operation runs through one promise chain and one file lock:
  // read-check-snapshot-write becomes a single critical section, even across processes.
  const serial = (fn) => {
    const guarded = async () => {
      await acquireLock();
      try { return await fn(); } finally { await releaseLock(); }
    };
    const run = writeChain.then(guarded, guarded);
    writeChain = run.then(() => {}, () => {});
    return run;
  };
  const revOf = (record) => (Number.isSafeInteger(record?.rev) && record.rev > 0 ? record.rev : 1);
  const checkRev = (current, expectedRev, action) => {
    if (expectedRev === undefined || expectedRev === null) return;
    if (!Number.isSafeInteger(expectedRev) || expectedRev < 1) throw dataError("expectedRev 必须是正整数", "bad-rev");
    if (revOf(current) !== expectedRev) throw dataError(`笔记已被修改（当前版本 ${revOf(current)}，你读到的是 ${expectedRev}）；请重新读取后再${action}`, "conflict");
  };
  const readableBody = (current, old) => {
    if (current.bodyFile && !old) throw dataError("正文无法读取，已中止写入以避免覆盖", "unsafe-file");
    return old?.text ?? "";
  };
  const encodeIfPossible = (record, body) => { try { return encodePage(record, body); } catch { return null; } };

  // TiddlyWiki 风格的时间戳（YYYYMMDDhhmmssSSS），和导入笔记的 fields.created 同一格式。
  const stampNow = () => {
    const d = new Date();
    const p = (value, length = 2) => String(value).padStart(length, "0");
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}${p(d.getMilliseconds(), 3)}`;
  };

  const createLocked = async ({ title, text: content, tags, source = "手动新建", rev, derivedFrom } = {}) => {
    const cleanTitle = titleOf(title), body = text(content);
    const cleanTags = tagsOf(tags) ?? [];
    const all = (await snapshot()).notes;
    const same = all.filter(({ n }) => n.title === cleanTitle);
    if (same.length) {
      const existing = same[0].n;
      if (existing.text === body && JSON.stringify(existing.tags ?? []) === JSON.stringify(cleanTags)) return { note: existing, reused: true };
      throw dataError(`已存在同名笔记「${cleanTitle}」；要修改请传它的 id`, "conflict");
    }
    const id = randomBytes(16).toString("hex");
    const record = { id, title: cleanTitle, format: "markdown", tags: cleanTags,
      source: { wiki: "main", note: source }, fields: { created: stampNow() }, rev: Number.isSafeInteger(rev) && rev > 0 ? rev : 1,
      ...(Array.isArray(derivedFrom) && derivedFrom.length ? { derivedFrom } : {}) };
    const saved = await save(record, body);
    return { note: { ...saved, text: body }, reused: false };
  };

  const updateLocked = async (id, { title, text: content, tags, expectedRev, reason } = {}) => {
    const current = await raw(id);
    if (!current) throw dataError("笔记不存在或已删除", "not-found");
    checkRev(current, expectedRev, "写");
    const old = await get(id);
    const previousBody = readableBody(current, old);
    const nextTitle = title === undefined ? current.title : titleOf(title);
    if (nextTitle !== current.title) {
      const clash = (await snapshot()).notes.find(({ n }) => n.id !== id && n.title === nextTitle);
      if (clash) throw dataError(`已存在同名笔记「${nextTitle}」`, "conflict");
    }
    const record = { ...current, title: nextTitle, tags: tags === undefined ? current.tags : tagsOf(tags), rev: revOf(current) + 1 };
    const body = content === undefined ? previousBody : text(content);
    // 标题、标签、正文都没变的写入是空操作：不升版本，也不该在历史里留一条同内容的快照。
    if (nextTitle === current.title && sameTags(record.tags, current.tags) && body === previousBody) {
      return { ...(old ?? current), text: previousBody };
    }
    await saveVersion(current, previousBody, reason ?? "update");
    const saved = await save(record, body);
    return { ...saved, text: body };
  };

  const appendLocked = async (id, { text: content, heading } = {}) => {
    const current = await raw(id);
    if (!current) throw dataError("笔记不存在或已删除", "not-found");
    const old = await get(id);
    const addition = text(content);
    if (!addition.trim()) throw dataError("追加内容不能为空", "bad-body");
    let body = readableBody(current, old);
    const h = typeof heading === "string" && heading.trim() ? heading.trim().replace(/^#+\s*/, "") : "";
    if (h) {
      const lines = body.split("\n");
      const start = lines.findIndex((line) => /^#{1,6}\s+/.test(line) && line.replace(/^#{1,6}\s+/, "").trim() === h);
      if (start >= 0) {
        let end = lines.length;
        for (let i = start + 1; i < lines.length; i += 1) if (/^#{1,6}\s+/.test(lines[i])) { end = i; break; }
        const marker = `\n\n${addition.replace(/^\n+/, "").replace(/\n+$/, "")}\n`;
        body = lines.slice(0, end).join("\n").replace(/\s*$/, "") + marker + (end < lines.length ? "\n" + lines.slice(end).join("\n") : "");
      } else {
        body = body.replace(/\s*$/, "") + `\n\n## ${h}\n\n` + addition.replace(/^\n+/, "").replace(/\n+$/, "") + "\n";
      }
    } else {
      body = body.replace(/\s*$/, "") + "\n\n" + addition.replace(/^\n+/, "").replace(/\n+$/, "") + "\n";
    }
    return updateLocked(id, { text: body, expectedRev: revOf(current) });
  };

  const removeLocked = async (id, { expectedRev } = {}) => {
    const current = await raw(id);
    if (!current) throw dataError("笔记不存在或已删除", "not-found");
    checkRev(current, expectedRev, "删除");
    const body = await get(id);
    const deletedBody = readableBody(current, body);
    const ext = typeof current.bodyFile === "string" ? path.extname(current.bodyFile) : "";
    const safeName = ext && validBodyName(id, current.bodyFile) ? current.bodyFile : null;
    await saveVersion(current, deletedBody, "deleted");
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const tombstone = { ...current, deletedAt: new Date().toISOString(), deletedBody };
    await writeAtomic(path.join(dataRoot, "trash"), `${stamp}-${id}.json`, JSON.stringify(tombstone, null, 1) + "\n");
    await fs.unlink(path.join(noteDir, id + ".json"));
    if (safeName) await fs.unlink(path.join(bodyDir, safeName)).catch((error) => { if (error.code !== "ENOENT") throw error; });
    invalidate();
    scheduleIndex();
    return { id, title: current.title, deletedAt: tombstone.deletedAt };
  };

  const restoreLocked = async (id) => {
    const trashDir = path.join(dataRoot, "trash");
    if (await raw(id)) throw dataError("同 id 的笔记仍然存在，不能恢复", "conflict");
    let names = [];
    try { names = (await fs.readdir(trashDir)).filter((name) => name.endsWith(`-${id}.json`)).sort().reverse(); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    if (!names.length) throw dataError("回收站里没有这篇笔记", "not-found");
    const tombstone = JSON.parse(await fs.readFile(path.join(trashDir, names[0]), "utf8"));
    const { deletedAt, deletedBody, ...record } = tombstone;
    const clash = (await snapshot()).notes.find(({ n }) => n.id !== id && n.title === record.title);
    if (clash) throw dataError(`已存在同名笔记「${record.title}」，请先改名再恢复`, "conflict");
    const saved = await save({ ...record, rev: revOf(record) + 1 }, deletedBody ?? "");
    let warning;
    try { await fs.unlink(path.join(trashDir, names[0])); } catch { warning = "笔记已恢复，但回收站副本未能清理"; }
    return { ...saved, text: deletedBody ?? "", ...(warning ? { warning } : {}) };
  };

  const renameLocked = async (id, { title, updateRefs = true } = {}) => {
    const current = await get(id);
    if (!current) throw dataError("笔记不存在或已删除", "not-found");
    const nextTitle = titleOf(title);
    if (nextTitle === current.title) return { id, title: nextTitle, refsUpdated: 0, refsSkipped: 0 };
    const clash = (await snapshot()).notes.find(({ n }) => n.id !== id && n.title === nextTitle);
    if (clash) throw dataError(`已存在同名笔记「${nextTitle}」`, "conflict");
    const oldTitle = current.title;
    const renamed = await updateLocked(id, { title: nextTitle, expectedRev: revOf(current) });
    let refsUpdated = 0, refsSkipped = 0;
    if (updateRefs) {
      for (const { n } of (await snapshot()).notes) {
        if (n.id === id || n.attachment || n.source.wiki !== current.source.wiki) continue;
        const { out, changed } = rewriteLinks(n.text, oldTitle, nextTitle);
        if (!changed) continue;
        const fresh = await get(n.id);
        if (!fresh) { refsSkipped += 1; continue; }
        const again = rewriteLinks(fresh.text, oldTitle, nextTitle);
        if (!again.changed) continue;
        try { await updateLocked(n.id, { text: again.out, expectedRev: revOf(fresh) }); refsUpdated += 1; }
        catch { refsSkipped += 1; }
      }
    }
    return { id, title: renamed.title, rev: renamed.rev, refsUpdated, refsSkipped };
  };
  const splitLocked = async (id, { maxBytes = MAX_PAGE_BYTES } = {}) => {
    const note = await get(id);
    if (!note) throw dataError("笔记不存在或已删除", "not-found");
    const limit = Number.isSafeInteger(maxBytes) && maxBytes >= 1024 ? Math.min(maxBytes, MAX_PAGE_BYTES) : MAX_PAGE_BYTES;
    const budget = Math.max(512, limit - 2500);
    const chunks = [];
    let current = [];
    let size = 0;
    const flush = () => { if (current.length) { chunks.push(current.join("\n")); current = []; size = 0; } };
    for (const line of note.text.split("\n")) {
      const bytes = Buffer.byteLength(line, "utf8") + 1;
      if (bytes > budget) {
        flush();
        let piece = "", pieceSize = 0;
        for (const ch of Array.from(line)) {
          const b = Buffer.byteLength(ch, "utf8");
          if (pieceSize + b > budget) { chunks.push(piece); piece = ""; pieceSize = 0; }
          piece += ch;
          pieceSize += b;
        }
        if (piece) chunks.push(piece);
        continue;
      }
      if (size + bytes > budget) flush();
      current.push(line);
      size += bytes;
    }
    flush();
    if (chunks.length < 2) throw dataError("内容未超过单页上限，不需要拆分", "not-needed");
    const total = chunks.length;
    const base = note.title.replace(/\s*·\s*\d+\/\d+$/, "");
    const taken = new Set((await snapshot()).notes.filter(({ n }) => n.id !== id).map(({ n }) => n.title));
    const titles = [];
    for (let i = 0; i < total; i += 1) {
      let candidate = `${base} · ${i + 1}/${total}`.slice(0, MAX_TITLE);
      let suffix = 2;
      while (taken.has(candidate)) candidate = `${base} · ${i + 1}/${total} (${suffix++})`.slice(0, MAX_TITLE);
      taken.add(candidate);
      titles.push(candidate);
    }
    const bodies = chunks.map((chunk, i) => {
      const nav = i === 0
        ? `后续：[[${titles[1]}]]`
        : `上一页：[[${titles[i - 1]}]]` + (i < total - 1 ? ` · 下一页：[[${titles[i + 1]}]]` : ` · 回到开头：[[${titles[0]}]]`);
      return `${chunk}\n\n---\n${nav}\n`;
    });
    // Validate every page byte size before touching the original note.
    bodies.forEach((body, i) => {
      const probe = { id, title: titles[i], tags: note.tags ?? [], rev: 1, updatedAt: new Date().toISOString(), source: note.source, format: "markdown" };
      const bytes = Buffer.byteLength(frontmatterOf(probe) + body, "utf8");
      if (bytes > limit) throw dataError(`拆分第 ${i + 1} 页仍超过上限（${bytes} 字节），请减小 maxBytes 或精简正文`, "too-large");
    });
    const entries = [];
    try {
      for (let i = 1; i < total; i += 1) {
        const made = await createLocked({ title: titles[i], text: bodies[i], tags: note.tags, source: `${note.source?.note ?? "拆分"} · 续页` });
        entries.push({ id: made.note.id, title: titles[i], body: bodies[i], fresh: !made.reused });
      }
      const saved = await updateLocked(id, { title: titles[0], text: bodies[0], reason: "split" });
      entries.unshift({ id, title: saved.title, body: bodies[0], fresh: false });
      if (saved.title !== note.title) {
        for (const { n } of (await snapshot()).notes) {
          if (n.id === id || n.attachment || n.source.wiki !== note.source.wiki) continue;
          const { out, changed } = rewriteLinks(n.text, note.title, titles[0]);
          if (!changed) continue;
          const fresh = await get(n.id);
          if (!fresh) continue;
          const again = rewriteLinks(fresh.text, note.title, titles[0]);
          if (again.changed) await updateLocked(n.id, { text: again.out, expectedRev: revOf(fresh) }).catch(() => {});
        }
      }
    } catch (error) {
      for (const entry of entries) {
        if (!entry.fresh) continue;
        try {
          const meta = await raw(entry.id);
          await fs.unlink(path.join(noteDir, entry.id + ".json")).catch(() => {});
          if (meta?.bodyFile) await fs.unlink(path.join(bodyDir, meta.bodyFile)).catch(() => {});
        } catch { /* best-effort compensation */ }
      }
      invalidate();
      throw error;
    }
    return { originalId: id, parts: entries.map((entry) => ({ id: entry.id, title: entry.title, bytes: Buffer.byteLength(entry.body, "utf8") })) };
  };


  return {
    get,
    async allNotes() { return (await snapshot()).notes.map(({n})=>n); },
    async titles(ids) {
      const {byId}=await snapshot();
      return Object.fromEntries(ids.flatMap(id=>byId.has(id)?[[id,byId.get(id).title]]:[]));
    },
    async list({query,wiki,tag,offset,limit}={}) {
      const {notes,wikis,skipped} = await snapshot();
      const tagged = typeof tag === "string" && tag ? notes.filter(({n}) => (n.tags ?? []).includes(tag)) : notes;
      const found = ranked(tagged,query,short(wiki,180)), start = clamp(offset,0,0,100000);
      return {items:found.slice(start,start+clamp(limit,35,1,100)).map(({row,at})=>summary(row.n,row.n.text.slice(Math.max(0,at-48),at+145))),total:found.length,wikis,skipped};
    },
    // 组合筛选先于排序和分页；只返回表格需要的字段，不返回正文。
    async query({tags=[],notTags=[],linksTo=[],fields=[],sort="title",limit=500,offset=0}={}) {
      const {notes} = await snapshot();
      const wanted = (Array.isArray(tags) ? tags : []).map(value => String(value ?? "").trim()).filter(Boolean);
      const excluded = (Array.isArray(notTags) ? notTags : []).map(value => String(value ?? "").trim()).filter(Boolean);
      const match = (names, pattern) => pattern.endsWith("*")
        ? names.some(name => name === pattern.slice(0,-1) || name.startsWith(pattern.slice(0,-1) + "/"))
        : names.includes(pattern);
      const rows = [];
      for (const row of notes) {
        const {n} = row;
        if (n.attachment) continue;
        const names = Array.isArray(n.tags) ? n.tags : [];
        if (wanted.length && !wanted.every(pattern => match(names,pattern))) continue;
        if (excluded.some(pattern => match(names,pattern))) continue;
        if (!fields.every(({name,value}) => {
          const actual = fieldValues(n, name);
          return value === undefined ? actual.length > 0 : actual.includes(normal(value).trim());
        })) continue;
        if (linksTo.length) {
          const links = row.links ??= wikiLinkTitles(n.text);
          if (!linksTo.every(title => title !== n.title && links.has(title))) continue;
        }
        rows.push(n);
      }
      rows.sort(sort === "updated"
        ? (a,b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")) || a.title.localeCompare(b.title,"zh-CN")
        : (a,b) => a.title.localeCompare(b.title,"zh-CN"));
      const start = Number.isSafeInteger(offset) ? Math.max(0, offset) : 0;
      return {total: rows.length, items: rows.slice(start,start+clamp(limit,500,1,2000)).map(n => ({
        id: n.id, title: n.title, tags: Array.isArray(n.tags) ? n.tags.slice() : [], format: n.format ?? "markdown",
        fields: {
          author: authorOf(n),
          link: typeof n.fields?.link === "string" ? n.fields.link : "",
          caption: typeof n.fields?.caption === "string" ? n.fields.caption : "",
        },
        modified: noteStamp(n), updatedAt: n.updatedAt ?? "",
      }))};
    },
    async tagCounts({wiki}={}) {
      const {notes} = await snapshot();
      const counts = new Map();
      for (const {n} of notes) {
        if (wiki && n.source.wiki !== wiki) continue;
        for (const name of new Set(Array.isArray(n.tags) ? n.tags : [])) {
          if (typeof name !== "string" || !name) continue;
          counts.set(name, (counts.get(name) ?? 0) + 1);
        }
      }
      return [...counts].map(([name,count]) => ({name,count})).sort((a,b) => b.count-a.count || a.name.localeCompare(b.name,"zh-CN"));
    },
    async search(query,{limit}={}) {
      return ranked((await snapshot()).notes,query,"",true).slice(0,clamp(limit,8,1,20)).map(({row,at})=>({...row.n, excerpt:row.n.text.slice(Math.max(0,at-230),at+1750)}));
    },
    async resolve(title,wiki) {
      if (typeof title !== "string" || title.length > 800) return null;
      const all = (await snapshot()).notes;
      const same = all.filter(row=>row.n.title===title);
      return same.find(row=>row.n.source.wiki===wiki)?.n ?? (same.length===1 ? same[0].n : null);
    },
    async backlinks(id) {
      const note = await get(id);
      if (!note) return {items:[]};
      const {notes} = await snapshot();
      const items = [];
      for (const row of notes) {
        const {n} = row;
        if (n.id === id || n.attachment || n.source.wiki !== note.source.wiki) continue;
        if ((row.links ??= wikiLinkTitles(n.text)).has(note.title)) items.push(summary(n));
        if (items.length >= 50) break;
      }
      return {items};
    },
    async asset(id) {
      const n = await get(id);
      const file = normalizeAssetName(n?.attachment?.file);
      if (!file) return null;
      try { return {...await openRegular(assetDir,file), title:n.title,mime:n.attachment.mime}; }
      catch(error) { if(["ENOENT","ELOOP","unsafe-file"].includes(error.code)) return null; throw error; }
    },
    async create(input = {}) { return serial(() => createLocked(input)); },
    async update(id, options = {}) { return serial(() => updateLocked(id, options)); },
    async append(id, options = {}) { return serial(() => appendLocked(id, options)); },
    async remove(id, options = {}) { return serial(() => removeLocked(id, options)); },
    async restore(id) { return serial(() => restoreLocked(id)); },
    async rename(id, options = {}) { return serial(() => renameLocked(id, options)); },
    async split(id, options = {}) { return serial(() => splitLocked(id, options)); },
    async trash() {
      const trashDir = path.join(dataRoot, "trash");
      let names = [];
      try { names = (await fs.readdir(trashDir)).filter((name) => name.endsWith(".json")).sort().reverse(); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      const items = [];
      for (const name of names.slice(0, 100)) {
        try { const row = JSON.parse(await fs.readFile(path.join(trashDir, name), "utf8"));
          items.push({ id: row.id, title: row.title, deletedAt: row.deletedAt }); } catch { /* skip damaged */ }
      }
      return { items };
    },
    async reindex() { await writeIndex(); return { ok: true }; },
    async history(id) {
      if (!NOTE_ID.test(id ?? "")) return { items: [] };
      let lines = [];
      try { lines = (await fs.readFile(path.join(versionsDir, `${id}.jsonl`), "utf8")).split("\n").filter(Boolean); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      const rows = lines.flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
      const present = await get(id).catch(() => null);
      const currentBody = typeof present?.text === "string" ? present.text : null;
      // 每版都和上一版比一次：只改标签/标题的版本正文与上一版一致，界面上要能说明白，
      // 否则用户点开几个版本会看到一模一样的内容。
      const items = rows.map((row, index) => {
        const body = row.text;
        const bodyText = String(body ?? "");
        const prev = index > 0 ? rows[index - 1] : null;
        const tags = Array.isArray(row.tags) ? row.tags : [];
        const item = { rev: row.rev, title: row.title, tags, savedAt: row.savedAt, reason: row.reason, format: row.format ?? "markdown", chars: bodyText.length };
        if (prev) {
          item.prevRev = prev.rev;
          item.sameBodyAsPrev = String(prev.text ?? "") === bodyText;
          const prevTags = Array.isArray(prev.tags) ? prev.tags : [];
          const added = tags.filter((tag) => !prevTags.includes(tag));
          const removed = prevTags.filter((tag) => !tags.includes(tag));
          if (added.length || removed.length) item.tagDiff = { added, removed };
        }
        if (currentBody !== null) item.sameBodyAsCurrent = currentBody === bodyText;
        return item;
      });
      return { items: items.reverse() };
    },
    async version(id, rev) {
      const { items } = await this.history(id);
      if (!items.some((item) => item.rev === rev)) return null;
      const lines = (await fs.readFile(path.join(versionsDir, `${id}.jsonl`), "utf8")).split("\n").filter(Boolean);
      let found = null;
      for (const line of lines) {
        try { const row = JSON.parse(line); if (row.rev === rev) found = row; } catch { /* skip damaged line */ }
      }
      return found;
    },
    async revert(id, rev, expectedRev) {
      return serial(async () => {
        const version = await this.version(id, rev);
        if (!version) throw dataError("没有这个历史版本", "not-found");
        return updateLocked(id, { title: version.title, text: version.text, tags: version.tags, expectedRev, reason: `revert to rev ${rev}` });
      });
    },
  };
}
