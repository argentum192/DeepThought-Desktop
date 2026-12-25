import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createBrandEasterEgg } from '../public/ui/seasonal.js';
import {
  FakeElement,
  installDailyDomEnvironment,
} from './helpers/fake-daily-dom.mjs';
import { createSettingsView } from '../public/settings/view.js';
import { createSettingsController } from '../public/settings/controller.js';
import { createConfigClient } from '../public/settings/config-client.js';
import { createProbePng } from '../lib/model-probe.mjs';
import { createDesktopServer } from '../server.mjs';
import { buildPrefsKey } from '../public/daily/repository.js';
import { mountDaily } from './helpers/mount-daily.mjs';
import { waitForCondition } from './helpers/fake-daily-dom.mjs';
import { DEEPSEEK_OFFICIAL_BASE } from '../public/shared/execution-plan.js';

const htmlPath = new URL('../public/index.html', import.meta.url);

test('彩蛋 42 的第二层：只点数字展开迷你批阅单，点其他位置关闭，键盘 Escape 可用且不抢焦点', () => {
  const trigger = new FakeElement('button', 'brandEasterEgg');
  const bubble = new FakeElement('div', 'brandEggBubble');
  bubble.hidden = true;
  const map = new Map([
    ['brandEasterEgg', trigger],
    ['brandEggBubble', bubble],
  ]);
  let focusCalled = false;
  const doc = {
    getElementById: (id) => map.get(id) || null,
    createElement: (tag) => {
      const el = new FakeElement(tag);
      const origFocus = el.focus;
      el.focus = (...a) => {
        focusCalled = true;
        return origFocus.apply(el, a);
      };
      return el;
    },
  };
  const egg = createBrandEasterEgg({ document: doc });
  for (let i = 0; i < 5; i++) trigger.onclick();
  assert.equal(bubble.hidden, false);
  assert.match(bubble.textContent, /42/);
  const btn42 = bubble.children.find((c) => c.dataset?.egg42 === '1');
  assert.ok(btn42, '42 chip button rendered');
  const slip = bubble.children.find((c) => c.className === 'egg42-slip');
  assert.ok(slip);
  assert.equal(slip.hidden, true);

  btn42.onclick({ stopPropagation() {} });
  assert.equal(egg.isSlipOpen(), true);
  assert.equal(slip.hidden, false);
  const slipText = slip.children.map((c) => c.textContent).join(' ');
  assert.ok(slipText.includes('作答 42'));
  assert.ok(slipText.includes('得分 待核'));
  assert.ok(slipText.includes('请补充题干'));

  // Clicking on 42 bubble target doesn't close the bubble.
  bubble.onclick({ target: { dataset: { egg42: '1' } } });
  assert.equal(bubble.hidden, false);

  // Escape closes slip without hiding bubble or propagating to global shortcuts.
  let stopped = false;
  btn42.onkeydown({
    key: 'Escape',
    stopPropagation() {
      stopped = true;
    },
  });
  assert.equal(stopped, true);
  assert.equal(egg.isSlipOpen(), false);

  // Clicking elsewhere on bubble closes it.
  bubble.onclick();
  assert.equal(bubble.hidden, true);
  assert.equal(focusCalled, false);

  // Legacy minimal document (no createElement) still behaves identically for original bubble.
  const bubble2 = new FakeElement('div', 'b2');
  const docMinimal = { getElementById: () => bubble2 };
  const egg2 = createBrandEasterEgg({ document: docMinimal });
  egg2.hide();
  egg2.hide();
  // trigger 5 times via fresh instance
  const tr = new FakeElement('button');
  bubble2.hidden = true;
  const trigDoc = {
    getElementById: (id) => (id === 'brandEasterEgg' ? tr : bubble2),
  };
  const egg3 = createBrandEasterEgg({ document: trigDoc });
  for (let i = 0; i < 5; i++) tr.onclick();
  assert.match(bubble2.textContent, /42/);
  bubble2.onclick();
  assert.equal(bubble2.hidden, true);
  egg.destroy();
  egg2.destroy();
  egg3.destroy();
});

test('彩蛋 42 气泡：展开小抄时暂停计时，收起或 Esc 后恢复自动关闭', async (t) => {
  const trigger = new FakeElement('button', 'brandEasterEgg');
  const bubble = new FakeElement('div', 'brandEggBubble');
  bubble.hidden = true;
  const map = new Map([
    ['brandEasterEgg', trigger],
    ['brandEggBubble', bubble],
  ]);
  const doc = {
    getElementById: (id) => map.get(id) || null,
    createElement: (tag) => new FakeElement(tag),
  };
  const egg = createBrandEasterEgg({ document: doc, displayMs: 50 });
  t.after(() => egg.destroy());
  for (let i = 0; i < 5; i++) trigger.onclick();
  assert.equal(bubble.hidden, false);
  const btn42 = bubble.children.find((c) => c.dataset?.egg42 === '1');
  btn42.onclick({ stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(bubble.hidden, false, 'slip open pauses auto-hide');
  assert.equal(egg.isSlipOpen(), true);

  btn42.onclick({ stopPropagation() {} });
  assert.equal(egg.isSlipOpen(), false);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(bubble.hidden, true, 'auto-hides after toggling slip closed');

  for (let i = 0; i < 5; i++) trigger.onclick();
  btn42.onclick({ stopPropagation() {} });
  btn42.onkeydown({ key: 'Escape', stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(bubble.hidden, true, 'auto-hides after Escape closes slip');
});

test('彩蛋 深海来信：DeepSeek 读图测试成功出现小鲸尾，点击只播放本地动画不再次发请求', async (t) => {
  const env = installDailyDomEnvironment({
    htmlText: await readFile(htmlPath, 'utf8'),
    baseUrl: '',
    downloads: { items: [] },
    idbBacking: new Map(),
    localStorageMap: new Map(),
  });
  t.after(() => env.restore());
  const $ = (id) => env.elements.get(id) || null;
  const cfg = {
    provider: {
      active: DEEPSEEK_OFFICIAL_BASE,
      hasGoogleApiKey: false,
      googleModels: {
        decision: 'gemini-decision-1',
        review: 'gemini-4-hydrogen',
        carbon: 'gemini-4-carbon',
      },
      customProfiles: [
        {
          name: 'DeepSeek 官方',
          base: DEEPSEEK_OFFICIAL_BASE,
          models: {
            decision: 'deepseek-flash',
            review: 'deepseek-flash',
            carbon: 'deepseek-flash',
          },
          singleModel: true,
          settingsMode: 'simple',
        },
      ],
      customKeyBases: [DEEPSEEK_OFFICIAL_BASE],
      modelChecks: {},
    },
    grading: {
      mode: 'AUTO',
      concurrency: 3,
      threshold: 0.8,
      reviewThreshold: 0.8,
      pointComparisonEnabled: true,
      compareAll: false,
    },
    scanner: { cropPadding: 0.012, rotation: 0, firstSide: 'front' },
    network: { proxyUrl: '' },
  };
  let testCalls = 0;
  const postJson = async (url) => {
    if (url === '/api/provider/test') {
      testCalls++;
      return {
        ok: true,
        mode: 'vision',
        deepseekProbePassed: true,
        lines: ['deepseek-flash：连接与看图测试通过'],
        results: [
          { ok: true, model: 'deepseek-flash', message: '连接与看图测试通过' },
        ],
        config: structuredClone(cfg),
      };
    }
    if (url === '/api/config') return structuredClone(cfg);
    return {};
  };
  const configClient = createConfigClient({
    postJson,
    getJson: async () => cfg,
    initialConfig: structuredClone(cfg),
  });
  const view = createSettingsView({
    getElement: $,
    doc: globalThis.document,
    callbacks: { getConfig: () => configClient.get() },
  });
  const controller = createSettingsController({
    configClient,
    view,
    getElement: $,
    postJson,
    getJson: async () => ({}),
    hooks: { alert() {}, setStatus() {} },
    whaleNoteMs: 50,
  });
  view.renderForm(configClient.get());
  await controller.testProvider();
  assert.equal(testCalls, 1);
  assert.equal(
    $('whaleTailEgg').hidden,
    false,
    'whale tail appears after DeepSeek vision probe passes',
  );

  const beforeClick = testCalls;
  $('whaleTailEgg').onclick
    ? $('whaleTailEgg').onclick()
    : controller.whaleTailClick();
  controller.whaleTailClick();
  assert.equal($('whaleTailNote').hidden, false);
  assert.equal(
    $('whaleTailNote').textContent.trim(),
    '看得见。最后一排也看得见。',
  );
  assert.equal($('whaleTailEgg').classList.contains('whale-flip'), true);
  assert.equal(
    testCalls,
    beforeClick,
    'clicking whale tail never re-runs model probe',
  );
  await new Promise((r) => setTimeout(r, 120));
  assert.equal($('whaleTailNote').hidden, true, 'whale tail note auto-hides');
});

test('设置简易视图：DeepSeek 并列选项默认简易，隐藏地址与三阶段输入，两行摘要与重启持久化', async (t) => {
  const env = installDailyDomEnvironment({
    htmlText: await readFile(htmlPath, 'utf8'),
    baseUrl: '',
    downloads: { items: [] },
    idbBacking: new Map(),
    localStorageMap: new Map(),
  });
  t.after(() => env.restore());
  const $ = (id) => env.elements.get(id) || null;

  const tmp = await mkdtemp(path.join(os.tmpdir(), 'pg-ds-ui-cfg-'));
  const dataDir = path.join(tmp, 'data');
  await mkdir(dataDir, { recursive: true });
  t.after(async () => {
    const { rm } = await import('node:fs/promises');
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
  });

  const serverApp = createDesktopServer({
    dataDir,
    fetcher: async () => Response.json({}),
  });
  const addr = await serverApp.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  t.after(() => serverApp.close().catch(() => {}));

  const postJson = async (url, body) => {
    const res = await fetch(base + url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    const j = await res.json();
    if (!res.ok) throw new Error(j.error || String(res.status));
    return j;
  };
  const getJson = async (url) => (await fetch(base + url)).json();
  const configClient = createConfigClient({ postJson, getJson });
  await configClient.load();

  const view = createSettingsView({
    getElement: $,
    doc: globalThis.document,
    callbacks: { getConfig: () => configClient.get() },
  });
  const controller = createSettingsController({
    configClient,
    view,
    getElement: $,
    postJson,
    getJson,
    hooks: {
      alert: (m) => {
        throw new Error(m);
      },
      setStatus() {},
      updateAppStatusBadge() {},
    },
  });
  controller.render();

  // Select DeepSeek 官方 from dropdown (always listed alongside Google and custom).
  const optionValues = $('cfgProviderActive').children.map((o) => o.value);
  assert.ok(optionValues.includes('google'));
  assert.ok(optionValues.includes(DEEPSEEK_OFFICIAL_BASE));

  $('cfgProviderActive').value = DEEPSEEK_OFFICIAL_BASE;
  controller.onProviderSelectChange();
  assert.equal($('cfgGooglePanel').hidden, true);
  assert.equal($('cfgCustomPanel').hidden, false);
  assert.equal(
    $('cfgCustomBaseLabel').hidden,
    true,
    'DeepSeek simple hides base input',
  );
  assert.equal($('cfgCustomNameLabel').hidden, true);
  assert.equal(
    $('cfgCustomSingleModelLabel').hidden,
    true,
    'three-stage / custom single input hidden for DeepSeek simple',
  );
  assert.equal($('cfgDeepSeekModelLabel').hidden, false);
  assert.equal($('cfgDeepSeekModel').value, 'deepseek-flash');
  assert.equal($('cfgAdvancedFold').open, false);

  // Type only API Key and save.
  $('cfgCustomKey').value = 'sk-ui-deepseek-key-112233';
  await controller.saveProvider();
  assert.equal(configClient.get().provider.active, DEEPSEEK_OFFICIAL_BASE);
  assert.equal($('cfgCustomKey').value, '', 'key input cleared after save');
  const pub = configClient.get();
  assert.equal(pub.provider.customProfiles[0].singleModel, true);
  assert.ok(!JSON.stringify(pub).includes('sk-ui-deepseek-key-112233'));

  // Two-line summary shown.
  assert.equal(
    $('cfgDailySummary').textContent,
    '逐空批阅　每页 1 次 · 可试判 · 看不清的空由你确认',
  );
  assert.equal(
    $('cfgPaperSummary').textContent,
    '阅卷台　　每题 1 次 · 无独立复核或自动终审',
  );

  // Restart server -> single-model config still effective.
  await serverApp.close();
  const app2 = createDesktopServer({
    dataDir,
    fetcher: async () => Response.json({}),
  });
  await app2.listen(0, '127.0.0.1');
  t.after(() => app2.close().catch(() => {}));
  const reloaded = await getJson('/api/config').catch(() => null);
  void reloaded;
  const full = await app2.store.loadConfig();
  assert.equal(full.provider.active, DEEPSEEK_OFFICIAL_BASE);
  assert.equal(full.provider.customProfiles[0].singleModel, true);
  assert.equal(
    full.provider.customKeys[DEEPSEEK_OFFICIAL_BASE],
    'sk-ui-deepseek-key-112233',
  );
});

test('彩蛋 红笔下班：最后一个待核项人工确认保存后合盖红笔并提示交卷，未评完不可触发', async (t) => {
  const folder = path.join(os.tmpdir(), `pg-redpen-${Date.now()}`);
  await mkdir(folder, { recursive: true });
  const names = ['p1.jpg', 'p2.jpg'];
  for (const n of names)
    await writeFile(
      path.join(folder, n),
      Buffer.from(createProbePng('AB123').png),
    );

  const rulesText = '1 | 2 | A';
  const modelBody = JSON.stringify({
    layout: 'match',
    blanks: [
      {
        id: '1',
        score: -1,
        transcription: '',
        reason: '看不清',
        x: 200,
        y: 300,
      },
    ],
  });
  const server = createDesktopServer({
    dataDir: path.join(folder, '..', `pg-redpen-data-${Date.now()}`),
    fetcher: async (url) => {
      if (String(url).endsWith('/chat/completions')) {
        return Response.json({
          choices: [{ finish_reason: 'stop', message: { content: modelBody } }],
        });
      }
      throw new Error('unexpected upstream ' + url);
    },
  });
  await server.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${server.server.address().port}`;
  t.after(async () => {
    await server.close().catch(() => {});
    const { rm } = await import('node:fs/promises');
    await rm(folder, { recursive: true, force: true }).catch(() => {});
  });

  await server.store.saveConfig({
    provider: {
      active: DEEPSEEK_OFFICIAL_BASE,
      customProfiles: [
        {
          name: 'DeepSeek 官方',
          base: DEEPSEEK_OFFICIAL_BASE,
          models: { review: 'deepseek-flash' },
          singleModel: true,
        },
      ],
      customKeys: { [DEEPSEEK_OFFICIAL_BASE]: 'sk-ds' },
    },
    scanner: { folderPath: folder, firstSide: 'single' },
  });

  const prefs = {
    front: rulesText,
    scanMode: 'single',
    decisionPrefs: { mode: 'detail', threshold: 0.98 },
  };
  const env = installDailyDomEnvironment({
    htmlText: await readFile(htmlPath, 'utf8'),
    baseUrl: base,
    downloads: { items: [] },
    idbBacking: new Map(),
    localStorageMap: new Map([[buildPrefsKey(folder), JSON.stringify(prefs)]]),
  });
  globalThis.confirm = () => true;
  const $ = (id) => env.elements.get(id);
  const mounted = await mountDaily();
  t.after(() => {
    try {
      mounted.dispose();
    } finally {
      env.restore();
    }
  });

  await waitForCondition(
    () => $('path').value && !$('setup').disabled,
    '载入',
    3000,
  );
  $('batch').dispatch('click');
  await waitForCondition(
    () => $('notice').textContent.includes('批阅完成'),
    '批完两页',
    4000,
  );
  assert.equal(
    $('redPenCapEgg').hidden,
    true,
    'cap hidden while pending blanks remain',
  );

  // Page index at last page (p2): confirm its pending blank with score 0 -> still 1 pending on p1.
  const inputOnLast = () => {
    const rows = $('results').children.filter((c) => c.dataset?.id === '1');
    return rows[0]?.children[0]?.querySelector?.('input') || null;
  };
  void inputOnLast;
  // Find score number inputs inside results by tagName
  const findScoreInputs = () => {
    const out = [];
    const walk = (el) => {
      if (!el) return;
      if (el.tagName === 'INPUT' && el.min === '0') out.push(el);
      for (const c of el.children || []) walk(c);
    };
    for (const c of $('results').children) walk(c);
    return out;
  };
  let inputs = findScoreInputs();
  assert.equal(inputs.length, 1);
  inputs[0].value = '2';
  await inputs[0].onchange();
  assert.equal(
    $('redPenCapEgg').hidden,
    true,
    'still one page pending -> cap stays hidden',
  );

  // Go to previous page and confirm its pending blank -> now 0 pending across all graded pages.
  $('prev').dispatch('click');
  await new Promise((r) => setTimeout(r, 50));
  inputs = findScoreInputs();
  assert.equal(inputs.length, 1);
  inputs[0].value = '0';
  await inputs[0].onchange();
  await waitForCondition(() => !$('redPenCapEgg').hidden, '红笔笔帽出现', 2000);

  $('redPenCapEgg').dispatch('click');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal($('redPenOffDutyNote').hidden, false);
  assert.equal(
    $('redPenOffDutyNote').textContent.trim(),
    '这次，轮到老师交卷了。',
  );
});
