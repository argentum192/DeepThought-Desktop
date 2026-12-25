import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDesktopServer } from '../server.mjs';
import { createStore } from '../lib/store.mjs';

const PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

async function startApp(t, fetcher = async () => Response.json({})) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'pg-http-sec-'));
  const baseStore = null;
  const app = createDesktopServer({ dataDir, fetcher });
  if (baseStore) app.store = baseStore;
  const addr = await app.listen(0, '127.0.0.1');
  t.after(async () => {
    await app.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  });
  return { app, dataDir, port: addr.port, origin: `http://127.0.0.1:${addr.port}` };
}

function rawRequest(port, { method = 'GET', path: reqPath = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: reqPath, method, headers, agent: false },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => {
          text += c;
        });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test('SEC-01 security headers and legitimate same-origin/browser requests pass', async (t) => {
  const { app, port, origin } = await startApp(t);

  const health = await fetch(`${origin}/api/health`);
  assert.equal(health.status, 200);
  assert.match(health.headers.get('content-security-policy') || '', /script-src 'self'/);
  assert.equal(health.headers.get('x-content-type-options'), 'nosniff');

  const html = await fetch(`${origin}/`);
  assert.equal(html.status, 200);
  assert.match(html.headers.get('content-security-policy') || '', /default-src 'self'/);

  const post = await fetch(`${origin}/api/config`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: origin,
      'Sec-Fetch-Site': 'same-origin',
    },
    body: JSON.stringify({ network: { proxyUrl: '' } }),
  });
  assert.equal(post.status, 200);

  // Browser navigation GET sends Sec-Fetch-Site: none and no Origin.
  const nav = await fetch(`${origin}/api/health`, { headers: { 'Sec-Fetch-Site': 'none' } });
  assert.equal(nav.status, 200);

  // Native PaperGrader.exe HTTP/1.0 health probe sends "Host: 127.0.0.1" without port.
  const launcherProbe = await rawRequest(port, { headers: { Host: '127.0.0.1' } });
  assert.equal(launcherProbe.status, 200, 'bare loopback IP Host must work for launcher');

  // Bodyless DELETE (no Content-Type) must still work from same origin.
  const del = await fetch(`${origin}/api/templates/non-existent-id`, {
    method: 'DELETE',
    headers: { Origin: origin },
  });
  assert.equal(del.status, 404);
  assert.equal(app.server.listening, true);
});

test('SEC-01 rejects forged Host (DNS rebinding) and cross-origin / CSRF simple requests without writing config', async (t) => {
  const { app, dataDir, port, origin } = await startApp(t);
  await app.store.saveConfig({ ui: { detailFilter: 'all' } });
  const configFile = path.join(dataDir, 'config.json');
  const before = await readFile(configFile, 'utf8');

  for (const badHost of ['evil.example:4318', `localhost:${port}`, 'evil.example']) {
    const r = await rawRequest(port, { headers: { Host: badHost } });
    assert.equal(r.status, 403, `Host ${badHost} must be rejected`);
  }

  for (const headers of [
    { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
    { Origin: 'null', 'Content-Type': 'application/json' },
    { 'Sec-Fetch-Site': 'cross-site', 'Content-Type': 'application/json' },
  ]) {
    const r = await rawRequest(port, {
      method: 'POST',
      path: '/api/config',
      headers,
      body: JSON.stringify({ ui: { detailFilter: 'attention' } }),
    });
    assert.equal(r.status, 403);
  }

  // Cross-site simple POSTs (text/plain / form) even WITHOUT Origin header are blocked by 415.
  for (const contentType of ['text/plain;charset=UTF-8', 'application/x-www-form-urlencoded', 'multipart/form-data']) {
    const r = await rawRequest(port, {
      method: 'POST',
      path: '/api/config',
      headers: { 'Content-Type': contentType },
      body: JSON.stringify({ ui: { detailFilter: 'attention' } }),
    });
    assert.equal(r.status, 415, `Content-Type ${contentType} must be rejected`);
  }

  // Static GET with cross-site Origin cannot read exam data either.
  const crossGet = await rawRequest(port, {
    path: '/api/health',
    headers: { Origin: 'https://evil.example' },
  });
  assert.equal(crossGet.status, 403);

  const after = await readFile(configFile, 'utf8');
  assert.equal(after, before, 'rejected requests must never modify config.json');
});

test('SEC-05 client disconnect after request body aborts upstream model work on all 4 fixed routes', async (t) => {
  const calls = [];
  let notifyCall = null;
  const fetcher = (url, init = {}) => {
    const sig = init?.signal;
    calls.push({ url: String(url), signal: sig });
    notifyCall?.();
    return new Promise((resolve, reject) => {
      const fail = () =>
        reject(Object.assign(new Error('upstream aborted'), { name: 'AbortError' }));
      if (sig?.aborted) return fail();
      sig?.addEventListener('abort', fail, { once: true });
    });
  };

  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'pg-sec05-'));
  const baseStore = createStore({ dataDir });
  const fakeStore = new Proxy(baseStore, {
    get(target, prop, receiver) {
      if (prop === 'loadTemplates') {
        return async () => [
          { id: 'tpl-a', name: '模板A', layoutFingerprint: 'a' },
          { id: 'tpl-b', name: '模板B', layoutFingerprint: 'b' },
        ];
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const app = createDesktopServer({ dataDir, fetcher, store: fakeStore });
  const addr = await app.listen(0, '127.0.0.1');
  await app.store.saveConfig({
    provider: { googleApiKey: 'fake-key-for-abort-test' },
  });
  t.after(async () => {
    await app.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  });

  const routes = [
    ['/api/layout/detect', { image: PNG }],
    ['/api/rubric/generate', { question: '第1题', maxScore: 3, cropImage: PNG }],
    [
      '/api/grade/question',
      {
        questionDef: { id: 'q1', question: '1', title: '题1', maxScore: 3, scoreStep: 1, rubric: '按正确性给分' },
        image: PNG,
      },
    ],
    ['/api/paper/classify-side', { image: PNG, candidateTemplateIds: ['tpl-a', 'tpl-b'] }],
  ];

  for (const [pathname, payload] of routes) {
    const beforeCount = calls.length;
    const payloadText = JSON.stringify(payload);
    await new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve();
        }
      };
      const req = http.request(
        {
          host: '127.0.0.1',
          port: addr.port,
          path: pathname,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payloadText),
          },
          agent: false,
        },
        (res) => {
          res.resume();
          // If route answers without calling upstream fetcher, surface failure fast.
          res.on('end', () => {
            if (calls.length === beforeCount) {
              req.destroy();
              finish();
            }
          });
        },
      );
      req.on('error', () => {});
      req.end(payloadText);

      const timer = setTimeout(() => {
        req.destroy();
        finish();
      }, 3000);

      notifyCall = () => {
        setTimeout(() => {
          req.destroy();
          finish();
        }, 20);
      };
    });

    const deadline = Date.now() + 2000;
    while (calls.slice(beforeCount).every((c) => !c.signal?.aborted) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const recent = calls.slice(beforeCount);
    assert.ok(recent.length > 0, `${pathname} should have started an upstream model request`);
    assert.ok(
      recent.some((c) => c.signal?.aborted === true),
      `${pathname} must abort upstream signal after client disconnect`,
    );
  }
  notifyCall = null;
});

test('SEC-04 production server entry pins port 4318 instead of process.env.PORT', async () => {
  const src = await readFile(
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server.mjs'),
    'utf8',
  );
  const mainBlock = src.slice(src.indexOf('if (isMain)'));
  assert.match(mainBlock, /const port = 4318;/);
  assert.doesNotMatch(mainBlock, /process\.env\.PORT/);
});
