import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { macbookFetch } from './macbook.js';

test('an already-aborted request rejects without emitting an uncaught error', async () => {
  await assert.rejects(macbookFetch('http://127.0.0.1:1/', { signal: AbortSignal.abort() }), { name: 'AbortError' });
  await new Promise(setImmediate);
});

test('aborting an in-flight MacBook request does not retry or break later requests', async (t) => {
  let requests = 0;
  const server = createServer((req, res) => {
    requests++;
    if (req.url === '/health') res.end('{"ok":true}');
  });
  t.after(() => { server.close(); server.closeAllConnections(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const controller = new AbortController();
  const received = once(server, 'request');
  const pending = macbookFetch(`${base}/wait`, { signal: controller.signal });
  await received;
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.deepEqual(await (await macbookFetch(`${base}/health`)).json(), { ok: true });
  assert.equal(requests, 2);
});
