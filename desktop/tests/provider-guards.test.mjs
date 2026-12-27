import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { createRouter } from '../lib/http/router.mjs';
import { registerSettingsRoutes } from '../lib/http/routes/settings.mjs';
import { createDefaultConfig, createStore } from '../lib/store.mjs';
import { createSettingsController } from '../public/settings/controller.js';
import { providerStatus } from '../public/settings/provider-status.js';
import { deepMergeConfig } from '../public/settings/config-client.js';
import { hasConfiguredProviderKey } from '../public/queue/selectors.js';
import { createProbePng, runVisionModelProbe } from '../lib/model-probe.mjs';
import { detectPaperQuestions } from '../lib/layout-detector.mjs';
import { generateQuestionRubric } from '../lib/rubric-generator.mjs';
import { classifyPaperSideWithModel } from '../lib/side-classifier.mjs';
import {
  buildExecutionPlan,
  computeExecutionConfigVersion,
  modelCheckKey,
} from '../public/shared/execution-plan.js';
import { createDeferred } from './helpers/deferred.mjs';

const base = 'https://provider.example/v1';
const customProvider = {
  active: base,
  customKeys: { [base]: 'dummy-saved-key' },
  customProfiles: [
    {
      name: 'Example',
      base,
      models: { decision: 'vision-A', review: 'vision-A', carbon: 'vision-A' },
    },
  ],
};
const noVision = () =>
  Response.json(
    { error: { message: 'image input not supported by model' } },
    { status: 400 },
  );

// Keep real route, lock and store behavior without listening on a port or reading user data.
function settingsFixture(
  provider = {},
  respond = () => Response.json({}, { status: 401 }),
) {
  const config = createDefaultConfig();
  config.network.proxyUrl = 'direct';
  Object.assign(config.provider, provider);
  const files = new Map([['config.json', JSON.stringify(config)]]);
  const store = createStore({
    dataDir: '.',
    fsOps: {
      mkdir: async () => {},
      readFile: async (file) => {
        if (files.has(file)) return files.get(file);
        throw Object.assign(new Error('Missing test file'), { code: 'ENOENT' });
      },
      open: async (file) => ({
        writeFile: async (text) => files.set(file, text),
        close: async () => {},
      }),
      rename: async (from, to) => {
        files.set(to, files.get(from));
        files.delete(from);
      },
      unlink: async (file) => files.delete(file),
    },
  });
  const calls = [];
  const effectiveFetcher = async (url, init) => {
    calls.push({ url, model: JSON.parse(init.body).model });
    return respond();
  };
  const router = createRouter();
  registerSettingsRoutes(router, { store, effectiveFetcher });
  async function post(path, body) {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]);
    let data;
    const res = Object.assign(new EventEmitter(), {
      writeHead() {},
      end(text) {
        data = JSON.parse(text);
      },
    });
    await router.match('POST', path)(req, res);
    return data;
  }
  return { store, calls, effectiveFetcher, post };
}

test('仅当前供应商的密钥、执行计划与模型测试决定连接状态，Google 快判不算已测', async () => {
  const { googleModels } = createDefaultConfig().provider;
  const provider = { active: 'google', googleModels, hasGoogleApiKey: false, customKeyBases: [base] };
  assert.equal(hasConfiguredProviderKey({ provider }), false);
  assert.equal(providerStatus({ provider }).kind, 'missing');
  provider.hasGoogleApiKey = true;
  assert.equal(hasConfiguredProviderKey({ provider: { ...provider, active: base + '/other' } }), false);
  assert.equal(providerStatus({ provider }).kind, 'unverified');
  const reviewKey = modelCheckKey('google', googleModels.review);
  const carbonKey = modelCheckKey('google', googleModels.carbon);
  provider.modelChecks = { [reviewKey]: { ok: true } };
  assert.equal(providerStatus({ provider }).kind, 'unverified');
  provider.modelChecks[carbonKey] = { ok: true };
  assert.match(providerStatus({ provider }).label, /读图已测.*快判未测/);
  const { post, calls } = settingsFixture({ googleApiKey: 'dummy' });
  const result = await post('/api/provider/test', { vision: true });
  assert.equal(result.skippedDecisions, true);
  assert.match(result.lines.join('\n'), /未测试 Decisions/);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(({ url }) => !url.includes('/decisions')));
  provider.active = base;
  provider.customProfiles = customProvider.customProfiles;
  assert.equal(providerStatus({ provider }).kind, 'unverified');
  const check = modelCheckKey(base, 'vision-A');
  provider.modelChecks[check] = { ok: false, code: 'no_vision' };
  assert.equal(providerStatus({ provider }).kind, 'limited');
  provider.modelChecks[check] = { ok: true };
  assert.equal(providerStatus({ provider }).kind, 'tested');
  assert.equal(providerStatus(deepMergeConfig({ provider }, { provider: { modelChecks: {} } })).kind, 'unverified');
});

test('更换密钥、代理或复测鉴权失败会撤销通过标志，仍保留模型路由', async () => {
  const check = modelCheckKey(base, 'vision-A');
  for (const [path, body] of [
    ['/api/provider/test', { vision: true }],
    ['/api/config', { provider: { upsertCustomProfile: customProvider.customProfiles[0], customApiKey: 'new' } }],
    ['/api/config', { network: { proxyUrl: 'http://127.0.0.1:9876' } }],
  ]) {
    const { post, store } = settingsFixture({
      ...customProvider,
      modelChecks: { [check]: { ok: true, code: 'ok', at: 1 } },
    });
    await post(path, body);
    const config = await store.loadConfig();
    assert.equal(providerStatus(config).kind, 'unverified');
    assert.equal(buildExecutionPlan(config).paper.primaryModel, 'vision-A');
  }
});

test('自定义连接缺地址或模型时，表单、路由和视觉探针均不发送凭据', async () => {
  const { calls, post, effectiveFetcher } = settingsFixture();
  for (const [customBase, model] of [
    ['', ''],
    [' ', 'vision-A'],
    [base, ''],
  ]) {
    let formPosts = 0;
    const controller = createSettingsController({
      configClient: {},
      view: {
        readProviderFormValues: () => ({
          active: '__new_custom__',
          customBase,
          customApiKey: 'dummy',
          settingsMode: 'simple',
          customSingleModel: model,
          customModels: { review: 'hidden-model' },
        }),
        setProviderLog() {},
      },
      postJson: async () => {
        formPosts++;
      },
    });
    assert.equal((await controller.testProvider()).ok, false);
    assert.equal(formPosts, 0);
    await assert.rejects(
      post('/api/provider/test', {
        vision: true,
        target: {
          kind: 'custom',
          base: customBase,
          modelsList: [model],
          apiKey: 'dummy',
        },
      }),
      { statusCode: 400 },
    );
  }
  const probe = await runVisionModelProbe({
    providerKind: 'custom',
    model: 'vision-A',
    key: 'dummy',
    fetcher: effectiveFetcher,
  });
  assert.equal(probe.ok, false);
  assert.deepEqual(calls, []);
});

test('临时密钥、未保存的模型、鉴权和限流失败不能禁用已保存的视觉模型', async () => {
  const target = { kind: 'custom', base, model: 'vision-A' };
  for (const [request, respond] of [
    [{ ...target, apiKey: 'temporary' }, noVision],
    [{ ...target, model: 'unsaved' }, noVision],
    [target, () => Response.json({}, { status: 401 })],
    [target, () => Response.json({}, { status: 429 })],
    [
      target,
      () => {
        throw new Error('network unavailable');
      },
    ],
  ]) {
    const { store, calls, post } = settingsFixture(customProvider, respond);
    const result = await post('/api/provider/test', {
      vision: true,
      target: request,
    });
    assert.equal(calls.length, 1);
    assert.equal(result.ok, false);
    assert.deepEqual((await store.loadConfig()).provider.modelChecks, {});
  }
  const legacyAuth = {
    ...customProvider,
    modelChecks: {
      [modelCheckKey(base, 'vision-A')]: { ok: false, code: 'auth', at: 1 },
    },
  };
  assert.equal(buildExecutionPlan(legacyAuth).ready, true);
  assert.equal(
    computeExecutionConfigVersion(legacyAuth),
    computeExecutionConfigVersion(customProvider),
  );
});

test('正式读图能力变化使旧批次版本失效，复测时间和非活跃模型不影响版本', async () => {
  const { store, post } = settingsFixture(customProvider, noVision);
  const before = buildExecutionPlan(customProvider);
  const result = await post('/api/provider/test', { vision: true });
  assert.equal(result.results[0].category, 'no_vision');
  assert.equal(result.config.executionPlan.ready, false);
  const { provider } = await store.loadConfig();
  const version = computeExecutionConfigVersion(provider);
  assert.equal(version, result.config.configVersion);
  assert.equal(version, computeExecutionConfigVersion(result.config.provider));
  assert.notEqual(version, before.configVersion);
  provider.modelChecks[modelCheckKey(base, 'vision-A')].at++;
  provider.modelChecks[modelCheckKey(base, 'vision-Z')] = {
    ok: false,
    code: 'no_vision',
    at: 1,
  };
  assert.equal(computeExecutionConfigVersion(provider), version);
  provider.modelChecks[modelCheckKey(base, 'vision-A')] = {
    ok: true,
    code: 'ok',
    at: 2,
  };
  assert.equal(computeExecutionConfigVersion(provider), before.configVersion);

  // Removing one of two models also changes the version even when both plans are ready.
  const pair = structuredClone(customProvider);
  pair.customProfiles[0].models.decision = 'vision-B';
  const full = buildExecutionPlan(pair);
  pair.modelChecks = {
    [modelCheckKey(base, 'vision-A')]: { ok: false, code: 'no_vision', at: 3 },
  };
  const reduced = buildExecutionPlan(pair);
  assert.equal(full.paper.primaryModel, 'vision-A');
  assert.equal(reduced.paper.primaryModel, 'vision-B');
  assert.notEqual(full.configVersion, reduced.configVersion);
});

test('等待连接测试时更换密钥，旧结果不写入新配置', async () => {
  const started = createDeferred();
  const pending = createDeferred();
  const { store, post } = settingsFixture(customProvider, () => {
    started.resolve();
    return pending.promise;
  });
  const probe = post('/api/provider/test', { vision: true });
  await started.promise;
  await post('/api/config', {
    provider: {
      upsertCustomProfile: customProvider.customProfiles[0],
      customApiKey: 'replaced',
    },
  });
  pending.resolve(noVision());
  assert.equal((await probe).config, undefined);
  const { provider } = await store.loadConfig();
  assert.deepEqual(provider.modelChecks, {});
  assert.equal(provider.customKeys[base], 'replaced');
});

test('并发提交筛选项、清除密钥和不同供应商配置不会恢复旧值或丢更新', async () => {
  const { store, post } = settingsFixture({ googleApiKey: 'dummy-saved-key' });
  const bases = [base, 'https://another.example/v1'];
  const [clear] = await Promise.all([
    post('/api/config', { provider: { clearGoogleKey: true } }),
    post('/api/config', { ui: { detailFilter: 'attention' } }),
    ...bases.map((base) =>
      post('/api/config', {
        provider: {
          upsertCustomProfile: {
            name: 'Custom',
            base,
            models: { review: 'vision-A' },
          },
          customApiKey: 'dummy-custom-key',
          activateCustom: false,
        },
      }),
    ),
  ]);
  assert.equal(clear.provider.hasGoogleApiKey, false);
  const saved = store.publicConfig(await store.loadConfig());
  assert.equal(saved.ui.detailFilter, 'attention');
  assert.equal(saved.provider.hasGoogleApiKey, false);
  assert.deepEqual(saved.provider.customKeyBases.sort(), [...bases].sort());
});

test('视觉模型不可用时，模板切题、细则和选面均拒绝发图', async () => {
  const providerConfig = {
    ...customProvider,
    modelChecks: {
      [modelCheckKey(base, 'vision-A')]: {
        ok: false,
        code: 'no_vision',
        at: 1,
      },
    },
  };
  const { calls, effectiveFetcher: fetcher } = settingsFixture();
  const image = createProbePng('23456').dataUrl;
  const input = { image, providerConfig, fetcher };
  const rejected = { statusCode: 409, code: 'CAPABILITY_MISSING' };
  await assert.rejects(detectPaperQuestions(input), rejected);
  await assert.rejects(
    generateQuestionRubric({ ...input, cropImage: image }),
    rejected,
  );
  await assert.rejects(
    classifyPaperSideWithModel({ ...input, candidates: [{}, {}] }),
    rejected,
  );
  assert.deepEqual(calls, []);
});
