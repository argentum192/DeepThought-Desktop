import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createProxyFetch, normalizeProxyUrl, shouldBypassProxy } from '../lib/proxy-fetch.mjs';

test('normalizeProxyUrl and shouldBypassProxy handle standard proxy formats', () => {
  assert.equal(normalizeProxyUrl(''), '');
  assert.equal(normalizeProxyUrl('127.0.0.1:10808'), 'http://127.0.0.1:10808');
  assert.equal(normalizeProxyUrl('http://127.0.0.1:7890/'), 'http://127.0.0.1:7890');
  assert.equal(normalizeProxyUrl('direct'), 'direct');
  assert.throws(() => normalizeProxyUrl('socks5://127.0.0.1:1080'), /仅支持 http/);

  assert.equal(shouldBypassProxy('127.0.0.1'), true);
  assert.equal(shouldBypassProxy('localhost'), true);
  assert.equal(shouldBypassProxy('generativelanguage.googleapis.com', 'internal.local'), false);
  assert.equal(shouldBypassProxy('api.internal.local', '.internal.local'), true);
});

test('createProxyFetch routes HTTP requests through configured local HTTP proxy and honors redirect=error', async () => {
  const seen = [];
  const proxyServer = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, header: req.headers['x-test'] });
    if (req.url.includes('/redirect')) {
      res.writeHead(302, { Location: 'http://example.org/elsewhere' });
      res.end();
      return;
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ proxied: true, echo: body }));
    });
  });

  await new Promise((r) => proxyServer.listen(0, '127.0.0.1', r));
  const { port } = proxyServer.address();
  const proxyFetch = createProxyFetch({
    getProxyUrl: async () => `http://127.0.0.1:${port}`,
  });

  try {
    const res = await proxyFetch('http://example.test/v1/check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test': 'ok' },
      body: '{"hello":"world"}',
      redirect: 'error',
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.proxied, true);
    assert.equal(json.echo, '{"hello":"world"}');
    assert.equal(seen[0].url, 'http://example.test/v1/check');
    assert.equal(seen[0].header, 'ok');

    await assert.rejects(
      proxyFetch('http://example.test/redirect', { redirect: 'error' }),
      /redirect/i,
    );
  } finally {
    await new Promise((r) => proxyServer.close(r));
  }
});

test('W03 detectWindowsSystemProxy uses native reg.exe query with injectable runner and parses per-protocol/disabled/timeout', async () => {
  const { detectWindowsSystemProxy } = await import('../lib/proxy-fetch.mjs');
  const calls = [];
  const regOut = (body) =>
    `HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\r\n    ProxyEnable    REG_DWORD    0x1\r\n${body}\r\n`;

  const runner = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return { stdout: regOut('    ProxyServer    REG_SZ    http=127.0.0.1:7890;https=127.0.0.1:7891\r\n') };
  };
  assert.equal(
    await detectWindowsSystemProxy({ platform: 'win32', execRunner: runner, targetProtocol: 'https:', useCache: false }),
    'http://127.0.0.1:7891',
  );
  assert.equal(
    await detectWindowsSystemProxy({ platform: 'win32', execRunner: runner, targetProtocol: 'http:', useCache: false }),
    'http://127.0.0.1:7890',
  );
  assert.equal(calls[0].cmd, 'reg.exe');
  assert.deepEqual(calls[0].args, ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings']);

  assert.equal(
    await detectWindowsSystemProxy({
      platform: 'win32',
      useCache: false,
      execRunner: async () => ({ stdout: regOut('    ProxyServer    REG_SZ    127.0.0.1:10808\r\n') }),
    }),
    'http://127.0.0.1:10808',
  );

  assert.equal(
    await detectWindowsSystemProxy({
      platform: 'win32',
      useCache: false,
      execRunner: async () => ({
        stdout: '    ProxyEnable    REG_DWORD    0x0\r\n    ProxyServer    REG_SZ    127.0.0.1:10808',
      }),
    }),
    '',
    'ProxyEnable=0 must disable system proxy',
  );

  assert.equal(
    await detectWindowsSystemProxy({
      platform: 'win32',
      useCache: false,
      execRunner: async () => {
        throw Object.assign(new Error('reg.exe timed out'), { code: 'ETIMEDOUT' });
      },
    }),
    '',
    'reg.exe timeout/unreadable must degrade to no system proxy',
  );

  let linuxCalls = 0;
  assert.equal(
    await detectWindowsSystemProxy({
      platform: 'linux',
      useCache: false,
      execRunner: async () => {
        linuxCalls++;
        return { stdout: regOut('') };
      },
    }),
    '',
  );
  assert.equal(linuxCalls, 0, 'non-win32 must never query registry or mount paths');

  const src = await (await import('node:fs/promises')).readFile(new URL('../lib/proxy-fetch.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /WSL_DISTRO_NAME|WSL_INTEROP|\/mnt\/|reg\.exe\s+(add|delete|import)/i);
});

test('W03 resolveEffectiveProxy priority: loopback/NO_PROXY -> manual/direct -> env -> system -> direct', async () => {
  const { resolveEffectiveProxy } = await import('../lib/proxy-fetch.mjs');
  let systemCalls = 0;
  const detectSystemProxy = async () => {
    systemCalls++;
    return 'http://sysproxy.test:7890';
  };
  const env = {
    HTTPS_PROXY: 'http://envproxy.test:8080',
    HTTP_PROXY: 'http://envhttp.test:8081',
    NO_PROXY: '.corp.example',
  };

  assert.deepEqual(
    await resolveEffectiveProxy('http://manual.test:1', 'http://127.0.0.1:4318/api/health', { env, detectSystemProxy }),
    { url: '', source: 'bypass' },
  );
  assert.deepEqual(
    await resolveEffectiveProxy('', 'https://models.corp.example/v1', { env, detectSystemProxy }),
    { url: '', source: 'bypass' },
  );
  assert.equal(systemCalls, 0, 'bypass must not consult system proxy');

  assert.deepEqual(
    await resolveEffectiveProxy('direct', 'https://generativelanguage.googleapis.com/v1', { env, detectSystemProxy }),
    { url: '', source: 'manual-direct' },
  );
  assert.deepEqual(
    await resolveEffectiveProxy('127.0.0.1:7899', 'https://generativelanguage.googleapis.com/v1', { env, detectSystemProxy }),
    { url: 'http://127.0.0.1:7899', source: 'manual' },
  );
  assert.equal(systemCalls, 0, 'manual proxy/direct must take precedence over env and system');

  assert.deepEqual(
    await resolveEffectiveProxy('', 'https://generativelanguage.googleapis.com/v1', { env, detectSystemProxy }),
    { url: 'http://envproxy.test:8080', source: 'env' },
  );
  assert.deepEqual(
    await resolveEffectiveProxy('', 'http://example.test/v1', { env, detectSystemProxy }),
    { url: 'http://envhttp.test:8081', source: 'env' },
  );
  assert.equal(systemCalls, 0);

  assert.deepEqual(
    await resolveEffectiveProxy('', 'https://generativelanguage.googleapis.com/v1', {
      env: {},
      detectSystemProxy,
    }),
    { url: 'http://sysproxy.test:7890', source: 'windows-system' },
  );
  assert.equal(systemCalls, 1);
  assert.deepEqual(
    await resolveEffectiveProxy('', 'https://generativelanguage.googleapis.com/v1', {
      env: {},
      detectSystemProxy: async () => '',
    }),
    { url: '', source: 'direct' },
  );
});

test('W03 createProxyFetch always reaches local health directly even with bogus manual/system proxy', async () => {
  const { createProxyFetch } = await import('../lib/proxy-fetch.mjs');
  const server = http.createServer((req, res) => {
    if (req.url === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, platform: 'win32' }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  try {
    const pFetch = createProxyFetch({ getProxyUrl: async () => 'http://127.0.0.1:1' });
    const res = await pFetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).ok, true);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
