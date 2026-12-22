// 我的书架 → 东宫 Wiki 的书页夹具。
// 标题/正文/标签只在这里定义一次：别的插件（书架）只传书目元数据，不自己拼 Markdown。
// 书架的书页不带阅读状态：进度只存在书架里（Ongoing 已于 2026-12-12 取消）。
export const BOOK_NOTE_TAGS = Object.freeze(["Book", "ws/国子监"]);

const strip = (value) => String(value ?? "").replace(/\s+/gu, " ").trim();

// 目录里这几条是排版垃圾，不是章节：放进书页只会占位置。
const TOC_NOISE = /^(目录|目\s*录|封面|封底|扉页|版权|版权页|书名页|内容简介|内容提要|出版信息|出版说明)$/u;
const TOC_MAX = 300;

/** 《书名》：EPUB 里常常不带书名号，这里统一补上。 */
export function bookNoteTitle(raw) {
  const title = strip(raw);
  if (!title) throw new Error("书名不能为空");
  return /^《.*》$/u.test(title) ? title : `《${title}》`;
}

/** 只留一级/二级目录：更深的节次留给书架里的正文，不往书页里灌。 */
export function tocEntries(toc) {
  if (!Array.isArray(toc)) return [];
  const rows = [];
  for (const entry of toc) {
    const title = strip(entry?.title);
    const level = Number(entry?.level);
    if (!title || TOC_NOISE.test(title)) continue;
    if (level !== 1 && level !== 2) continue;
    rows.push({ title, level });
    if (rows.length >= TOC_MAX) break;
  }
  return rows;
}

/** 一条书页的正文：书目事实 → 目录（一级/二级）→ 留读书笔记的位置。 */
export function bookNoteText(book = {}, at = new Date()) {
  const day = at.toISOString().slice(0, 10);
  const authors = Array.isArray(book.authors) ? book.authors.map(strip).filter(Boolean) : [];
  const chapters = Number(book.chapters);
  const chars = Number(book.chars);
  const source = `> 由「我的书架」导入（${day}）${book.id ? ` · 书架 id \`${strip(book.id)}\`` : ""}`;
  const lines = [];
  if (authors.length) lines.push(`- 作者：${authors.join("、")}`);
  if (Number.isFinite(chapters) && chapters > 0) {
    const size = Number.isFinite(chars) && chars > 0 ? ` · 约 ${(chars / 10000).toFixed(1)} 万字` : "";
    lines.push(`- 章节：${chapters} 章${size}`);
  }
  if (book.language) lines.push(`- 语言：${strip(book.language)}`);
  if (book.isbn) lines.push(`- ISBN：${strip(book.isbn)}`);
  if (book.source) lines.push(`- 源文件：\`${strip(book.source).replace(/`/g, "")}\``);
  const toc = tocEntries(book.toc);
  if (toc.length + toc.filter((e) => e.level === 2).length >= 2) {
    lines.push("", "## 目录", "");
    for (const entry of toc) lines.push(`${entry.level === 2 ? "  " : ""}- ${entry.title}`);
  }
  // 出处放最末：正文留给书目、目录和读书笔记。
  lines.push("", "阅读进度以「我的书架」为准；读完之后，读书笔记补在下面。", "", source, "");
  return lines.join("\n");
}

/** 幂等：同名书页已存在就返回它，不覆盖用户改过的内容。 */
export async function upsertBookNote(store, book = {}) {
  const title = bookNoteTitle(book.title);
  const existing = await store.resolve(title, "main");
  if (existing) return { id: existing.id, title: existing.title, action: "exists" };
  const created = await store.create({
    title,
    text: bookNoteText(book),
    tags: [...BOOK_NOTE_TAGS],
    source: "我的书架导入",
  });
  return { id: created.note.id, title: created.note.title, action: created.reused ? "exists" : "created" };
}
