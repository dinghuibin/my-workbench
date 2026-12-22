/** Read-through view over the raw layer and the curated layer.
 *  Search prefers curated pages; get/resolve/backlinks fall through to raw.
 *  Writes always go to the raw store by design. */
const tag = (note, layer) => note ? { ...note, layer } : null;

export function createLayered({ raw, curated }) {
  const curatedIds = new Set();
  const refreshIds = async () => {
    if (curatedIds.size) return;
    for (const note of await curated.allNotes()) curatedIds.add(note.id);
  };
  return {
    async get(id) {
      const found = await curated.get(id);
      if (found) return tag(found, "curated");
      return tag(await raw.get(id), "raw");
    },
    async resolve(title, wiki) {
      return tag(await curated.resolve(title), "curated") ?? tag(await raw.resolve(title, wiki), "raw");
    },
    async search(query, { limit } = {}) {
      const want = Number.isSafeInteger(limit) ? limit : 8;
      const curatedHits = (await curated.search(query, { limit: want })).map((n) => tag(n, "curated"));
      const threshold = Math.min(3, want);
      if (curatedHits.length >= threshold) return curatedHits;
      const seen = new Set(curatedHits.map((n) => n.id));
      const rawHits = (await raw.search(query, { limit: want })).map((n) => tag(n, "raw")).filter((n) => !seen.has(n.id));
      return [...curatedHits, ...rawHits].slice(0, want);
    },
    async allNotes() {
      return [...(await curated.allNotes()).map((n) => tag(n, "curated")), ...(await raw.allNotes()).map((n) => tag(n, "raw"))];
    },
    async list({ query, wiki, tag, offset, limit } = {}) {
      await refreshIds();
      const size = Math.min(Number.isSafeInteger(limit) && limit > 0 ? limit : 35, 100);
      const start = Math.max(0, Number.isSafeInteger(offset) ? offset : 0);
      const [curatedHead, rawHead] = await Promise.all([
        curated.list({ query, wiki, tag, offset: 0, limit: 1 }),
        raw.list({ query, wiki, tag, offset: 0, limit: 1 }),
      ]);
      const curatedTotal = curatedHead.total;
      const total = curatedTotal + rawHead.total;
      const items = [];
      if (start < curatedTotal) {
        const page = await curated.list({ query, wiki, tag, offset: start, limit: size });
        items.push(...page.items.map((item) => ({ ...item, layer: "curated" })));
        if (items.length < size) {
          const follow = await raw.list({ query, wiki, tag, offset: 0, limit: size - items.length });
          items.push(...follow.items.map((item) => ({ ...item, layer: "raw" })));
        }
      } else {
        const page = await raw.list({ query, wiki, tag, offset: start - curatedTotal, limit: size });
        items.push(...page.items.map((item) => ({ ...item, layer: "raw" })));
      }
      return { items, total, wikis: [...new Set([...curatedHead.wikis, ...rawHead.wikis])], skipped: curatedHead.skipped + rawHead.skipped };
    },
    async titles(ids) {
      return { ...(await raw.titles(ids)), ...(await curated.titles(ids)) };
    },
    async backlinks(id) {
      // 同名两层是两个 id：只查当前 id 会漏掉指向另一层的引用。
      const note = await this.get(id);
      const ids = [id];
      if (note) {
        const other = note.layer === "curated"
          ? await raw.resolve(note.title, note.source?.wiki)
          : await curated.resolve(note.title, note.source?.wiki);
        if (other && other.id !== id) ids.push(other.id);
      }
      const items = [];
      for (const target of ids) {
        items.push(...(await curated.backlinks(target)).items, ...(await raw.backlinks(target)).items);
      }
      const seen = new Set();
      return { items: items.filter((item) => (seen.has(item.id) ? false : (seen.add(item.id), true))) };
    },
  };
}
