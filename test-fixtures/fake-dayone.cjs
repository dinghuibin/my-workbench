#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (process.env.FAKE_LOG) fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(args) + '\n');
const rest = args[0] === '--profile' ? args.slice(2) : args;
const fieldOf = (name) => { const i = rest.indexOf(name); return i < 0 ? '' : rest[i + 1]; };
const out = (value) => { process.stdout.write(JSON.stringify(value)); };
if (rest[0] === 'list' && rest[1] === 'journals') {
  out({ ok: true, count: 2, items: [{ id: 'J1', name: '本子', encryption: 'plaintext', is_shared: false, created_at: 1600000000000 }, { id: 'J2', name: 'b64abc', encryption: { vault: {} }, is_shared: false }] });
} else if (rest[0] === 'list' && rest[1] === 'entries') {
  if (fieldOf('--fields') === 'id') out({ ok: true, items: [{ id: 'E1' }, { id: 'E2' }], has_more: false, next_cursor: null });
  // E3 模拟「CLI 写进去的条目」：title 为空，正文首行才是标题。
  else out({ ok: true, count: 2, items: [{ id: 'E1', date: 1700000000000, title: 't', tags: ['a'], starred: false, body: '原正文' }, { id: 'E3', date: 1690000000000, title: '', body: '# 工作台写的\n\n正文', tags: [], starred: false }], has_more: false, next_cursor: null });
} else if (rest[0] === 'entry' && rest[1] === 'read') {
  out({ ok: true, journal_id: 'J1', entry_id: fieldOf('--entry-id'), entry: { id: fieldOf('--entry-id'), date: 1700000000000, title: 't', body: '原正文', tags: ['a'], starred: false, encrypted: true, timeZone: 'Asia/Shanghai' } });
} else if (rest[0] === 'entry' && rest[1] === 'write') {
  let body = '';
  process.stdin.on('data', (chunk) => { body += chunk; });
  process.stdin.on('end', () => { out({ ok: true, entry_id: fieldOf('--entry-id') || 'E9', queued: true, echo: body }); });
} else if (rest[0] === 'entry' && rest[1] === 'tag') {
  out({ ok: true, tags: ['b'] });
} else if (rest[0] === 'entry' && rest[1] === 'delete') {
  out({ ok: true, queued: true });
} else if (rest[0] === 'search' && rest[1] === 'entries') {
  out({ ok: true, count: 1, items: [{ id: 'E1', similarity: 0.87, item: { id: 'E1', date: 1700000000000, title: '命中', tags: [] } }] });
} else if (rest[0] === 'sync') {
  out({ ok: true, locked: false, fatal_error: null, resources: [] });
} else {
  process.stderr.write('fake cli: unknown command ' + rest.join(' ') + '\n');
  process.exit(3);
}
