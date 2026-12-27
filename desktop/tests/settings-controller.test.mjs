import test from 'node:test';
import assert from 'node:assert/strict';
import { createSettingsView } from '../public/settings/view.js';
import {
  createSettingsController,
  buildProviderPatch,
  buildPolicyPatch,
  buildScannerPatch,
} from '../public/settings/controller.js';
import { createConfigClient } from '../public/settings/config-client.js';
import { createDeferred } from './helpers/deferred.mjs';

function makeEl(tag = 'div') {
  const listeners = {};
  const cls = new Set();
  return {
    tagName: tag.toUpperCase(),
    value: '', textContent: '', checked: false, hidden: true, disabled: false, children: [], options: [],
    classList: {
      toggle: (n, f) => { if (f === undefined ? !cls.has(n) : f) cls.add(n); else cls.delete(n); },
      contains: (n) => cls.has(n),
    },
    addEventListener(t, fn) { (listeners[t] ||= []).push(fn); },
    removeEventListener(t, fn) { listeners[t] = (listeners[t] || []).filter((x) => x !== fn); },
    dispatch(t, extra = {}) { return Promise.all((listeners[t] || []).map((fn) => fn({ target: this, ...extra }))); },
    replaceChildren(...cs) { this.children = [...cs]; this.options = [...cs]; },
    appendChild(c) { this.children.push(c); this.options.push(c); return c; },
  };
}

function makeRig(probeResponse) {
  const ids = [
    'cfgProviderActive', 'cfgGooglePanel', 'cfgCustomPanel', 'cfgGoogleDecision', 'cfgGoogleReview',
    'cfgGoogleCarbon', 'cfgGoogleKey', 'cfgCustomName', 'cfgCustomBase', 'cfgCustomKey', 'cfgCustomDecision',
    'cfgCustomReview', 'cfgCustomCarbon', 'cfgKeyBadge', 'cfgMode', 'cfgConcurrency', 'cfgThreshold',
    'cfgReviewThreshold', 'cfgPointComparison', 'cfgCompareAll', 'cfgCropPadding', 'cfgFolderPath',
    'cfgSortOrder', 'cfgRotation', 'cfgAutoWatch', 'cfgAutoGradeOnOpen', 'chkAutoGradeOnOpen',
    'cfgAutoNextAfterGrade', 'cfgAutoNextDelaySec', 'cfgAutoNextPauseOnUnresolved', 'cfgAutoNextOptionsRow',
    'cfgProxyUrl', 'cfgProxyDetected', 'cfgModelDatalist', 'providerTestLog', 'folderDiagLog',
    'btnSavePolicy', 'btnSaveProvider', 'btnSaveFolderSettings', 'btnTestProvider', 'btnClearGoogleKey',
    'btnFetchCustomModels', 'btnSettingsPickFolder', 'btnCheckFolder', 'cfgEnvFile',
    'cfgCustomSimpleModelRow', 'cfgCustomSingleModel', 'cfgAdvancedFold',
    'providerTestStatusText', 'cfgPolicyCapabilityNote', 'cfgReviewThresholdLabel',
  ];
  const els = Object.fromEntries(ids.map((id) => [id, makeEl(id === 'cfgProviderActive' || id === 'cfgMode' || id === 'cfgSortOrder' ? 'select' : 'div')]));
  let serverCfg = {
    provider: {
      active: 'google', hasGoogleApiKey: false,
      googleModels: { decision: 'd0', review: 'r0', carbon: 'c0' },
      customProfiles: [], customKeyBases: [],
    },
    grading: { mode: 'AUTO', concurrency: 3, threshold: 0.8, reviewThreshold: 0.8, pointComparisonEnabled: true, compareAll: false },
    scanner: { cropPadding: 0.012, rotation: 0, firstSide: 'front' },
    network: { proxyUrl: '' },
  };
  const patches = [];
  const requests = [];
  let customKeys = {};
  const googleKeyStore = { key: '' };

  const postJson = async (url, body) => {
    requests.push({ url, body: structuredClone(body) });
    if (url === '/api/config') {
      patches.push(structuredClone(body));
      if (body.provider) {
        const p = body.provider;
        if (p.active) serverCfg.provider.active = p.active;
        if (p.googleModels) serverCfg.provider.googleModels = { ...p.googleModels };
        if (p.googleApiKey) googleKeyStore.key = p.googleApiKey;
        if (p.clearGoogleKey) googleKeyStore.key = '';
        if (p.upsertCustomProfile) {
          const u = p.upsertCustomProfile;
          const list = serverCfg.provider.customProfiles.filter((x) => x.base !== u.base);
          list.push(u);
          serverCfg.provider.customProfiles = list;
          if (p.customApiKey) customKeys[u.base] = p.customApiKey;
          if (p.activateCustom !== false) serverCfg.provider.active = u.base;
        }
      }
      if (body.network) serverCfg.network = { ...serverCfg.network, ...body.network };
      if (body.grading) serverCfg.grading = { ...serverCfg.grading, ...body.grading };
      if (body.scanner) serverCfg.scanner = { ...serverCfg.scanner, ...body.scanner };
      return structuredClone({
        ...serverCfg,
        provider: {
          ...serverCfg.provider,
          hasGoogleApiKey: Boolean(googleKeyStore.key),
          customKeyBases: Object.keys(customKeys),
        },
      });
    }
    if (url === '/api/provider/import-env') {
      return { ok: true, fingerprint: 'FP123', multiKeyFallback: true, config: { ...serverCfg, provider: { ...serverCfg.provider, hasGoogleApiKey: true } } };
    }
    if (url === '/api/provider/models') return { models: ['mock-vision-a', 'mock-vision-b', 'mock-vision-c'] };
    if (url === '/api/provider/test') return probeResponse || { lines: ['快判：连接正常（模拟）', '复核：连接正常（模拟）'] };
    if (url === '/api/folder/select') {
      serverCfg.scanner.folderPath = body.folderPath;
      return { ok: true, folder: {} };
    }
    return {};
  };

  const configClient = createConfigClient({
    postJson,
    getJson: async () => serverCfg,
    initialConfig: structuredClone(serverCfg),
  });

  const view = createSettingsView({
    getElement: (id) => els[id] || null,
    doc: { createElement: (t) => makeEl(t) },
    callbacks: { getConfig: () => configClient.get() },
  });
  view.renderForm(configClient.get());
  const alerts = [];
  const statuses = [];
  const cancelled = [];
  const refreshed = [];
  const controller = createSettingsController({
    configClient,
    view,
    getElement: (id) => els[id] || null,
    postJson,
    getJson: async (url) => {
      requests.push({ url, method: 'GET' });
      return { missing: false, displayPath: 'D:\\Scan', totalCount: 2, unsupportedCount: 1, files: [{ name: '卷1.jpg' }] };
    },
    hooks: {
      alert: (m) => alerts.push(m),
      setStatus: (m, k) => statuses.push([m, k]),
      cancelAutoNext: (o) => cancelled.push(o),
      refreshFolderFiles: async (o) => { refreshed.push(o); },
      isSourceKindNone: () => true,
      updateAppStatusBadge: () => {},
    },
  });

  return { controller, view, els, configClient, requests, patches, alerts, statuses, cancelled, refreshed };
}

test('单模型只启用主评自评门槛，暂不生效的设置不会被提交，切回原供应商恢复', async () => {
  const { controller, els, patches } = makeRig();
  controller.bindEvents();
  els.cfgProviderActive.value = '__new_custom__';
  await els.cfgProviderActive.dispatch('change');
  els.cfgCustomName.value = 'Example';
  els.cfgCustomBase.value = 'https://provider.example/v1';
  els.cfgCustomSingleModel.value = 'vision';
  els.cfgCustomKey.value = 'dummy';
  await els.cfgCustomKey.dispatch('input');
  assert.equal(els.cfgKeyBadge.textContent, '表单未保存');
  assert.equal(els.cfgMode.disabled, false);
  await controller.saveProvider();
  assert.match(els.cfgKeyBadge.textContent, /未验证/);
  assert.match(els.cfgPolicyCapabilityNote.textContent, /只用一个模型.*由你确认.*灰色选项暂不生效.*保留/);
  assert.equal(els.cfgReviewThresholdLabel.textContent, '主评通过门槛');
  for (const id of ['cfgMode', 'cfgThreshold', 'cfgCompareAll']) assert.equal(els[id].disabled, true);
  assert.equal(els.cfgReviewThreshold.disabled, false);
  els.cfgReviewThreshold.value = '0.93';
  await controller.savePolicy();
  const patch = patches.at(-1).grading;
  assert.equal(patch.reviewThreshold, 0.93);
  for (const key of ['mode', 'threshold', 'compareAll']) assert.equal(Object.hasOwn(patch, key), false);
  els.cfgProviderActive.value = 'google';
  await els.cfgProviderActive.dispatch('change');
  els.cfgGoogleKey.value = 'dummy';
  await controller.saveProvider();
  for (const id of ['cfgMode', 'cfgThreshold', 'cfgCompareAll']) assert.equal(els[id].disabled, false);
  assert.equal(els.cfgReviewThresholdLabel.textContent, '复核通过门槛');
});

test('试连明确标识未测快判，修改 Key 后过期提示与晚到的响应都不会误报', async () => {
  const probe = createDeferred();
  const { controller, els } = makeRig(probe.promise);
  controller.bindEvents();
  const old = controller.testProvider();
  els.cfgGoogleKey.value = 'dummy';
  await els.cfgGoogleKey.dispatch('input');
  probe.resolve({ ok: true, mode: 'vision', skippedDecisions: true, lines: ['模拟读图通过'] });
  assert.equal((await old).reason, 'stale');
  assert.equal(els.providerTestStatusText.textContent, '');
  await controller.testProvider();
  assert.match(els.providerTestStatusText.textContent, /本次未测试快判模型/);
  els.cfgGoogleReview.value = 'other';
  await els.cfgGoogleReview.dispatch('input');
  assert.equal(els.providerTestStatusText.textContent, '');
  assert.equal(els.providerTestLog.hidden, true);
});

test('B07 form -> patch whitelist drops extra keys and preserves types/defaults', () => {
  const p = buildProviderPatch({
    active: 'google',
    googleModels: { decision: 'gd', review: 'gr', carbon: 'gc', extra: 'NO' },
    googleApiKey: '  fake-key  '.trim(),
    proxyUrl: 'http://127.0.0.1:8080',
    customName: 'SHOULD_NOT_LEAK',
    adminEscalation: true,
  });
  assert.deepEqual(Object.keys(p), ['provider', 'network']);
  assert.deepEqual(Object.keys(p.provider), ['active', 'googleModels', 'googleApiKey']);
  assert.deepEqual(Object.keys(p.provider.googleModels), ['decision', 'review', 'carbon']);
  assert.equal('customName' in p.provider, false);

  const pCustom = buildProviderPatch({ active: '__new_custom__', customName: 'N', customBase: 'B', customModels: { decision: 'a', review: 'b', carbon: 'c' }, customApiKey: '' });
  assert.equal('customApiKey' in pCustom.provider, false, 'empty custom key omitted so existing stored key is not wiped');

  const pol = buildPolicyPatch({ mode: 'AUTO', concurrency: '4', threshold: '0.7', reviewThreshold: '0.9', pointComparisonEnabled: 1, compareAll: 0, cropPadding: '0.02', promptOverride: 'BAD' });
  assert.deepEqual(Object.keys(pol), ['grading', 'scanner']);
  assert.deepEqual(Object.keys(pol.grading), ['mode', 'concurrency', 'threshold', 'reviewThreshold', 'pointComparisonEnabled', 'compareAll']);
  assert.equal(pol.grading.concurrency, 4);
  assert.equal('promptOverride' in pol, false);

  const sc = buildScannerPatch({ folderPath: 'C:\\Scans', sortOrder: 'name-asc', rotation: '450', autoWatch: true, autoGradeOnOpen: false, autoNextAfterGrade: false, autoNextDelaySec: '', autoNextPauseOnUnresolved: false, prompt: 'BAD' });
  assert.equal('folderPath' in sc, false);
  assert.equal(sc.rotation, 90);
  assert.equal(sc.autoNextDelaySec, 2);
  assert.equal('prompt' in sc, false);
  assert.equal(buildScannerPatch({ folderPath: '' }).folderPath, '');
});

test('B07 provider Google/custom switch, fake keys, proxy and key hygiene via configClient', async () => {
  const r = makeRig();
  r.els.cfgGoogleDecision.value = 'gd2';
  r.els.cfgGoogleKey.value = 'fake-google-secret-key-0001';
  r.els.cfgProxyUrl.value = 'http://127.0.0.1:7890';
  await r.controller.saveProvider();
  assert.equal(r.configClient.get().provider.hasGoogleApiKey, true);
  assert.equal(r.configClient.get().network.proxyUrl, 'http://127.0.0.1:7890');
  assert.equal(r.els.cfgGoogleKey.value, '', 'key input cleared after render');
  assert.ok(!JSON.stringify(r.configClient.get()).includes('fake-google-secret-key-0001'));

  // Switch to custom provider panel and save custom profile + fake key.
  r.els.cfgProviderActive.value = '__new_custom__';
  r.controller.onProviderSelectChange();
  assert.equal(r.els.cfgCustomPanel.hidden, false);
  assert.equal(r.els.cfgGooglePanel.hidden, true);
  r.els.cfgCustomName.value = '自定义视觉';
  r.els.cfgCustomBase.value = 'http://127.0.0.1:12345/v1';
  r.view.setSettingsMode('advanced');
  r.els.cfgCustomDecision.value = 'm-d';
  r.els.cfgCustomReview.value = 'm-r';
  r.els.cfgCustomCarbon.value = 'm-c';
  r.els.cfgCustomKey.value = 'fake-custom-secret-key-0002';
  await r.controller.saveProvider();
  assert.equal(r.configClient.get().provider.active, 'http://127.0.0.1:12345/v1');
  assert.deepEqual(r.configClient.get().provider.customKeyBases, ['http://127.0.0.1:12345/v1']);
  assert.ok(!JSON.stringify(r.configClient.get()).includes('fake-custom-secret-key-0002'));
  assert.equal(r.els.cfgCustomKey.value, '');

  // Fetch models (fake key + local URL) updates datalist only.
  r.els.cfgCustomBase.value = 'http://127.0.0.1:12345/v1';
  r.els.cfgCustomKey.value = 'fake-model-list-key';
  await r.controller.fetchCustomModels();
  assert.equal(r.els.cfgModelDatalist.children.length, 3);
  assert.ok(r.els.providerTestLog.textContent.includes('已找到 3 个模型'));

  // Mock connection test (no real fetch performed by controller).
  await r.controller.testProvider();
  assert.ok(r.els.providerTestLog.textContent.includes('模拟'));
  const ctrlSrc = await import('node:fs').then((fs) => fs.readFileSync(new URL('../public/settings/controller.js', import.meta.url), 'utf8'));
  assert.doesNotMatch(ctrlSrc, /\bfetch\s*\(/, 'settings controller never calls raw global fetch directly');
});

test('展开与收起高级设置保留自定义草稿，测试和保存只使用可见模式', async () => {
  const { controller, els, requests, patches } = makeRig();
  controller.bindEvents();
  els.cfgProviderActive.value = '__new_custom__';
  await els.cfgProviderActive.dispatch('change');
  const draft = {
    cfgCustomName: '本地测试',
    cfgCustomBase: 'https://provider.example/v1',
    cfgCustomSingleModel: 'simple-vision',
    cfgCustomKey: 'dummy-typed-key',
  };
  for (const [id, value] of Object.entries(draft)) els[id].value = value;
  for (const open of [true, false, true]) {
    els.cfgAdvancedFold.open = open;
    await els.cfgAdvancedFold.dispatch('toggle');
    assert.equal(els.cfgCustomSimpleModelRow.hidden, open);
    for (const [id, value] of Object.entries(draft))
      assert.equal(els[id].value, value);
    if (open && !els.cfgCustomReview.value)
      els.cfgCustomReview.value = 'advanced-vision';
    assert.equal(els.cfgCustomReview.value, 'advanced-vision');
    await controller.testProvider();
    assert.deepEqual(requests.at(-1).body.target.modelsList, [
      open ? 'advanced-vision' : 'simple-vision',
    ]);
  }
  await controller.useSingleModelOnly();
  assert.equal(
    patches.at(-1).provider.upsertCustomProfile.models.review,
    'advanced-vision',
  );
});

test('B07 env import, clear key, policy, folder settings and check folder all preserved', async () => {
  const r = makeRig();
  const envFile = new File(['DECISIONS_API_KEY=fake-env-secret-key'], 'sample.env', { type: 'text/plain' });
  await r.controller.importEnvFile(envFile);
  assert.ok(r.els.providerTestLog.textContent.includes('FP123') && r.els.providerTestLog.textContent.includes('DECISIONS_API_KEY'));
  assert.ok(!JSON.stringify(r.configClient.get()).includes('fake-env-secret-key'));

  await r.controller.clearGoogleKey();
  assert.equal(r.configClient.get().provider.hasGoogleApiKey, false);

  r.els.cfgMode.value = 'AUTO';
  r.els.cfgConcurrency.value = '5';
  r.els.cfgThreshold.value = '0.75';
  r.els.cfgReviewThreshold.value = '0.85';
  r.els.cfgPointComparison.checked = true;
  r.els.cfgCompareAll.checked = true;
  r.els.cfgCropPadding.value = '0.02';
  await r.controller.savePolicy();
  assert.equal(r.configClient.get().grading.concurrency, 5);
  assert.equal(r.configClient.get().grading.compareAll, true);
  assert.equal(r.statuses.at(-1)[0], '评分与切题设置已保存。');

  // Folder save with non-empty path selects folder on server and omits folderPath from /api/config patch.
  r.els.cfgFolderPath.value = 'C:\\Scans\\数学';
  r.els.cfgSortOrder.value = 'name-asc';
  r.els.cfgRotation.value = '180';
  r.els.cfgAutoWatch.checked = true;
  r.els.cfgAutoNextAfterGrade.checked = false;
  r.els.cfgAutoNextDelaySec.value = '';
  await r.controller.saveFolderSettings();
  assert.ok(r.requests.some((q) => q.url === '/api/folder/select'));
  const lastCfgPatch = r.patches.at(-1);
  assert.equal('folderPath' in lastCfgPatch.scanner, false);
  assert.equal(lastCfgPatch.scanner.rotation, 180);
  assert.equal(lastCfgPatch.scanner.autoNextDelaySec, 2);
  assert.equal(r.cancelled.length, 1, 'autoNext disabled triggers silent cancel');
  assert.equal(r.refreshed.length, 1);
  assert.equal(r.statuses.at(-1)[0], '扫描文件夹与识别设置已保存。');

  await r.controller.checkFolder();
  assert.ok(r.els.folderDiagLog.textContent.includes('检测成功：D:\\Scan') && r.els.folderDiagLog.textContent.includes('1 个 TIFF / PDF'));
  r.els.cfgFolderPath.value = '';
  await r.controller.checkFolder();
  assert.equal(r.els.folderDiagLog.textContent, '请先输入或浏览选择扫描仪输出文件夹路径。');

  // bindEvents / dispose cleans all settings listeners.
  const b = r.controller.bindEvents({ getElement: (id) => r.els[id] || null });
  b.dispose();
  const prevCount = r.patches.length;
  await r.els.btnSavePolicy.dispatch('click');
  await new Promise((res) => setTimeout(res, 10));
  assert.equal(r.patches.length, prevCount, 'disposed settings button issues 0 config patches');
});
