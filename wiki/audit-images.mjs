// 审计历史版本里的外链图片有没有被覆盖：快照只存链接，链接指向的对象被改写后，
// 旧版本就会显示新图（Kyy 的 10.jpg 就是例子）。用法：node audit-images.mjs [数据目录]
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(process.argv[2] ?? process.env.DONGGONG_WIKI_DATA ?? fileURLToPath(new URL("../donggong-wiki-data/", import.meta.url)));
const versionsDir = path.join(root, "versions");
const imageRE = /!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/g;

const snapshots = [];
const urls = new Set();
for (const name of await fs.readdir(versionsDir).catch(() => [])) {
  if (!name.endsWith(".jsonl")) continue;
  const lines = (await fs.readFile(path.join(versionsDir, name), "utf8")).split("\n").filter(Boolean);
  for (const line of lines) {
    let row; try { row = JSON.parse(line); } catch { continue; }
    const found = [...String(row.text ?? "").matchAll(imageRE)].map(match => match[1]);
    for (const url of found) urls.add(url);
    if (found.length) snapshots.push({ id: name.slice(0, -6), rev: row.rev, savedAt: row.savedAt, urls: found });
  }
}

const modified = new Map();
const queue = [...urls];
await Promise.all(Array.from({ length: 12 }, async () => {
  for (;;) {
    const url = queue.shift();
    if (!url) return;
    try { const res = await fetch(url, { method: "HEAD" }); const at = Date.parse(res.headers.get("last-modified") ?? ""); if (Number.isFinite(at)) modified.set(url, at); }
    catch { /* 拿不到时间就跳过 */ }
  }
}));

const drift = [];
for (const snap of snapshots) {
  const at = Date.parse(snap.savedAt ?? "");
  if (!Number.isFinite(at)) continue;
  for (const url of snap.urls) {
    const changed = modified.get(url);
    if (changed && changed - at > 120_000) drift.push({ id: snap.id, rev: snap.rev, savedAt: snap.savedAt, image: url, replacedAt: new Date(changed).toISOString() });
  }
}
console.log(`快照 ${snapshots.length} 条 / 外链图片 ${urls.size} 个 / 被覆盖后仍被引用 ${drift.length} 处`);
for (const row of drift) console.log(`${row.id} rev ${row.rev} · 快照 ${row.savedAt} · ${row.image} 已在 ${row.replacedAt} 被覆盖`);