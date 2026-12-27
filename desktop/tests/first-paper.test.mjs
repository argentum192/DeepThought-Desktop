import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { createQueueWorkbench } from '../public/app/queue-workbench.js';
import { bindPaperBatch } from '../public/app/paper-batch-panel.js';
import { buildQueueFiles } from '../public/queue/selectors.js';
import { createFirstPaperMemory, firstPaperSignature, checkedQuestions } from '../public/templates/first-paper.js';
import { SAMPLE_PAGE_TEMPLATE, realTemplatePreference } from '../public/templates/choice.js';
import { createDeferred } from './helpers/deferred.mjs';

const template = (id) => ({
  id, name: '合成模板',
  questions: [{ id: 'q', question: '1', rubric: '合成细则', maxScore: 2, box: { x: .1, y: .1, w: .5, h: .5 } }],
});

function node() {
  return Object.assign(new EventTarget(), {
    hidden: false, value: '', options: [], children: [], parentElement: {}, style: {}, dataset: {},
    classList: { toggle() {}, remove() {} },
    showModal() { this.open = true; },
    close() { this.open = false; },
    appendChild(el) { this.children.push(el); },
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
    dispatch(event, options = {}) {
      this.dispatchEvent(Object.assign(new Event(event), options));
    },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
    setPointerCapture() {},
    getContext: () => ({ save() {}, restore() {}, setTransform() {}, fillRect() {}, drawImage() {}, translate() {}, rotate() {} }),
    toDataURL: () => 'data:image/jpeg;base64,AA==',
  });
}

function rig(t) {
  const saved = { document: globalThis.document, createImageBitmap: globalThis.createImageBitmap };
  t.after(() => Object.assign(globalThis, saved));
  globalThis.document = { createElement: node };
  globalThis.createImageBitmap = async () => ({ width: 100, height: 200, close() {} });
  const elements = {};
  const $ = id => elements[id] ||= node();
  const config = {
    scanner: { firstSide: 'front', rotation: 0, frontTemplateId: 'front', backTemplateId: 'back' },
    provider: { active: 'google', hasGoogleApiKey: true }, activeTemplateId: '',
  };
  const state = {
    config, folder: {}, activeSourceKind: 'local', activeFileKey: 'local:1', activeFileMtime: 1,
    view: 'grade', stageMode: 'preview', paperRotation: 0, gradeRecords: {},
    templates: ['front', 'back', SAMPLE_PAGE_TEMPLATE].map(template),
    localQueue: [1, 2, 3, 4].map(i => ({ id: String(i), name: i + '.jpg', mtimeMs: i, file: { size: 10 } })),
  };
  const queue = () => buildQueueFiles({ localQueue: state.localQueue, firstSide: config.scanner.firstSide });
  const sent = [], grades = [];
  const deps = {
    state, getElement: $, getActiveFolderKey: () => '__local__', getActiveQueueFiles: queue,
    getCachedEntryForQueueItem: () => null, recordWriter: {},
    analyzeActivePaper() {}, renderFolderQueue() {}, renderSettingsForm() {}, cancelAutoNext() {}, setStatus() {},
    configClient: {
      async patch({ scanner, activeTemplateId }) {
        config.scanner = { ...config.scanner, ...scanner };
        config.activeTemplateId = activeTemplateId;
      },
    },
    getGradingController: () => ({ gradeCurrentPaper: opts => { grades.push(opts); return { started: true }; } }),
    apiJson: async (url, opts) => {
      if (url === '/api/grade/capabilities') return { onlyUngraded: true, gradingPolicyGuard: true };
      sent.push(opts);
      return { questions: template('detected').questions };
    },
  };
  const desk = createQueueWorkbench(deps);
  t.after(() => desk.firstPaper.cancel());
  async function choose(id, value) {
    $(id).value = value;
    $(id).dispatch('change');
    await tick();
  }
  return { $, state, deps, desk, sent, grades, queue, choose };
}

test('未选择不会发图，旧版内置偏好和正反搭配均须显式核准，示例可直接评分', async (t) => {
  const { $, desk, state, choose, grades, sent } = rig(t);
  assert.equal(realTemplatePreference('tpl-chemistry-18-sample'), '');
  assert.equal(realTemplatePreference('__auto_match__', { backTemplateId: SAMPLE_PAGE_TEMPLATE }), '');
  const start = desk.gradeCurrentPaper();
  await tick();
  assert.equal($('firstPaperDialog').open, true);
  assert.ok($('btnFirstPaperConfirm').disabled);
  await choose('firstPaperTemplate', SAMPLE_PAGE_TEMPLATE);
  assert.equal($('firstPaperDemoNote').hidden, false);
  $('btnFirstPaperConfirm').dispatch('click');
  assert.equal(sent.length + grades.length, 0);
  $('btnFirstPaperCancel').dispatch('click');
  assert.equal((await start).started, false);
  assert.equal($('activeTemplateSelect').value, '');
  state.activeSourceKind = 'sample';
  $('activeTemplateSelect').value = SAMPLE_PAGE_TEMPLATE;
  assert.equal((await desk.gradeCurrentPaper()).started, true);
  assert.equal(grades.length, 1);
  state.activeSourceKind = 'local';
  const next = desk.gradeCurrentPaper();
  await tick();
  assert.equal($('btnFirstPaperConfirm').disabled, true);
  $('firstPaperDemoAck').checked = true;
  $('firstPaperDemoAck').dispatch('change');
  assert.equal($('btnFirstPaperConfirm').disabled, false);
  $('btnFirstPaperConfirm').dispatch('click');
  assert.equal((await next).started, true);
  assert.equal(grades.length, 2);
  assert.equal(await desk.firstPaper.ensure(), true, '已核准演示可供本次队列后续页复用');
  desk.firstPaper.forgetDemo();
  const reselected = desk.firstPaper.ensure();
  await tick();
  assert.equal($('firstPaperDemoAck').checked, false);
  assert.equal($('btnFirstPaperConfirm').disabled, true);
  desk.firstPaper.cancel();
  assert.equal(await reselected, false);
});

test('未配置可用模型时示例直接进入模型连接，不走切题或评分', async (t) => {
  const { desk, state, deps, grades, sent } = rig(t);
  state.activeSourceKind = 'sample';
  state.config.provider.hasGoogleApiKey = false;
  const calls = [];
  deps.navigation = { navigate: (...args) => calls.push(args) };
  assert.equal((await desk.gradeCurrentPaper()).started, false);
  assert.deepEqual(calls, [['settings', 'provider']]);
  assert.equal(grades.length + sent.length, 0);
});

test('扫描方式实时更新预计份数、前两份正背文件和末份缺面提示', async (t) => {
  const { $, desk, state, choose } = rig(t);
  state.localQueue.pop();
  const started = desk.firstPaper.ensure({ force: true });
  await tick();
  const rows = () => $('firstPaperOrderRows').children.map(row => row.children.map(cell => cell.textContent));
  assert.match($('firstPaperSource').textContent, /预计 2 份 · 3 页/);
  assert.deepEqual(rows(), [['份次', '正面', '背面'], ['第1份', '1.jpg', '2.jpg'], ['第2份', '3.jpg', '缺页']]);
  assert.match($('firstPaperMissing').textContent, /第 2 份缺背面/);
  await choose('firstPaperMode', 'back');
  assert.deepEqual(rows()[1], ['第1份', '2.jpg', '1.jpg']);
  assert.match($('firstPaperMissing').textContent, /第 2 份缺正面/);
  await choose('firstPaperMode', 'single-back');
  assert.deepEqual(rows(), [['份次', '背面'], ['第1份', '1.jpg'], ['第2份', '2.jpg']]);
  assert.match($('firstPaperSource').textContent, /预计 3 份 · 3 页/);
  assert.equal($('firstPaperMissing').hidden, true);
  desk.firstPaper.cancel();
  assert.equal(await started, false);
});

test('首卷核对中改为正反自动套用，确认后后台切页参数一致，重新指定模板必须复核', async (t) => {
  const { $, desk, state, choose, grades } = rig(t);
  const check = desk.firstPaper.ensure({ batch: true });
  await tick();
  await choose('firstPaperTemplate', '__auto_match__');
  await choose('firstPaperFront', 'back');
  await choose('firstPaperBack', 'front');
  $('btnFirstPaperConfirm').dispatch('click');
  assert.equal(await check, true);
  assert.equal(state.config.activeTemplateId, '__auto_match__');
  assert.equal(state.config.scanner.frontTemplateId, 'back');
  assert.equal(state.config.scanner.backTemplateId, 'front');
  state.activeFileKey = 'local:2';
  state.activeFileMtime = 2;
  assert.equal((await desk.gradeCurrentPaper()).started, true);
  assert.equal(grades.length, 1);
  const write = desk.firstPaper.saveSelection({ scanner: { backTemplateId: 'back' } });
  assert.equal((await desk.gradeCurrentPaper()).started, false, '设置在途不能沿用先前核对结果');
  await write;
  assert.equal(desk.firstPaper.isApproved(), false);
  const next = desk.gradeCurrentPaper();
  await tick();
  assert.equal($('firstPaperDialog').open, true);
  assert.equal($('firstPaperBack').value, 'back');
  desk.firstPaper.cancel();
  assert.equal((await next).started, false);
  assert.equal(grades.length, 1);
});

test('弹窗期间配置或样页变化拒绝确认，复用核对结果前也检查服务配置', async (t) => {
  const { $, desk, state, grades } = rig(t);
  $('activeTemplateSelect').value = 'front';
  for (const change of [
    () => { state.config.scanner = { ...state.config.scanner, rotation: 90 }; },
    () => { state.localQueue[0].mtimeMs++; },
    () => { state.config.configVersion = 'other'; },
  ]) {
    const start = desk.gradeCurrentPaper();
    await tick();
    change();
    $('btnFirstPaperConfirm').dispatch('click');
    await tick();
    assert.match($('firstPaperStatus').textContent, /已变化/);
    desk.firstPaper.cancel();
    assert.equal((await start).started, false);
    assert.equal(grades.length, 0);
  }
});

test('切换背面先扫，移动题框后同面续用，前后面独立且不修改原模板；切换本地队列失效', async (t) => {
  const { $, desk, state, choose, grades, sent, queue } = rig(t);
  $('activeTemplateSelect').value = '__auto_match__';
  const start = desk.gradeCurrentPaper();
  await tick();
  await choose('firstPaperMode', 'back');
  const [first, second] = $('firstPaperPreview').children;
  assert.match(first.children[0].textContent, /背面.*1.jpg/);
  assert.match(second.children[0].textContent, /正面.*2.jpg/);
  const layer = first.children[1].children[1];
  const box = layer.children[0];
  layer.closest = selector => selector === '.edit-box' ? box : null;
  layer.dispatch('pointerdown', { clientX: 20, clientY: 25, pointerId: 1 });
  layer.dispatch('pointermove', { clientX: 30, clientY: 25, pointerId: 1 });
  layer.dispatch('pointerup');
  $('btnFirstPaperConfirm').dispatch('click');
  assert.equal((await start).started, true);
  assert.equal(state.config.scanner.firstSide, 'back');
  assert.ok(Math.abs(grades[0].previewQuestions[0].box.x - .2) < 1e-8);
  assert.equal(state.templates[1].questions[0].box.x, .1);
  assert.equal(await desk.firstPaper.ensure({ batch: true }), true);
  assert.ok(Math.abs(desk.firstPaper.questionsFor(queue()[2])[0].box.x - .2) < 1e-8);
  assert.equal(desk.firstPaper.questionsFor(queue()[3])[0].box.x, .1);
  assert.equal(sent.length, 0);
  state.localQueue[0].id = 'other';
  assert.equal(desk.firstPaper.isApproved(), false);
});

test('AI 核对只在显式请求后发送未评样页，复用范围仅限相同原图，检测中取消不评分', async (t) => {
  const { $, state, desk, deps, sent, grades, queue } = rig(t);
  $('activeTemplateSelect').value = '__ai_auto__';
  state.gradeRecords['1.jpg'] = { questions: [{ manualScore: 0 }] };
  const check = desk.firstPaper.ensure({ batch: true });
  await tick();
  assert.equal(sent.length, 0);
  assert.equal($('btnFirstPaperConfirm').disabled, true);
  $('btnFirstPaperDetect').dispatch('click');
  await tick();
  assert.deepEqual(sent.map(({ body }) => body.sourceFile), ['2.jpg', '3.jpg']);
  assert.ok(sent.every(({ body }) => body.onlyUngraded && body.expectedConfigVersion && body.expectedGradingPolicy));
  $('btnFirstPaperConfirm').dispatch('click');
  assert.equal(await check, true);
  assert.equal(desk.firstPaper.questionsFor(queue()[1])[0].question, '1');
  assert.equal(desk.firstPaper.questionsFor(queue()[3]), undefined);
  assert.equal(desk.firstPaper.questionsFor({ ...queue()[1], mtimeMs: 9 }), undefined);
  state.localQueue[0].mtimeMs = 9;
  state.activeFileMtime = 9;
  const gate = createDeferred();
  const api = deps.apiJson;
  deps.apiJson = async (url, opts) => url === '/api/grade/capabilities' ? api(url, opts) : gate.promise;
  const other = createQueueWorkbench(deps);
  const start = other.gradeCurrentPaper();
  await tick();
  $('btnFirstPaperDetect').dispatch('click');
  await tick();
  $('btnFirstPaperCancel').dispatch('click');
  gate.resolve({ questions: template('late').questions });
  assert.equal((await start).started, false);
  await tick();
  assert.equal(grades.length, 0);
  assert.equal($('firstPaperPreview').children.length, 0);
});

test('并行批阅必须先核对，待核暂停只对当前批次生效，取消和过期核对都不发起评分', async (t) => {
  const { $, deps, state, desk } = rig(t);
  state.config.scanner.autoNextPauseOnUnresolved = true;
  state.config.grading = { concurrency: 1 };
  $('activeTemplateSelect').value = 'front';
  const posted = [];
  const dispose = bindPaperBatch({
    ...deps,
    firstPaper: desk.firstPaper,
    recordWriter: { flush: async () => true },
    hydrateFolderPersistentState: async () => true,
    postBatchPaper: async ({ body }) => {
      posted.push(body);
      return { completeEvent: { persisted: true, summary: { unresolvedCount: 1 } } };
    },
  });
  t.after(dispose);
  const click = async id => { $(id).dispatch('click'); await tick(); };
  await click('btnBatchGrade');
  assert.equal($('firstPaperDialog').open, true);
  await click('btnFirstPaperCancel');
  assert.ok(!$('paperBatchDialog').open);
  await click('btnBatchGrade');
  await click('btnFirstPaperConfirm');
  assert.equal($('paperBatchDialog').open, true);
  assert.equal($('paperBatchPauseOnUnresolved').checked, true);
  state.templates[0].questions[0].rubric = '已修改';
  await click('btnBatchStart');
  assert.match($('paperBatchStatus').textContent, /重新核对/);
  assert.equal(posted.length, 0);
  await click('btnBatchClose');
  await click('btnBatchGrade');
  await click('btnFirstPaperConfirm');
  $('paperBatchPauseOnUnresolved').checked = false;
  await click('btnBatchStart');
  assert.equal(posted.length, 4);
  assert.equal(state.config.scanner.autoNextPauseOnUnresolved, true);
  await click('btnBatchClose');
  await click('btnBatchGrade');
  assert.equal($('paperBatchPauseOnUnresolved').checked, true);
  await click('btnBatchStart');
  assert.equal(posted.length, 5);
  assert.match($('paperBatchStatus').textContent, /已暂停/);
});

test('按实际目录、首卷、旋转、裁边与模板内容记忆；不写入文件名、题干或模型输出', async (t) => {
  const storage = new Map();
  const old = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value),
  } });
  t.after(() => {
    if (old) Object.defineProperty(globalThis, 'localStorage', old);
    else delete globalThis.localStorage;
  });
  const input = {
    folderKey: '合成目录', queue: [{ name: '姓名.jpg', mtimeMs: 1, side: 'front' }],
    scanner: { firstSide: 'single' }, templates: [template('abc')], id: 'abc',
  };
  const original = firstPaperSignature(input);
  const approval = { boxes: { front: [input.templates[0].questions[0].box] } };
  await createFirstPaperMemory().write(input, approval);
  const read = await createFirstPaperMemory().read(input);
  assert.deepEqual(read, approval);
  assert.doesNotMatch(JSON.stringify([...storage]), /合成|姓名/);
  assert.equal(checkedQuestions(input, input.queue[0], read)[0].rubric, '合成细则');
  input.queue.push({ name: 'later.jpg', mtimeMs: 2 });
  assert.equal(firstPaperSignature(input), original);
  for (const change of [
    { folderKey: 'other' }, { scanner: { ...input.scanner, rotation: 90 } },
    { scanner: { ...input.scanner, cropPadding: .05 } }, { queue: input.queue.slice(1) },
    { templates: [{ ...input.templates[0], questions: [{ id: 'q', rubric: 'changed' }] }] },
  ]) assert.equal(await createFirstPaperMemory().read({ ...input, ...change }), undefined);
});
