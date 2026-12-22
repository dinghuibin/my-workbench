import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { connect } from 'node:net';
import { request as httpRequest } from 'node:http';

// MacBook Pro（M5 / 32 GB）上的原生 ComfyUI：与 DeskOne 网关并列的另一种算力来源。
// 它只装了两套轻量档：Qwen-Image 2.1 六步蒸馏 LoRA、MOSS-Image SFT（25 步 / 4 步 LoRA）。
//
// 为什么走 SSH 隧道而不是直连局域网：这台笔记本在 Wi-Fi 上，实测直连会成批丢 SYN
// （连续几分钟 connect timeout / ECONNRESET），而 SSH 长连接内部重传能把同样的抖动吃掉。
// 顺带把 ComfyUI 留在 127.0.0.1，不对外监听。
export const MACBOOK_PROVIDER_LABEL = 'macbook';
export const macbookTunnelPort = () => Number(process.env.MY_WORKBENCH_MACBOOK_TUNNEL_PORT || 18189);
export const macbookHost = () => String(process.env.MY_WORKBENCH_MACBOOK_HOST || '');
// 插件侧访问的永远是隧道入口；远端端口固定是那台机器上的 ComfyUI。
export const macbookBase = () => String(process.env.MY_WORKBENCH_COMFYUI_MAC || `http://127.0.0.1:${macbookTunnelPort()}`).replace(/\/+$/, '');
export const macbookRegistry = JSON.parse(readFileSync(new URL('./workflows/macbook.json', import.meta.url), 'utf8'));

const tunnelAlive = (port) => new Promise((resolve) => {
  const socket = connect({ host: '127.0.0.1', port }, () => { socket.destroy(); resolve(true); });
  socket.setTimeout(1000);
  socket.on('timeout', () => { socket.destroy(); resolve(false); });
  socket.on('error', () => resolve(false));
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 隧道只在本插件进程活着的时候存在：笔记本休眠或 Wi-Fi 断开，ssh 自己退出，下一次请求会重新拉起来。
// 并发调用共享同一次启动（首次 await 之前就登记），否则两个请求会互相把对方刚拉起的进程杀掉。
const tunnelWaitMs = () => Number(process.env.MY_WORKBENCH_MACBOOK_TUNNEL_WAIT) || 8000;
export function createMacbookTunnel({ port = macbookTunnelPort(), host = macbookHost(), spawnImpl = spawn,
  probe = tunnelAlive, waitMs = tunnelWaitMs(), onWarn = null } = {}) {
  let child = null;
  let inflight = null;
  let disposed = false;
  let lastError = null;
  const warn = (message, error) => { try { onWarn?.(message, error); } catch { /* logging never breaks a render */ } };
  const start = () => {
    if (!host) throw new Error('请先设置 MY_WORKBENCH_MACBOOK_HOST');
    const proc = spawnImpl('ssh', ['-N', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new',
      '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3',
      '-o', 'ConnectTimeout=8', '-L', `127.0.0.1:${port}:127.0.0.1:8188`, host],
    { stdio: ['ignore', 'ignore', 'pipe'] });
    child = proc;
    // 闭包捕获具体进程：旧 ssh 的迟到 exit 不能把新进程的引用清掉。
    proc.on('error', (error) => { lastError = error?.message || 'ssh 启动失败'; warn('macbook tunnel failed to spawn', error); if (child === proc) child = null; });
    proc.on('exit', (code) => { if (code) { lastError = `ssh 退出码 ${code}`; warn(`macbook tunnel exited (${code})`, null); } if (child === proc) child = null; });
    try { proc.stderr?.on('data', (chunk) => { const text = String(chunk).trim().slice(0, 200); if (text) lastError = text; warn('macbook tunnel stderr', new Error(text)); }); } catch { /* ignore */ }
    return proc;
  };
  const ensure = () => {
    if (disposed) return Promise.resolve(false);
    // 已经有一次启动在跑：直接共享，不要重复探测后再杀掉它。
    if (inflight) return inflight;
    inflight = (async () => {
      if (await probe(port)) return true;
      if (disposed) return false;
      if (child) { try { child.kill('SIGTERM'); } catch { /* already gone */ } child = null; }
      start();
      const deadline = Date.now() + waitMs;
      while (Date.now() < deadline) {
        if (disposed) return false;
        if (await probe(port)) return true;
        await sleep(200);
      }
      warn('macbook tunnel did not come up', lastError ? new Error(lastError) : null);
      return false;
    })().finally(() => { inflight = null; });
    return inflight;
  };
  return {
    ensure,
    // 诊断用：最近一次失败原因（ssh stderr / 退出码）。
    lastError: () => lastError,
    dispose() {
      disposed = true;
      inflight = null;
      if (child) { try { child.kill('SIGTERM'); } catch { /* already gone */ } child = null; }
    },
  };
}

// 这台笔记本走 Wi-Fi：ComfyUI 关闭空闲连接时 undici 会复用一条已死的池化 socket，于是
// 「第一次 GET 成功、之后全 ECONNRESET」。改用 node:http + agent:false（每请求一条新连接），
// 与 curl 的行为一致；隧道已经吃掉大部分抖动，这里只保留 GET 的两次短重试兜底（取消即退出）。
const toResponse = (res) => {
  const headers = { get: (name) => { const value = res.headers[String(name).toLowerCase()]; return Array.isArray(value) ? value.join(', ') : (value ?? null); } };
  const chunks = [];
  const body = (async function* drain() { for await (const chunk of res) yield chunk; })();
  return {
    ok: res.statusCode >= 200 && res.statusCode < 300,
    status: res.statusCode,
    headers,
    body,
    async json() { for await (const chunk of res) chunks.push(chunk); return JSON.parse(Buffer.concat(chunks).toString('utf8')); },
  };
};
const abortError = () => Object.assign(new Error('请求被取消'), { name: 'AbortError' });
const once = (url, options) => new Promise((resolve, reject) => {
  const signal = options.signal;
  if (signal?.aborted) { reject(abortError()); return; }
  const target = new URL(url);
  const headers = { ...(options.headers || {}), connection: 'close' };
  if (options.body != null && !headers['Content-Type'] && !headers['content-type']) headers['content-type'] = 'application/json';
  let settled = false;
  const request = httpRequest({
    hostname: target.hostname, port: target.port || 80, path: target.pathname + target.search,
    method: options.method || 'GET', headers, agent: false,
  }, (res) => {
    // 响应头到达即摘掉监听：之后的取消交给响应体自身的关闭。
    if (settled) return;
    settled = true;
    signalCleanup();
    resolve(toResponse(res));
  });
  let signalCleanup = () => {};
  // destroy(error) also emits an error on ClientRequest, even when the promise is already rejected.
  request.on('error', (error) => { if (settled) return; settled = true; signalCleanup(); reject(error); });
  if (signal) {
    // 取消可能来自 8s 超时定时器：settle 之后再触发不能把异常抛进 timer 回调（那会变成 uncaught）。
    const abort = () => {
      if (settled) return;
      settled = true;
      signalCleanup();
      const error = abortError();
      try { request.destroy(error); } catch { /* 已关闭 */ }
      reject(error);
    };
    signal.addEventListener('abort', abort, { once: true });
    signalCleanup = () => signal.removeEventListener('abort', abort);
    if (signal.aborted) { abort(); return; }
  }
  if (options.body != null) request.write(options.body);
  request.end();
});
export const macbookFetch = async (url, options = {}) => {
  const method = String(options.method || 'GET').toUpperCase();
  const attempts = method === 'GET' || method === 'HEAD' ? 3 : 1;
  const signal = options.signal;
  const aborted = () => signal?.aborted === true;
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt) {
      if (aborted()) throw abortError();
      await sleep(400 * attempt);
      if (aborted()) throw abortError();
    }
    try { return await once(url, options); } catch (error) { if (error?.name === 'AbortError') throw error; lastError = error; }
  }
  throw lastError;
};
