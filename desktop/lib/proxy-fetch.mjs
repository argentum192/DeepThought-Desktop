// Zero-dependency HTTP CONNECT proxy-aware fetch() wrapper for Node.js 22+.
// Ensures Google AI Studio and custom HTTPS model endpoints seamlessly honor:
//   1. Explicit user-configured proxy URL (config.network.proxyUrl)
//   2. Standard environment variables (HTTPS_PROXY / HTTP_PROXY / NO_PROXY)
//   3. Windows system proxy auto-detection when env vars are absent

import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const WIN_PROXY_CACHE_TTL_MS = 5000;
const winProxyCache = new Map(); // targetProtocol -> { value, at }

export function normalizeProxyUrl(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  if (text.toLowerCase() === 'direct' || text.toLowerCase() === 'none') return 'direct';
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`;
  let url;
  try {
    url = new URL(withScheme);
  } catch {
    throw Object.assign(
      new Error('代理地址格式无效，请填写 http:// 或 https:// 代理地址'),
      { statusCode: 400 },
    );
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw Object.assign(
      new Error('代理地址仅支持 http:// 或 https:// 协议（例如 http://127.0.0.1:10808）'),
      { statusCode: 400 },
    );
  }
  if (!url.hostname) {
    throw Object.assign(new Error('代理地址缺少主机名'), { statusCode: 400 });
  }
  return url.href.replace(/\/+$/, '');
}

export function shouldBypassProxy(
  hostname,
  noProxyEnv = process.env.NO_PROXY || process.env.no_proxy || '',
) {
  const host = String(hostname || '').toLowerCase();
  if (!host || host === 'localhost' || host === '127.0.0.1' || host === '::1') return true;
  if (!noProxyEnv) return false;
  for (const raw of noProxyEnv.split(',')) {
    const rule = raw.trim().toLowerCase();
    if (!rule) continue;
    if (rule === '*') return true;
    const clean = rule.replace(/^\./, '');
    if (host === clean || host.endsWith('.' + clean)) return true;
  }
  return false;
}

export function getEnvProxyUrl(targetProtocol = 'https:', env = process.env) {
  const raw =
    targetProtocol === 'https:'
      ? env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || ''
      : env.HTTP_PROXY || env.http_proxy || '';
  if (!raw.trim()) return '';
  try {
    return normalizeProxyUrl(raw);
  } catch {
    return '';
  }
}

export function parseWindowsProxyRegOutput(stdout, targetProtocol = 'https:') {
  const text = String(stdout || '');
  const enabled = /ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(text);
  if (!enabled) return '';
  const m = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(text);
  if (!m) return '';
  let val = m[1].trim();
  if (val.includes('=')) {
    const pairs = Object.fromEntries(
      val
        .split(';')
        .map((s) => s.split('='))
        .filter((p) => p.length === 2)
        .map(([k, v]) => [k.trim().toLowerCase(), v.trim()]),
    );
    val =
      targetProtocol === 'http:'
        ? pairs.http || pairs.https || ''
        : pairs.https || pairs.http || '';
  }
  return val ? normalizeProxyUrl(val) : '';
}

/**
 * Read-only detection of native Windows IE/system proxy via reg.exe query.
 * Only runs on native win32; never reads Linux env markers or mount paths; never writes registry.
 * Degrades to '' on disabled proxy, timeout, unreadable registry or unsupported proxy strings.
 */
export async function detectWindowsSystemProxy({
  targetProtocol = 'https:',
  execRunner = execFileAsync,
  platform = process.platform,
  useCache = true,
} = {}) {
  if (platform !== 'win32') return '';

  const cacheKey = targetProtocol === 'http:' ? 'http:' : 'https:';
  if (useCache) {
    const hit = winProxyCache.get(cacheKey);
    if (hit && Date.now() - hit.at < WIN_PROXY_CACHE_TTL_MS) return hit.value;
  }

  let value = '';
  try {
    const { stdout } = await execRunner(
      'reg.exe',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { timeout: 2500, windowsHide: true },
    );
    value = parseWindowsProxyRegOutput(stdout, cacheKey);
  } catch {
    value = '';
  }
  if (useCache) winProxyCache.set(cacheKey, { value, at: Date.now() });
  return value;
}

export async function resolveEffectiveProxy(
  configuredProxy = '',
  targetUrl = 'https://generativelanguage.googleapis.com',
  { env = process.env, detectSystemProxy = detectWindowsSystemProxy } = {},
) {
  const target = new URL(targetUrl);
  if (shouldBypassProxy(target.hostname, env.NO_PROXY || env.no_proxy || '')) {
    return { url: '', source: 'bypass' };
  }

  const cfg = String(configuredProxy || '').trim();
  if (cfg) {
    const normalized = normalizeProxyUrl(cfg);
    if (normalized === 'direct') return { url: '', source: 'manual-direct' };
    return { url: normalized, source: 'manual' };
  }

  const fromEnv = getEnvProxyUrl(target.protocol, env);
  if (fromEnv && fromEnv !== 'direct') return { url: fromEnv, source: 'env' };

  const fromWin = await detectSystemProxy({ targetProtocol: target.protocol });
  if (fromWin && fromWin !== 'direct') return { url: fromWin, source: 'windows-system' };

  return { url: '', source: 'direct' };
}

function buildProxyAuthHeader(proxyUrl) {
  if (!proxyUrl.username && !proxyUrl.password) return {};
  const token = Buffer.from(
    `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`,
  ).toString('base64');
  return { 'Proxy-Authorization': `Basic ${token}` };
}

function openConnectTunnel(proxyUrl, targetHost, targetPort, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      return reject(signal.reason || new DOMException('The operation was aborted.', 'AbortError'));
    }
    const mod = proxyUrl.protocol === 'https:' ? https : http;
    const req = mod.request({
      host: proxyUrl.hostname,
      port: Number(proxyUrl.port) || (proxyUrl.protocol === 'https:' ? 443 : 80),
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers: {
        Host: `${targetHost}:${targetPort}`,
        ...buildProxyAuthHeader(proxyUrl),
      },
    });

    const onAbort = () => {
      req.destroy();
      reject(signal.reason || new DOMException('The operation was aborted.', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const cleanup = () => signal?.removeEventListener('abort', onAbort);

    req.once('connect', (res, socket, head) => {
      cleanup();
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`代理隧道建立失败 (HTTP ${res.statusCode})`));
        return;
      }
      if (head && head.length > 0) socket.unshift(head);
      resolve(socket);
    });

    req.once('error', (err) => {
      cleanup();
      reject(new Error(`连接代理 ${proxyUrl.host} 失败：${err.message}`));
    });

    req.end();
  });
}

async function fetchViaHttpProxy(inputUrl, init = {}, proxyHref) {
  const target = new URL(inputUrl);
  const proxyUrl = new URL(proxyHref);
  const method = (init.method || 'GET').toUpperCase();
  const signal = init.signal;
  const headers = new Headers(init.headers || {});
  const bodyBuf =
    init.body == null
      ? null
      : Buffer.isBuffer(init.body)
        ? init.body
        : typeof init.body === 'string'
          ? Buffer.from(init.body, 'utf8')
          : Buffer.from(await new Response(init.body).arrayBuffer());

  if (bodyBuf && !headers.has('content-length')) {
    headers.set('content-length', String(bodyBuf.length));
  }

  const reqHeaders = Object.fromEntries(headers.entries());

  let rawSocket = null;
  let tlsSocket = null;
  if (target.protocol === 'https:') {
    const targetPort = Number(target.port) || 443;
    rawSocket = await openConnectTunnel(proxyUrl, target.hostname, targetPort, signal);
  }

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      rawSocket?.destroy();
      return reject(signal.reason || new DOMException('The operation was aborted.', 'AbortError'));
    }

    // Do NOT set `agent: false` when supplying `createConnection`, otherwise Node's
    // http.ClientRequest constructs a fresh default Agent and ignores createConnection!
    const reqOptions =
      target.protocol === 'https:'
        ? {
            hostname: target.hostname,
            port: Number(target.port) || 443,
            path: target.pathname + target.search,
            method,
            headers: { Host: target.host, Connection: 'close', ...reqHeaders },
            createConnection: () => {
              tlsSocket = tls.connect({
                socket: rawSocket,
                servername: target.hostname,
                ALPNProtocols: ['http/1.1'],
              });
              return tlsSocket;
            },
          }
        : {
            hostname: proxyUrl.hostname,
            port: Number(proxyUrl.port) || 80,
            path: target.href,
            method,
            headers: {
              Host: target.host,
              Connection: 'close',
              ...buildProxyAuthHeader(proxyUrl),
              ...reqHeaders,
            },
            agent: false,
          };

    const req = http.request(reqOptions, (res) => {
      const status = res.statusCode || 0;
      if (init.redirect === 'error' && status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        cleanup();
        reject(new TypeError('Unexpected redirect'));
        return;
      }
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        cleanup();
        const buf = Buffer.concat(chunks);
        const respHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (Array.isArray(v)) {
            for (const item of v) respHeaders.append(k, item);
          } else if (v !== undefined) {
            respHeaders.set(k, String(v));
          }
        }
        resolve(
          new Response(buf, { status, statusText: res.statusMessage || '', headers: respHeaders }),
        );
      });
      res.on('error', (err) => {
        cleanup();
        reject(err);
      });
    });

    const onAbort = () => {
      req.destroy();
      tlsSocket?.destroy();
      rawSocket?.destroy();
      reject(signal.reason || new DOMException('The operation was aborted.', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const cleanup = () => signal?.removeEventListener('abort', onAbort);

    req.once('error', (err) => {
      cleanup();
      tlsSocket?.destroy();
      rawSocket?.destroy();
      reject(err);
    });

    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

/**
 * Create a fetch-compatible function that transparently routes external HTTPS/HTTP calls
 * through the configured or detected proxy while bypassing localhost.
 */
export function createProxyFetch({ getProxyUrl = async () => '' } = {}) {
  return async function proxyFetch(input, init = {}) {
    const urlStr = typeof input === 'string' ? input : input?.url || String(input);
    const configured = await getProxyUrl();
    const { url: proxyHref } = await resolveEffectiveProxy(configured, urlStr);
    if (!proxyHref) {
      return globalThis.fetch(input, init);
    }
    return fetchViaHttpProxy(urlStr, init, proxyHref);
  };
}
