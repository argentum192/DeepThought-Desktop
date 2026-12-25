import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDesktopServer } from '../server.mjs';

async function startConfigApp(t) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'pg-cfg-hard-'));
  const app = createDesktopServer({
    dataDir,
    fetcher: async () => Response.json({ data: [{ id: 'custom-vision' }] }),
  });
  const addr = await app.listen(0, '127.0.0.1');
  t.after(async () => {
    await app.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${addr.port}`;
  const post = (body) =>
    fetch(`${origin}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify(body),
    });
  return { app, dataDir, origin, post, configFile: path.join(dataDir, 'config.json') };
}

test('SEC-03 invalid proxy on save is rejected with 400 and never persisted', async (t) => {
  const { post, configFile } = await startConfigApp(t);
  await post({ ui: { detailFilter: 'all' } });

  for (const badProxy of ['ftp://proxy.local:21', 'http://', '://broken']) {
    const r = await post({ network: { proxyUrl: badProxy } });
    assert.equal(r.status, 400, `${badProxy} should return 400, got ${r.status}`);
  }
  const rType = await post({ network: { proxyUrl: 12345 } });
  assert.equal(rType.status, 400);

  const cfg = JSON.parse(await readFile(configFile, 'utf8'));
  assert.equal(cfg.network.proxyUrl, '');

  const ok = await post({ network: { proxyUrl: 'http://127.0.0.1:10808' } });
  assert.equal(ok.status, 200);
  const saved = await ok.json();
  assert.equal(saved.network.proxyUrl, 'http://127.0.0.1:10808');
});

test('SEC-03 hand-edited bad proxy and bogus provider.active never lock user out of GET /api/config (and no auto-rewrite)', async (t) => {
  const { app, origin, configFile } = await startConfigApp(t);
  await app.store.saveConfig({ provider: { googleApiKey: '' } });

  // Simulate user manually editing config.json on disk into an invalid state.
  const raw = JSON.parse(await readFile(configFile, 'utf8'));
  raw.network = { proxyUrl: 'ftp://broken.invalid:21' };
  raw.provider.active = 'deleted-or-bogus-provider';
  await writeFile(configFile, JSON.stringify(raw, null, 2), 'utf8');

  const res = await fetch(`${origin}/api/config`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.provider.active, 'google', 'invalid active falls back in memory');
  assert.equal(body.network.effectiveProxySource, 'invalid-config');
  assert.equal(body.network.effectiveProxy, '');

  // We explicitly promised NOT to silently rewrite config.json on load.
  const diskAfter = JSON.parse(await readFile(configFile, 'utf8'));
  assert.equal(diskAfter.network.proxyUrl, 'ftp://broken.invalid:21');

  // User can self-rescue through POST /api/config without restarting the app.
  const rescue = await fetch(`${origin}/api/config`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ network: { proxyUrl: 'direct' } }),
  });
  assert.equal(rescue.status, 200);
  assert.equal((await rescue.json()).network.proxyUrl, 'direct');
});

test('SEC-03 provider.active whitelist and invalid custom profile errors return 400 instead of 500', async (t) => {
  const { post, configFile } = await startConfigApp(t);
  await post({ ui: { detailFilter: 'all' } });

  const badActive = await post({ provider: { active: 'bogus-active' } });
  assert.equal(badActive.status, 400);

  const badBase = await post({
    provider: {
      upsertCustomProfile: {
        name: '不安全HTTP',
        base: 'http://insecure.example.com/v1',
        models: { decision: 'm1', review: 'm1', carbon: 'm1' },
      },
    },
  });
  assert.equal(badBase.status, 400);

  const badModel = await post({
    provider: {
      upsertCustomProfile: {
        name: '坏模型',
        base: 'https://models.example.com/v1',
        models: { review: '' },
      },
    },
  });
  assert.equal(badModel.status, 400);

  const beforeActive = JSON.parse(await readFile(configFile, 'utf8')).provider.active;
  assert.equal(beforeActive, 'google');

  const good = await post({
    provider: {
      upsertCustomProfile: {
        name: 'OpenRouter',
        base: 'https://openrouter.ai/api/v1',
        models: { decision: 'google/gemini-3.5-flash-lite', review: 'google/gemini-4-hydrogen', carbon: 'google/gemini-4-carbon' },
      },
      customApiKey: 'sk-test-fake',
    },
  });
  assert.equal(good.status, 200);
  assert.equal((await good.json()).provider.active, 'https://openrouter.ai/api/v1');

  const customActive = await post({ provider: { active: 'https://openrouter.ai/api/v1' } });
  assert.equal(customActive.status, 200);
});
