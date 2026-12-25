import test from 'node:test';
import assert from 'node:assert/strict';
import { apiJson, apiBlob, apiStream, createDailyRequest } from '../public/shared/http.js';
import { createConfigClient } from '../public/settings/config-client.js';
import { createDeferred as deferred } from './helpers/deferred.mjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDesktopServer } from '../server.mjs';

function jsonResponse(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function deepMerge(base, patch) {
  const out = { ...(base || {}) };
  for (const [k, v] of Object.entries(patch || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
      out[k] = deepMerge(out[k], v);
    } else {
      out[k] = structuredClone(v);
    }
  }
  return out;
}

function baseConfig() {
  return {
    provider: {
      active: 'google',
      hasGoogleApiKey: false,
      googleModels: { decision: 'd1', review: 'r1', carbon: 'c1' },
      customProfiles: [],
      customKeyBases: [],
    },
    grading: { mode: 'AUTO', concurrency: 3, threshold: 0.8, customKeep: 'keep-me' },
    scanner: {
      folderPath: '',
      firstSide: 'front',
      rotation: 0,
      frontTemplateId: 'front-tpl',
      backTemplateId: 'back-tpl',
      queueViewMode: 'grouped',
    },
    ui: { detailFilter: 'all' },
    activeTemplateId: '__ai_auto__',
    network: { proxyUrl: '' },
  };
}

test('B02 http: pre-serialized body is not stringified twice, signal/status/headers/error text preserved', async () => {
  const captured = [];
  const fakeFetch = async (url, init = {}) => {
    captured.push({ url, init });
    if (url.endsWith('/fail-json')) {
      return jsonResponse({ error: '后端返回的具体错误' }, 409, { 'x-request-id': 'req-9' });
    }
    if (url.endsWith('/fail-blob')) {
      return jsonResponse({ error: '目录已变化 (409)' }, 409);
    }
    if (url.endsWith('/fail-stream')) {
      return jsonResponse({ error: '流式评分被拒绝' }, 400);
    }
    if (url.endsWith('/ok-blob')) {
      return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
    }
    if (url.endsWith('/ok-stream')) {
      return new Response('{"type":"complete"}\n', { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } });
    }
    return jsonResponse({ ok: true, received: init.body === undefined ? null : JSON.parse(init.body) });
  };

  const ctrl = new AbortController();
  const preSerialized = JSON.stringify({ a: 1, nested: { b: '中文' } });
  const r1 = await apiJson('/api/test', { method: 'POST', body: preSerialized, signal: ctrl.signal }, { fetchImpl: fakeFetch });
  assert.deepEqual(r1.received, { a: 1, nested: { b: '中文' } });
  assert.equal(captured[0].init.body, preSerialized, 'string body passed through byte-for-byte');
  assert.equal(captured[0].init.signal, ctrl.signal);

  const request = createDailyRequest({ fetchImpl: fakeFetch });
  const r2 = await request('/api/config', { scanner: { firstSide: 'back' } });
  assert.deepEqual(r2.received, { scanner: { firstSide: 'back' } }, 'daily wrapper sends JSON object once, not a JSON string literal');
  await request('/api/config');
  assert.equal(captured[2].init.method, undefined, 'daily undefined body stays GET');
  assert.equal(captured[2].init.body, undefined);

  await assert.rejects(
    apiJson('/api/fail-json', {}, { fetchImpl: fakeFetch }),
    (err) => {
      assert.equal(err.message, '后端返回的具体错误');
      assert.equal(err.status, 409);
      assert.equal(err.headers.get('x-request-id'), 'req-9');
      assert.equal(err.data.error, '后端返回的具体错误');
      return true;
    },
  );
  await assert.rejects(apiBlob('/api/fail-blob', {}, { fetchImpl: fakeFetch }), /目录已变化/);
  const blob = await apiBlob('/api/ok-blob', {}, { fetchImpl: fakeFetch });
  assert.equal(blob.size, 3);
  await assert.rejects(apiStream('/api/fail-stream', {}, { fetchImpl: fakeFetch }), /流式评分被拒绝/);
  const streamRes = await apiStream('/api/ok-stream', {}, { fetchImpl: fakeFetch });
  assert.ok(streamRes.body, 'apiStream returns readable response on 2xx');
  await streamRes.body.cancel();
});

test('B02 config-client: serialized writes survive a failed first write and preserve untouched fields', async () => {
  let serverCfg = baseConfig();
  const calls = [];
  const firstStarted = deferred();
  const firstGate = deferred();
  let active = 0;
  let maxActive = 0;

  const postJson = async (url, patch) => {
    assert.equal(url, '/api/config');
    const idx = calls.length;
    calls.push(structuredClone(patch));
    active++;
    maxActive = Math.max(maxActive, active);
    try {
      if (idx === 0) {
        firstStarted.resolve();
        await firstGate.promise;
        active--;
        throw new Error('HTTP 500 first write failed');
      }
      serverCfg = deepMerge(serverCfg, patch);
      active--;
      return structuredClone(serverCfg);
    } catch (e) {
      active = Math.max(0, active);
      throw e;
    }
  };

  const client = createConfigClient({ postJson, initialConfig: baseConfig() });
  const p1 = client.patch({ scanner: { firstSide: 'back' } });
  const p2 = client.patch({ scanner: { rotation: 90 } });
  await firstStarted.promise;
  assert.deepEqual(calls, [{ scanner: { firstSide: 'back' } }], 'second write does not start before first finishes');
  firstGate.resolve();

  const r1 = await p1.then(() => ({ ok: true }), (err) => ({ ok: false, err }));
  const r2 = await p2;
  assert.equal(r1.ok, false);
  assert.equal(r2.scanner.rotation, 90);
  assert.equal(maxActive, 1, 'config writes strictly serial');
  assert.deepEqual(calls[1], { scanner: { rotation: 90 } });
  assert.equal(client.get().scanner.rotation, 90);
  assert.equal(client.get().scanner.firstSide, 'front', 'failed patch rolled back cleanly');
  assert.equal(client.get().grading.threshold, 0.8);
  assert.equal(client.get().grading.customKeep, 'keep-me');
  assert.equal(client.get().provider.googleModels.review, 'r1');
});

test('B02 config-client: filter then firstSide while filter POST is in flight keeps both final values', async () => {
  let serverCfg = baseConfig();
  const gates = [];
  const order = [];
  const postJson = async (url, patch) => {
    order.push(patch);
    const d = deferred();
    gates.push({ d, patch });
    await d.promise;
    serverCfg = deepMerge(serverCfg, patch);
    return structuredClone(serverCfg);
  };
  const client = createConfigClient({ postJson, initialConfig: baseConfig() });
  const pf = client.setDetailFilter('unresolved');
  const ps = client.patch({ scanner: { firstSide: 'back' } });

  assert.equal(client.get().ui.detailFilter, 'unresolved', 'optimistic filter applied immediately');
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(gates.length, 1, 'second queued write waits');
  gates[0].d.resolve();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(gates.length, 2);
  gates[1].d.resolve();
  await Promise.all([pf, ps]);
  assert.equal(order.length, 2);
  assert.equal(client.get().ui.detailFilter, 'unresolved');
  assert.equal(client.get().scanner.firstSide, 'back');
  assert.equal(client.isUserDetailFilterChanged(), true);
});

test('B02 config-client: late init load never overwrites detailFilter or fields patched during load', async () => {
  const getDeferred = deferred();
  let serverCfg = baseConfig();
  const getJson = async () => getDeferred.promise;
  const postJson = async (url, patch) => {
    serverCfg = deepMerge(serverCfg, patch);
    return structuredClone(serverCfg);
  };
  const client = createConfigClient({ getJson, postJson });
  const loadP = client.load();
  await client.setDetailFilter('attention');
  await client.patch({ scanner: { rotation: 270 } });
  const staleGetResult = baseConfig(); // started before user edits, resolves after
  staleGetResult.scanner.frontTemplateId = 'late-front-from-server';
  getDeferred.resolve(staleGetResult);
  const loaded = await loadP;
  assert.equal(loaded.ui.detailFilter, 'attention');
  assert.equal(loaded.scanner.rotation, 270);
  assert.equal(loaded.scanner.frontTemplateId, 'late-front-from-server', 'untouched server fields still merge');

  // Normal init before user change applies server filter.
  const c2 = createConfigClient({ getJson: async () => ({ ...baseConfig(), ui: { detailFilter: 'attention' } }), postJson });
  await c2.load();
  assert.equal(c2.get().ui.detailFilter, 'attention');
});

test('B02 config-client: nested vs direct config acceptance, custom model switch and secret hygiene', async () => {
  const posted = [];
  let serverCfg = baseConfig();
  const postJson = async (url, body) => {
    posted.push({ url, body });
    const bodyNoRawKey = structuredClone(body);
    if (bodyNoRawKey.provider) {
      delete bodyNoRawKey.provider.customApiKey;
      const upsert = bodyNoRawKey.provider.upsertCustomProfile;
      if (upsert) {
        delete bodyNoRawKey.provider.upsertCustomProfile;
        const list = [...(serverCfg.provider.customProfiles || [])];
        const idx = list.findIndex((p) => p.base === upsert.base);
        if (idx >= 0) list[idx] = structuredClone(upsert);
        else list.push(structuredClone(upsert));
        serverCfg.provider.customProfiles = list;
        if (body.provider.activateCustom !== false) serverCfg.provider.active = upsert.base;
      }
    }
    serverCfg = deepMerge(serverCfg, bodyNoRawKey);
    // Simulate a buggy endpoint echoing raw secret keys: client must strip them.
    const echo = structuredClone(serverCfg);
    echo.provider.googleApiKey = 'GOOGLE_FAKE_SECRET_123';
    echo.provider.customKeys = { [serverCfg.provider.active]: 'CUSTOM_FAKE_SECRET_456' };
    if (body.provider?.customApiKey) echo.provider.customApiKey = body.provider.customApiKey;
    return echo;
  };
  const storeWrites = [];
  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = { setItem: (...a) => storeWrites.push(a), getItem: () => null };
  try {
    const client = createConfigClient({ postJson, getJson: async () => serverCfg, initialConfig: baseConfig() });
    serverCfg = deepMerge(serverCfg, { scanner: { firstSide: 'back' } }); // simulated folder-select also saves on server
    client.acceptPublicConfig({ ok: true, folder: { folderName: 'A' }, config: { scanner: { firstSide: 'back' } } });
    assert.equal(client.get().scanner.firstSide, 'back');
    assert.equal(client.get().folder, undefined, 'nested envelope not copied into config');
    client.acceptPublicConfig({ ok: true, cancelled: true });
    assert.equal(client.get().scanner.firstSide, 'back');

    await client.patch({
      provider: {
        upsertCustomProfile: { name: '本地模拟', base: 'http://127.0.0.1:9999/v1', models: { decision: 'm1', review: 'm2', carbon: 'm3' } },
        customApiKey: 'CUSTOM_FAKE_SECRET_456',
        activateCustom: true,
      },
      network: { proxyUrl: '' },
    });
    const c = client.get();
    assert.equal(c.provider.active, 'http://127.0.0.1:9999/v1');
    assert.equal(c.provider.customProfiles.length, 1);
    assert.equal(c.scanner.firstSide, 'back', 'unrelated field preserved across provider switch');
    const text = JSON.stringify(c) + JSON.stringify(storeWrites);
    assert.ok(!text.includes('CUSTOM_FAKE_SECRET_456') && !text.includes('GOOGLE_FAKE_SECRET_123'), 'raw API keys never retained in browser state/storage');
  } finally {
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
  }
});

test('B02 config-client + shared http against real createDesktopServer store: serial patches and once-only JSON', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pg-b02-http-'));
  const mockFetcher = async () => {
    throw new Error('unexpected model request');
  };
  const app = createDesktopServer({ dataDir, fetcher: mockFetcher });
  await app.listen(0, '127.0.0.1');
  t.after(async () => {
    await app.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const client = createConfigClient({
    getJson: (url) => apiJson(base + url),
    postJson: (url, body) => apiJson(base + url, { method: 'POST', body: JSON.stringify(body) }),
  });
  await client.load();
  await Promise.all([
    client.setDetailFilter('attention'),
    client.patch({ scanner: { firstSide: 'back' } }),
    client.patch({ activeTemplateId: '__auto_match__' }),
  ]);
  assert.equal(client.get().ui.detailFilter, 'attention');
  assert.equal(client.get().scanner.firstSide, 'back');
  assert.equal(client.get().activeTemplateId, '__auto_match__');
  assert.equal(client.get().grading.threshold, 0.8);
  const saved = await app.store.loadConfig();
  assert.equal(saved.scanner.firstSide, 'back');
  assert.equal(saved.ui.detailFilter, 'attention');
  assert.equal(saved.activeTemplateId, '__auto_match__');
});
