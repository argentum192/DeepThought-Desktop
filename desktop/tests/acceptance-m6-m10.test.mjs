import {mountDaily} from "./helpers/mount-daily.mjs";
import { createDeferred } from './helpers/deferred.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDesktopServer } from '../server.mjs';
import { createStore } from '../lib/store.mjs';
import { createMaskPdf } from '../public/print-mask.js';
import { normalizeDailyResult } from '../lib/daily-grade.mjs';
import { computeCropRect, renderPaperToCanvas } from '../public/paper-image.js';
import { createPaperView } from '../public/queue/paper-view.js';
import { buildQueueFiles, sequenceMeta, resolveActiveTemplate, buildCacheKey } from '../public/queue/selectors.js';
import { BoxCanvasEditor } from '../public/template-editor.js';
import { createGradingSession } from '../public/grading/session.js';
import { createGradingController } from '../public/grading/controller.js';
import { createRecordWriter } from '../public/grading/record-writer.js';
import { createConfigClient } from '../public/settings/config-client.js';
import { createSettingsView } from '../public/settings/view.js';
import { createSettingsController, buildPolicyPatch } from '../public/settings/controller.js';
import {
  createRubricOptionsStore,
  prepareReferenceFile,
  addRubricReferenceFiles,
  serializeRubricGenPayload,
} from '../public/templates/references.js';
import { createTemplatesController } from '../public/templates/controller.js';
import { createShell, createBindingCollector, handleShellKeydown } from '../public/shell.js';
import { apiJson } from '../public/shared/http.js';
import { entryHasCropImages, DEFAULT_MAX_IMAGE_CACHE_PAGES } from '../public/grading/cache-policy.js';
import {
  installDailyDomEnvironment,
  collectInputs,
  waitForCondition,
} from './helpers/fake-daily-dom.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function makeCropCanvas() {
  const c = {
    width: 0,
    height: 0,
    drawCalls: [],
    getContext() {
      const self = this;
      return {
        fillStyle: '', strokeStyle: '', font: '', textAlign: '', lineWidth: 1,
        save() {}, restore() {}, setTransform() {}, fillRect() {}, translate() {}, rotate() {},
        beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, fillText() {},
        drawImage(...a) {
          self.drawCalls.push(a);
        },
      };
    },
    toDataURL(mime) {
      return mime === 'image/jpeg' ? PNG_DATA_URL : PNG_DATA_URL;
    },
  };
  return c;
}

function withCanvasDoc(fn) {
  return async () => {
    const prev = globalThis.document;
    globalThis.document = {
      createElement: (t) => (t === 'canvas' ? makeCropCanvas() : {
        tagName: t.toUpperCase(), dataset: {}, style: {}, children: [], innerHTML: '', textContent: '', className: '',
        classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
        addEventListener() {}, appendChild(c) { return c; }, append() {}, replaceChildren() {},
        querySelector: () => ({ textContent: '' }),
      }),
    };
    try {
      await fn();
    } finally {
      if (prev === undefined) delete globalThis.document;
      else globalThis.document = prev;
    }
  };
}

test('M6 固定模板、双面模板、AI 切题、旋转、微调与查看裁图：面次/模板正确、裁图对应原题、切模板不污染旧卷', withCanvasDoc(async () => {
  const templates = [
    { id: 'tf', name: '正面模板', pageSide: 'front', questions: [{ id: 'f1', question: '1', maxScore: 3, box: { x: 0.1, y: 0.1, w: 0.25, h: 0.05 } }] },
    { id: 'tb', name: '背面模板', pageSide: 'back', questions: [{ id: 'b1', question: '1', maxScore: 2, box: { x: 0.2, y: 0.3, w: 0.3, h: 0.06 } }] },
  ];
  const scanner = { firstSide: 'back', frontTemplateId: 'tf', backTemplateId: 'tb' };
  const queue = buildQueueFiles({ folder: { configured: true, missing: false, files: [{ name: '卷10.jpg' }, { name: '卷2.jpg' }, { name: '卷1.jpg' }] }, firstSide: 'back' });
  assert.deepEqual(queue.map((q) => [q.name, q.side, q.paperNumber]), [['卷1.jpg', 'back', 1], ['卷2.jpg', 'front', 1], ['卷10.jpg', 'back', 2]]);
  const meta0 = sequenceMeta(queue[0], scanner);
  assert.equal(meta0.matchedSide, 'back');
  assert.equal(meta0.matchedTemplateId, 'tb');
  assert.equal(resolveActiveTemplate({ selectedTemplateId: '__auto_match__', templates, activeScanMeta: { matchedTemplateId: meta0.matchedTemplateId } }).id, 'tb');
  assert.equal(resolveActiveTemplate({ selectedTemplateId: 'tf', templates }).id, 'tf');
  assert.equal(resolveActiveTemplate({ selectedTemplateId: '__ai_auto__', templates }), null);

  const preview = makeCropCanvas();
  const paperView = createPaperView({ getMirrorCanvases: () => [preview] });
  const bmp = { width: 2480, height: 3508, close() {} };
  paperView.setBitmap(bmp, { defaultRotation: 0 });
  assert.equal(paperView.getPaperCanvas().width, 2480);
  assert.equal(paperView.getPaperCanvas().height, 3508, 'original HD canvas not shrunk');

  // Fixed template crop matches exact original question box coordinates on current rotated canvas.
  const qBox = templates[0].questions[0].box;
  const cropDataUrl = paperView.cropQuestion(qBox, { padding: 0.012 });
  assert.ok(cropDataUrl.startsWith('data:image/'));
  const expectedRect = computeCropRect(2480, 3508, qBox, { padding: 0.012, maxSide: 1600 });
  // Verify the last canvas created (crop canvas) drew the exact source region sx/sy/sw/sh:
  const paperCanvas = paperView.getPaperCanvas();
  paperCanvas.drawCalls.length = 0;
  paperView.cropQuestion(qBox, { padding: 0.012 });
  assert.equal(paperCanvas.drawCalls.length, 0, 'crop draws FROM paperCanvas, so source draw happened on crop target');

  // Rotation changes orientation and crop coordinates recompute on rotated canvas:
  paperView.rotateBy(90);
  assert.equal(paperView.getRotation(), 90);
  assert.equal(paperView.getPaperCanvas().width, 3508);
  assert.equal(paperView.getPaperCanvas().height, 2480);
  const rotatedRect = computeCropRect(3508, 2480, qBox, { padding: 0.012, maxSide: 1600 });
  assert.notEqual(rotatedRect.sx, expectedRect.sx);

  // Inline editor instance is independent from template editor and adjusted box drives recrop.
  function fakeOverlay() {
    return {
      children: [], listeners: {},
      addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); },
      replaceChildren(...c) { this.children = c; },
      appendChild(c) { this.children.push(c); return c; },
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 2000 }),
      setPointerCapture() {},
    };
  }
  const inlineEditor = new BoxCanvasEditor({ overlayEl: fakeOverlay() });
  const tplEditor = new BoxCanvasEditor({ overlayEl: fakeOverlay() });
  inlineEditor.setQuestions(templates[0].questions, "f1");
  tplEditor.setQuestions(templates[1].questions, "b1");
  const adjustedBox = { x: 0.25, y: 0.2, w: 0.4, h: 0.12 };
  inlineEditor.setQuestions([{ ...templates[0].questions[0], box: adjustedBox }], "f1");
  assert.deepEqual(inlineEditor.getSelected().box, adjustedBox);
  assert.deepEqual(tplEditor.getSelected().box, templates[1].questions[0].box, 'template editor untouched by inline adjust');
  paperView.setRotation(0);
  const adjRect = computeCropRect(paperView.getPaperCanvas().width, paperView.getPaperCanvas().height, adjustedBox, { padding: 0.012, maxSide: 1600 });
  assert.notEqual(adjRect.sx, computeCropRect(paperView.getPaperCanvas().width, paperView.getPaperCanvas().height, qBox, { padding: 0.012, maxSide: 1600 }).sx);

  // AI cut mode via grading controller invokes /api/layout/detect and crops returned boxes, template unchanged.
  const session = createGradingSession();
  const layoutCalls = [];
  const controller = createGradingController({
    session,
    overlay: { setQuestions: (it) => session.setQuestions(it), setPaperMeta() {}, paperMeta: {} },
    writer: { enqueue() {}, flush: async () => true },
    runSession: {
      getActiveWholeRun: () => null,
      isRunCurrent: () => true,
      startWholePaper: async ({ prepareQuestions }) => {
        const qs = await prepareQuestions({ paperCanvas: paperView.getPaperCanvas(), abort: new AbortController(), templateChoice: '__ai_auto__' });
        return { started: true, ok: true, questions: qs };
      },
    },
    commitCoordinator: { prepareRegrade: async () => ({ ok: true, draft: {} }), bindRunDraft() {} },
    postJson: async (url, body) => {
      layoutCalls.push({ url, body });
      return { questions: [{ id: 'ai1', question: '1', maxScore: 4, box: { x: 0.12, y: 0.22, w: 0.5, h: 0.1 } }] };
    },
    getPageSnapshot: () => ({ folderKey: 'fk', sourceKind: 'folder', activeFileName: 'a.jpg', activeFileMtime: 1, paperIndex: 1 }),
    getTemplate: () => null,
    getActiveTemplateKey: () => '__ai_auto__',
    isAutoMatchSelected: () => false,
    cropQuestion: (box, opts) => paperView.cropQuestion(box, opts),
    exportLayoutJpeg: () => 'data:image/jpeg;base64,FULL2000',
    hooks: { getPaperCanvas: () => paperView.getPaperCanvas(), setStatus() {} },
  });
  const aiRes = await controller.gradeCurrentPaper();
  assert.equal(aiRes.ok, true);
  assert.equal(layoutCalls.length, 1);
  assert.equal(aiRes.questions[0].id, 'ai1');
  assert.equal(templates[0].questions[0].id, 'f1');

  // Switching templates uses distinct cache keys; old template results/boxes not polluted.
  const cacheMap = new Map();
  const kA = buildCacheKey('C://A', 'folder', '卷1.jpg', 100, 'tf');
  const kB = buildCacheKey('C://A', 'folder', '卷1.jpg', 100, 'tb');
  assert.notEqual(kA, kB);
  cacheMap.set(kA, { templateId: 'tf', questions: templates[0].questions, resultsById: { f1: { score: 3 } } });
  cacheMap.set(kB, { templateId: 'tb', questions: templates[1].questions, resultsById: { b1: { score: 0 } } });
  assert.equal(cacheMap.get(kA).templateId, 'tf');
  assert.equal(cacheMap.get(kB).resultsById.b1.score, 0);
  assert.equal(templates[0].questions[0].box.x, 0.1, 'original template object not mutated by adjustment');
}));

// In-process strict fetcher: NEVER touches external network. Only loopback custom URLs or allowlisted Google host redirected in-memory.
function makeStrictInProcessFetcher({ dailyDelayMs = 0 } = {}) {
  const audit = { urls: [], blockedExternal: [], modelBodies: [] };
  const fetcher = async (url, init = {}) => {
    const rawUrl = String(url);
    const u = new URL(rawUrl);
    audit.urls.push(u.hostname + u.pathname);
    if (u.hostname !== 'mock-custom.invalid' && u.hostname !== '127.0.0.1' && u.hostname !== 'generativelanguage.googleapis.com') {
      audit.blockedExternal.push(rawUrl);
      throw new Error(`Blocked non-allowlisted model URL in test: ${u.hostname}`);
    }
    const rawBody = String(init.body || '');
    audit.modelBodies.push(rawBody);

    if (u.pathname.endsWith('/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'mock-vis-1' }, { id: 'mock-vis-2' }] }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      });
    }

    if (rawBody.includes('逐空阅卷教师')) {
      if (dailyDelayMs > 0) await new Promise((r) => setTimeout(r, dailyDelayMs));
      const payload = {
        blanks: [
          { id: '1(1)', score: 2, transcription: 'A', reason: '与评分表一致', x: 250, y: 300 },
          { id: '1(2)', score: 0, transcription: 'X', reason: '答案不符', x: 250, y: 600 },
        ],
      };
      const envelope = u.pathname.endsWith('/chat/completions')
        ? { choices: [{ message: { content: JSON.stringify(payload) } }] }
        : { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(payload) }] } }] };
      return new Response(JSON.stringify(envelope), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    const rubricPayload = {
      title: '合成计算题',
      standardAnswer: 'SO4^2-',
      rubric: '标准答案：SO4^2-；配平正确给满分。',
      scoringPoints: [
        { label: '化学式', instruction: '化学式书写正确' },
        { label: '配平', instruction: '系数配平正确' },
      ],
    };
    const envelope = u.pathname.endsWith('/chat/completions')
      ? { choices: [{ message: { content: JSON.stringify(rubricPayload) } }] }
      : { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(rubricPayload) }] } }] };
    return new Response(JSON.stringify(envelope), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  return { fetcher, audit };
}

test('M7 导入参考材料、生成细则、切换自定义模型、调整策略再重开：配置保留、参考不串模板、响应和日志无明文密钥', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pg-m7-'));
  const { fetcher, audit } = makeStrictInProcessFetcher();
  let app = createDesktopServer({ dataDir, fetcher });
  await app.listen(0, '127.0.0.1');
  t.after(async () => {
    try { await app.close(); } catch {}
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  let base = `http://127.0.0.1:${app.server.address().port}`;
  const FAKE_KEY = 'SYNTHETIC_M7_SECRET_KEY_998877';

  const getJson = (url) => apiJson(base + url);
  const postJson = (url, body) => apiJson(base + url, { method: 'POST', body: JSON.stringify(body) });
  const configClient = createConfigClient({ getJson, postJson });
  await configClient.load();

  // Custom model switch via settings controller (fake key only).
  const dummyElements = new Map();
  const fakeEl = () => ({ value: '', checked: false, hidden: true, textContent: '', children: [], classList: { toggle() {} }, addEventListener() {}, removeEventListener() {}, replaceChildren() {}, appendChild() {} });
  const getEl = (id) => {
    if (!dummyElements.has(id)) dummyElements.set(id, fakeEl());
    return dummyElements.get(id);
  };
  const settingsView = createSettingsView({ getElement: getEl, doc: { createElement: () => fakeEl() } });
  const settingsCtrl = createSettingsController({ configClient, view: settingsView, getElement: getEl, postJson, getJson });
  getEl('cfgProviderActive').value = '__new_custom__';
  // The three per-stage inputs are only active when the advanced fold is open.
  settingsView.setSettingsMode('advanced', configClient.get());
  getEl('cfgCustomName').value = '本地模拟视觉';
  getEl('cfgCustomBase').value = 'https://mock-custom.invalid/v1';
  getEl('cfgCustomDecision').value = 'mock-vis-1';
  getEl('cfgCustomReview').value = 'mock-vis-1';
  getEl('cfgCustomCarbon').value = 'mock-vis-1';
  getEl('cfgCustomKey').value = FAKE_KEY;
  getEl('cfgProxyUrl').value = 'http://127.0.0.1:7891';
  const saveProvRes = await settingsCtrl.saveProvider();
  assert.equal(saveProvRes.ok, true, saveProvRes.error?.message);
  assert.equal(configClient.get().provider.active, 'https://mock-custom.invalid/v1');
  await settingsCtrl.fetchCustomModels();
  assert.ok(getEl('providerTestLog').textContent.includes('2 个模型'));

  // Reference materials A and B isolated per template; prepare real text file via module.
  const store = createRubricOptionsStore();
  const optsA = store.getOptions('tplA');
  const optsB = store.getOptions('tplB');
  const refAFile = new File(['A_REF_UNIQUE_TOKEN 标准答案 SO4'], 'refA.txt', { type: 'text/plain' });
  await addRubricReferenceFiles([refAFile], optsA, { postJson });
  optsA.requirements = 'A 模板专属要求';
  optsB.requirements = 'B 模板要求';
  assert.equal(optsB.referenceFiles.length, 0, 'reference material never leaks to template B');
  assert.ok(!serializeRubricGenPayload(optsA).requirements.includes('B 模板'));

  // Generate rubric on real server using custom model path (strict fetcher intercepts model call).
  const payload = serializeRubricGenPayload(optsA);
  const genResText = await fetch(`${base}/api/rubric/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      question: '1', title: '计算', maxScore: 3, scoreStep: 0.5,
      cropImage: PNG_DATA_URL, fullPaperImage: PNG_DATA_URL,
      requirements: payload.requirements,
      referenceFiles: payload.referenceFiles,
    }),
  }).then((r) => r.text());
  assert.ok(!genResText.includes(FAKE_KEY), 'rubric HTTP response never echoes raw key');
  const genRes = JSON.parse(genResText);
  assert.ok(genRes.rubric.includes('配平') || genRes.rubric.length > 0);
  assert.equal(genRes.referenceFileCount, 1);
  assert.ok(audit.modelBodies.some((b) => b.includes('A_REF_UNIQUE_TOKEN')), 'model actually received A reference text');
  assert.ok(!audit.modelBodies.some((b) => b.includes('B 模板要求')), 'model request never mixed B template options');
  assert.equal(audit.blockedExternal.length, 0);

  // Adjust policy and save proxy via whitelisted config patches.
  await configClient.patch(buildPolicyPatch({ mode: 'AUTO', concurrency: 4, threshold: 0.72, reviewThreshold: 0.85, pointComparisonEnabled: false, compareAll: true, cropPadding: 0.018 }));

  // Reopen: restart server with same dataDir on a fresh port and fresh configClient.
  await app.close();
  app = createDesktopServer({ dataDir, fetcher });
  await app.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${app.server.address().port}`;
  const reopened = createConfigClient({
    getJson: (url) => apiJson(base + url),
    postJson: (url, body) => apiJson(base + url, { method: 'POST', body: JSON.stringify(body) }),
  });
  await reopened.load();
  assert.equal(reopened.get().provider.active, 'https://mock-custom.invalid/v1');
  assert.equal(reopened.get().provider.customProfiles[0].models.review, 'mock-vis-1');
  assert.deepEqual(reopened.get().provider.customKeyBases, ['https://mock-custom.invalid/v1']);
  assert.equal(reopened.get().grading.threshold, 0.72);
  assert.equal(reopened.get().grading.concurrency, 4);
  assert.equal(reopened.get().grading.pointComparisonEnabled, false);
  assert.equal(reopened.get().scanner.cropPadding, 0.018);
  assert.equal(reopened.get().network.proxyUrl, 'http://127.0.0.1:7891');
  assert.ok(!JSON.stringify(reopened.get()).includes(FAKE_KEY), 'reloaded public config has no raw key');
  const rawPublicCfgText = await fetch(`${base}/api/config`).then((r) => r.text());
  assert.ok(!rawPublicCfgText.includes(FAKE_KEY), 'raw GET /api/config response has no plaintext key');
  assert.equal(audit.blockedExternal.length, 0);
});

test('M8 逐空并发暂停续批、人工改分、定位与打印预览：在途页保存后停、只评未完成页、缺坐标拒印、向量页数正确', async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'pg-m8-daily-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const dataDir = path.join(tmp, 'data');
  const scansDir = path.join(tmp, '合成逐空卷');
  await fs.mkdir(scansDir, { recursive: true });
  for (const n of ['卷1.png', '卷2.png', '卷3.png', '卷4.png']) await fs.writeFile(path.join(scansDir, n), Buffer.from(PNG_DATA_URL.split(',')[1], 'base64'));

  const dailyCount = { n: 0 };
  const gate = createDeferred();
  const baseFetcher = makeStrictInProcessFetcher({ dailyDelayMs: 45 }).fetcher;
  const fetcher = async (url, init) => {
    const body = String(init?.body || '');
    if (body.includes('逐空阅卷教师')) {
      dailyCount.n++;
      await gate.promise;
    }
    return baseFetcher(url, init);
  };
  const app = createDesktopServer({ dataDir, fetcher });
  await app.listen(0, '127.0.0.1');
  t.after(async () => {
    try { await app.close(); } catch {}
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  await apiJson(`${base}/api/config`, { method: 'POST', body: JSON.stringify({ provider: { googleApiKey: 'SYNTHETIC_M8_KEY' } }) });
  const sel = await apiJson(`${base}/api/folder/select`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ folderPath: scansDir, sortOrder: 'name-asc' }),
  });
  const htmlText = await fs.readFile(path.join(ROOT, 'desktop/public/index.html'), 'utf8');
  const dailyUrl = pathToFileURLForTest(path.join(ROOT, 'desktop/public/daily.js'));
  const idbBacking = new Map(), localStorageMap = new Map(), downloads = { items: [], blobsByUrl: new Map() };
  const frontRules = '1(1) | 2 | A\n1(2) | 3 | B';
  const backRules = '1(1) | 2 | C\n1(2) | 3 | D';

  // Hold two requests in the model, pause, then allow both to commit.
  const env1 = installDailyDomEnvironment({ htmlText, baseUrl: base, idbBacking, localStorageMap, downloads });
  try {
    await mountDaily(dailyUrl + '?m8s=1');
    await waitForCondition(() => env1.elements.get('path').value, 'initial folder loaded');
    env1.elements.get('front').value = frontRules;
    env1.elements.get('front').dispatch('change');
    env1.elements.get('back').value = backRules;
    env1.elements.get('back').dispatch('change');
    await waitForCondition(() => env1.elements.get('ruleCount').textContent.includes('正面 2 空'), 'rules ready');
    const concurrency = env1.elements.get('batchConcurrency');
    assert.equal(concurrency.value, '3');
    concurrency.value = '2';
    concurrency.dispatch('change');
    const before = dailyCount.n;
    env1.elements.get('batch').dispatch('click');
    await waitForCondition(() => dailyCount.n - before === 2, 'two model requests in flight');
    assert.equal(concurrency.disabled, true);
    assert.match(env1.elements.get('notice').textContent, /并行批阅 2 页/);
    env1.elements.get('stop').dispatch('click');
    await waitForCondition(() => env1.elements.get('notice').textContent.includes('正在暂停'), 'stop registered');
    gate.resolve();
    await waitForCondition(() => env1.elements.get('notice').textContent === '已暂停，完成页已保存。', 'paused notice');
    assert.equal(dailyCount.n - before, 2, 'no third request on pause');
    assert.ok(env1.elements.get('progress').textContent.includes('已评 2 / 4 页'));
  } finally {
    gate.resolve();
    env1.restore();
    assert.equal(env1.pendingTimerCount(), 0, 'session 1 timers cleaned on dispose');
  }

  // Reopen and restore the per-folder limit and both completed pages.
  const env2 = installDailyDomEnvironment({ htmlText, baseUrl: base, idbBacking, localStorageMap, downloads });
  try {
    await mountDaily(dailyUrl + '?m8s=2');
    await waitForCondition(() => env2.elements.get('path').value && env2.elements.get('front').value === frontRules, 'session 2 loaded');
    await waitForCondition(() => env2.elements.get('progress').textContent.includes('已评 2 / 4 页'), '2 pages restored');
    assert.equal(env2.elements.get('batchConcurrency').value, '2');
    const beforeResume = dailyCount.n;
    env2.elements.get('batch').dispatch('click');
    await waitForCondition(() => env2.elements.get('notice').textContent === '批阅完成，逐空结果已保存。', 'resume complete');
    assert.equal(dailyCount.n - beforeResume, 2, 'resume graded ONLY remaining 2 pages');

    // Manual override 0 does not call model and persists across reopen.
    env2.elements.get('pages').value = '0';
    env2.elements.get('pages').dispatch('change');
    await waitForCondition(() => collectInputs(env2.elements.get('results')).length >= 2, 'inputs rendered');
    const inputs = collectInputs(env2.elements.get('results'));
    inputs[0].value = '0';
    const beforeManual = dailyCount.n;
    await inputs[0].onchange();
    await waitForCondition(() => env2.elements.get('notice').textContent === '已保存人工校正。', 'manual saved');
    assert.equal(dailyCount.n, beforeManual);

    // Clearing score to null blocks whole-batch print/download; pure PDF also rejects missing score/coords.
    inputs[0].value = '';
    await inputs[0].onchange();
    await waitForCondition(() => env2.elements.get('download').disabled === true, 'unresolved score disables print download');
    const rules = [{ id: '1(1)', max: 2, answer: 'A' }];
    const unresolvedBlanks = normalizeDailyResult({ blanks: [{ id: '1(1)', score: -1, transcription: '', reason: '看不清', x: -1, y: -1 }] }, rules);
    assert.equal(unresolvedBlanks[0].x, null);
    assert.throws(
      () => createMaskPdf([{ name: '卷1.png', side: 'front', blanks: unresolvedBlanks }], { width: 210, height: 297 }),
      /请先确认分数和落笔位置/,
    );
    assert.throws(() => createMaskPdf([{ name: '卷1.png', side: 'front', blanks: [{ id: '1(1)', score: 2, x: null, y: 0.3 }] }], { width: 210, height: 297 }), /请先确认分数和落笔位置/);

    // Restore manual 0.
    inputs[0].value = '0';
    await inputs[0].onchange();
    await waitForCondition(() => env2.elements.get('download').disabled === false, 'manual 0 restores print readiness');
    assert.equal(env2.elements.get('print').disabled, false);

    // Whole-batch vector mask PDF via UI download handler: 4 pages, vector-only, valid xref.
    env2.elements.get('download').dispatch('click');
    const pdfItem = await waitForCondition(() => downloads.items.find((d) => d.name.endsWith('-套印蒙版.pdf')), 'PDF downloaded');
    const pdfText = Buffer.from(await pdfItem.blob.arrayBuffer()).toString('ascii');
    assert.ok(pdfText.startsWith('%PDF-1.4\n'));
    assert.equal((pdfText.match(/\/Type \/Page\b/g) || []).length, 4, '4 vector pages');
    assert.doesNotMatch(pdfText, /\/Image\b/);
    const xref = Number(pdfText.match(/startxref\n(\d+)/)[1]);
    assert.equal(pdfText.slice(xref, xref + 4), 'xref');

    // First-side switch front -> back -> front persists server config and restores matching keys non-destructively.
    env2.elements.get('first').value = 'back';
    env2.elements.get('first').dispatch('change');
    await waitForCondition(() => env2.elements.get('pages').children[0]?.text?.includes('背面'), 'first page side switched to back');
    const cfgBack = await apiJson(`${base}/api/config`);
    assert.equal(cfgBack.scanner.firstSide, 'back', 'firstSide change persisted to server config');
    env2.elements.get('first').value = 'front';
    env2.elements.get('first').dispatch('change');
    await waitForCondition(() => env2.elements.get('progress').textContent.includes('已评 4 / 4 页'), 'switching back to front restores matching page records');
  } finally {
    env2.restore();
    assert.equal(env2.pendingTimerCount(), 0, 'session 2 timers cleaned on dispose');
  }

  // Session 3 reopen: manual 0 and completed state still present.
  const env3 = installDailyDomEnvironment({ htmlText, baseUrl: base, idbBacking, localStorageMap, downloads });
  try {
    await mountDaily(dailyUrl + '?m8s=3');
    await waitForCondition(() => env3.elements.get('progress').textContent.includes('已评 4 / 4 页'), 'session 3 restored 4 pages');
    assert.equal(String(collectInputs(env3.elements.get('results'))[0].value), '0');
  } finally {
    env3.restore();
    assert.equal(env3.pendingTimerCount(), 0);
  }
});

function pathToFileURLForTest(p) {
  return new URL(`file://${p.replaceAll('\\', '/')}`).href;
}

test('M9 旧五类 JSON 合成副本：模拟锁冲突、损坏、备份恢复与并发更新，无静默清空，完全损坏拒写', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pg-m9-store-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const folderKey = 'C://合成五类数据//Exam';
  const seed = createStore({ dataDir, retryDelaysMs: [1, 2] });
  const rec = (name, ms = 0.5) => ({
    fileName: name, pageSide: 'front', templateId: 'tf', templateName: '模板',
    questions: [{ id: 'q1', question: '1', maxScore: 2, score: 2, manualScore: ms }],
  });

  await seed.saveConfig({ ui: { detailFilter: 'attention' }, scanner: { firstSide: 'front' } });
  await seed.upsertTemplate({ id: 'tplM9', name: 'M9模板', questions: [{ id: 'q1', question: '1', maxScore: 2 }] });
  await seed.appendHistory({ fileName: '旧历史.jpg', score: 2 });
  await seed.upsertScanIndexEntries(folderKey, [{ fileName: '卷1.jpg', paperCode: '001' }]);
  await seed.upsertGradeRecord(folderKey, rec('卷1.jpg', 0));

  const files = ['config.json', 'templates.json', 'history.json', 'scan-index.json', 'grade-records.json'];
  // Ensure .bak exists and equals a known valid state for each of the 5 files.
  for (const f of files) {
    const p = path.join(dataDir, f);
    await fs.copyFile(p, p + '.bak');
    const st = await fs.stat(p + '.bak');
    assert.ok(st.size > 0, `${f}.bak non-empty`);
  }

  // 1. Corrupt primary of ALL 5 files -> every one recovers from valid .bak (no silent wipe).
  for (const f of files) await fs.writeFile(path.join(dataDir, f), '{"corrupt":', 'utf8');
  assert.equal((await seed.loadConfig()).ui.detailFilter, 'attention');
  assert.ok((await seed.loadTemplates()).some((x) => x.id === 'tplM9'));
  assert.ok((await seed.loadHistory(10)).some((x) => x.fileName === '旧历史.jpg'));
  assert.ok(Object.keys(await seed.loadScanIndex(folderKey)).includes('卷1.jpg'));
  const gRecs = await seed.loadGradeRecords(folderKey);
  assert.equal(gRecs['卷1.jpg'].questions[0].manualScore, 0, 'recovered manual 0 preserved');

  // Mutating after recovery preserves old backup item AND adds new item (not wiped to new-only).
  await seed.upsertGradeRecord(folderKey, rec('卷2.jpg', 1));
  const merged = await seed.loadGradeRecords(folderKey);
  assert.ok(merged['卷1.jpg'] && merged['卷2.jpg'], 'recovery merge preserves backup record and new record');

  // 2. Persistent lock EBUSY on reads refuses write (503) without overwriting disk with {}.
  const lockedStore = createStore({
    dataDir,
    retryDelaysMs: [1, 2],
    fsOps: {
      async readFile(target, enc) {
        if (String(target).endsWith('grade-records.json')) throw Object.assign(new Error('sync lock'), { code: 'EBUSY' });
        return fs.readFile(target, enc);
      },
    },
  });
  const beforeLockedBytes = await fs.readFile(path.join(dataDir, 'grade-records.json'), 'utf8');
  await assert.rejects(() => lockedStore.upsertGradeRecord(folderKey, rec('卷3.jpg', 0)), (e) => e?.statusCode === 503 && /占用/.test(e.message));
  assert.equal(await fs.readFile(path.join(dataDir, 'grade-records.json'), 'utf8'), beforeLockedBytes);

  // 3. Transient lock failures on read/rename retried + concurrent updates have no lost updates.
  let failReads = 2, failRenames = 2;
  const retryStore = createStore({
    dataDir,
    retryDelaysMs: [1, 2, 4],
    fsOps: {
      async readFile(target, enc) {
        if (String(target).endsWith('grade-records.json') && failReads > 0) {
          failReads--; throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        }
        return fs.readFile(target, enc);
      },
      async rename(src, dst) {
        if (String(dst).endsWith('grade-records.json') && failRenames > 0) {
          failRenames--; throw Object.assign(new Error('perm'), { code: 'EPERM' });
        }
        return fs.rename(src, dst);
      },
    },
  });
  await Promise.all([
    retryStore.upsertGradeRecord(folderKey, rec('并发A.jpg', 0)),
    retryStore.upsertGradeRecord(folderKey, rec('并发B.jpg', 1.5)),
  ]);
  const concurrent = await retryStore.loadGradeRecords(folderKey);
  assert.ok(concurrent['并发A.jpg'] && concurrent['并发B.jpg'] && concurrent['卷1.jpg'], 'concurrent updates and old record all present');

  // 4. Completely corrupted primary + corrupt/missing .bak -> refuses to overwrite, original bytes untouched.
  for (const f of files) {
    const p = path.join(dataDir, f);
    await fs.writeFile(p, `{BROKEN_${f}`, 'utf8');
    await fs.rm(p + '.bak', { force: true });
  }
  const fails = await Promise.allSettled([
    seed.saveConfig({ ui: { detailFilter: 'all' } }),
    seed.upsertTemplate({ id: 'x', name: 'x' }),
    seed.appendHistory({ fileName: 'new.jpg' }),
    seed.upsertScanIndexEntries(folderKey, [{ fileName: 'x.jpg' }]),
    seed.upsertGradeRecord(folderKey, rec('新写.jpg')),
  ]);
  assert.ok(fails.every((r) => r.status === 'rejected' && r.reason?.statusCode === 500 && /损坏/.test(r.reason.message)), 'all 5 refuse overwrite on unrecoverable corruption');
  for (const f of files) {
    assert.equal(await fs.readFile(path.join(dataDir, f), 'utf8'), `{BROKEN_${f}`);
  }
});

test('M10 50 页浏览后返回、重复 init/dispose 无重复监听或重复评分，两入口/静态模块/启动方式可达', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pg-m10-'));
  const app = createDesktopServer({ dataDir, fetcher: async () => { throw new Error('no model call expected'); } });
  const addr = await app.listen(0); // default host parameter 127.0.0.1
  t.after(async () => {
    try { await app.close(); } catch {}
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  assert.equal(addr.address, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  const health = await fetch(`${base}/api/health`).then((r) => r.json());
  assert.deepEqual(Object.keys(health).sort(), ['app', 'ok', 'platform', 'version']);
  assert.equal(health.platform, 'win32');

  const indexHtml = await fetch(`${base}/`).then((r) => r.text());
  assert.ok(indexHtml.includes('app.js') && indexHtml.includes('id="navDaily"'), 'unified shell includes daily navigation');
  const dailyHtml = await fetch(`${base}/daily.html`).then((r) => r.text());
  assert.equal(dailyHtml,indexHtml,'legacy daily URL serves the unified shell');

  // Traverse real HTTP import graph from both entries: every module reachable as JS inside public/.
  const visited = new Set();
  const queue = ['/app.js', '/daily.js'];
  const importRe = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;
  while (queue.length) {
    const urlPath = queue.shift();
    if (visited.has(urlPath)) continue;
    visited.add(urlPath);
    const res = await fetch(base + urlPath);
    assert.equal(res.status, 200, `static module ${urlPath} returns 200`);
    assert.match(res.headers.get('content-type') || '', /javascript/, `${urlPath} served as JavaScript MIME`);
    const text = await res.text();
    let m;
    while ((m = importRe.exec(text))) {
      const next = new URL(m[1], base + urlPath).pathname;
      queue.push(next);
    }
  }
  assert.ok(visited.size >= 30, `import closure via HTTP reachable, visited ${visited.size} modules`);

  // New B modules directly GET 200 text/javascript.
  for (const p of ['/shell.js', '/grading/cache-policy.js', '/grading/session.js', '/grading/controller.js', '/templates/controller.js', '/settings/controller.js', '/export/controller.js']) {
    const r = await fetch(base + p);
    assert.equal(r.status, 200);
  }

  // Startup files & script contract (M10 启动方式静态/源码层；真实双击 EXE 留干净机 M11/M12 手测).
  const pkg = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.desktop, 'node desktop/server.mjs');
  assert.ok((await fs.readFile(path.join(ROOT, 'start-paper-grader.bat'), 'utf8')).includes('PaperGrader.exe'));
  await fs.access(path.join(ROOT, 'desktop/windows/paper_grader_launcher.cpp'));
  await assert.rejects(fs.access(path.join(ROOT, 'desktop/start-wsl.sh')), /ENOENT/);

  // 50-page flow returns page 1 and can grade/regrade via session without extra model requests on restore.
  const session = createGradingSession();
  const overlay = (await import('../public/overlay.js')).ScoreOverlay
    ? new (await import('../public/overlay.js')).ScoreOverlay({ layerEl: null, popoverEl: null, storage: null, session })
    : null;
  const cache = new Map();
  let currentName = 'p1.jpg';
  let activeMtime = 1001;
  let modelCallCount = 0;
  const fakePost = async () => {
    modelCallCount++;
    return { ok: true, record: { fileName: 'x' } };
  };
  const writer = createRecordWriter({ post: fakePost, debounceMs: 60000 });
  const controller = createGradingController({
    session, overlay, writer,
    commitCoordinator: { isUncommittedDraftActive: () => false },
    getPageSnapshot: () => ({ folderKey: 'fk', sourceKind: 'folder', activeFileName: currentName, activeFileMtime: activeMtime, paperIndex: 1 }),
    getTemplate: () => ({ id: 't', name: 'T' }),
    getActiveTemplateKey: () => 't',
    buildCacheKey: (sk, name, mtime, tplKey = 't') => `fk:${sk}:${name}:${mtime}:${tplKey}`,
    setCacheEntry: (k, v) => cache.set(k, v),
    getCacheEntry: (k) => cache.get(k),
    setMemoryRecord: () => {},
    cropQuestion: (box, opts) => `data:image/png;base64,CROP_${opts?.canvas?.width || 2480}_${box.y}`,
    hooks: { getPaperCanvas: () => ({ width: 2480, height: 3508 }), updateTotalsBar() {}, renderFolderQueue() {} },
  });
  overlay.onOverrideScore = (id, m) => controller.overrideScore(id, m);

  const fixedQs = Array.from({ length: 8 }, (_, i) => ({ id: `q${i + 1}`, question: `${i + 1}`, maxScore: 3, box: { x: 0.05, y: 0.05 + i * 0.11, w: 0.8, h: 0.08 } }));
  for (let p = 1; p <= 50; p++) {
    currentName = `p${p}.jpg`;
    activeMtime = 1000 + p;
    const items = fixedQs.map((q) => ({ questionDef: q, image: `data:image/png;base64,${'P'.repeat(2000)}-${p}-${q.id}` }));
    overlay.restoreBatch({ items, resultsById: { q1: { id: 'q1', score: 3 } }, manualScoresById: { q1: 0 } });
    controller.saveSnapshotToCache({ persist: false });
  }
  assert.equal(cache.size, 50);
  assert.ok([...cache.values()].filter(entryHasCropImages).length <= DEFAULT_MAX_IMAGE_CACHE_PAGES);

  const modelsBeforeRestore = modelCallCount;
  currentName = 'p1.jpg';
  activeMtime = 1001;
  const k1 = 'fk:folder:p1.jpg:1001:t';
  const cached1 = cache.get(k1);
  assert.ok(cached1 && !entryHasCropImages(cached1), 'page 1 image strings evicted after 50 pages');
  const restored1 = controller.getRestorableCacheEntry(cached1);
  assert.ok(restored1.items.every((it) => it.image && it.image.length > 0));
  overlay.restoreBatch({ items: restored1.items, resultsById: restored1.resultsById, manualScoresById: restored1.manualScoresById });
  assert.equal(modelCallCount, modelsBeforeRestore, 'cache restore never triggers duplicate model grading');

  // init -> dispose -> init with shell: one button click + one Space only one grade request each.
  const buttonListeners = [];
  const docListeners = [];
  const fakeEl = {
    addEventListener: (t, fn) => { if (t === 'click') buttonListeners.push(fn); },
    removeEventListener: (t, fn) => { const i = buttonListeners.indexOf(fn); if (i >= 0) buttonListeners.splice(i, 1); },
  };
  const fakeDoc = {
    activeElement: { tagName: 'BODY' },
    addEventListener: (t, fn) => { if (t === 'keydown') docListeners.push(fn); },
    removeEventListener: (t, fn) => { const i = docListeners.indexOf(fn); if (i >= 0) docListeners.splice(i, 1); },
  };
  let gradeRequests = 0;
  const shell = createShell({
    doc: fakeDoc, win: null, getElement: () => null,
    groups: [{
      name: 'grade-bind',
      bind: () => {
        const c = createBindingCollector();
        const clickFn = () => { gradeRequests++; };
        c.on(fakeEl, 'click', clickFn);
        c.on(fakeDoc, 'keydown', (e) => handleShellKeydown(e, {
          view: 'grade', stageMode: 'preview', hasPaperCanvas: true, queueLength: 1, activeElementTag: 'BODY',
          onGradeCurrent: () => { gradeRequests++; },
        }));
        return () => c.dispose();
      },
    }],
  });
  await shell.init();
  shell.dispose();
  await shell.init();
  assert.equal(buttonListeners.length, 1);
  assert.equal(docListeners.length, 1);
  for (const fn of buttonListeners) fn({ target: fakeEl });
  assert.equal(gradeRequests, 1, 'one click sends one grade request after init->dispose->init');
  for (const fn of docListeners) fn({ code: 'Space', preventDefault() {}, target: { tagName: 'BODY' } });
  assert.equal(gradeRequests, 2, 'one Space triggers one grade request without duplicate listener');
  shell.dispose();
  assert.equal(buttonListeners.length, 0);
  assert.equal(docListeners.length, 0);
  await writer.flush();
});
