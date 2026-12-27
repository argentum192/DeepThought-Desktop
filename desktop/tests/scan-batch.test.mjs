import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { createDeferred } from './helpers/deferred.mjs';
import { buildQueueFiles } from '../public/queue/selectors.js';
import { bindPaperBatch } from '../public/app/paper-batch-panel.js';
import { createScanTracker } from '../public/grading/scan-batch.js';
import { registerGradingRoutes } from '../lib/http/routes/grading.mjs';

const file = (n) => ({ name: n + '.jpg', url: '/fake/' + n, mtimeMs: n, size: 1 });
const question = { id: 'one', question: '1', box: { x: .1, y: .1, w: .8, h: .8 } };
const saved = () => ({ completeEvent: { persisted: true, summary: { unresolvedCount: 0 } } });

function rig(t, { mode = 'single', pages = 1, concurrency = 2, ai = false, post = saved } = {}) {
  const original = { fetch: globalThis.fetch, document: globalThis.document, createImageBitmap: globalThis.createImageBitmap };
  t.after(() => Object.assign(globalThis, original));
  globalThis.fetch = async url => {
    assert.match(url, /^\/fake\//);
    return { ok: true, blob: () => ({ size: 1 }) };
  };
  globalThis.createImageBitmap = async () => ({ width: 200, height: 300, close() {} });
  globalThis.document = { createElement: () => ({
    getContext: () => ({ save() {}, restore() {}, setTransform() {}, fillRect() {}, drawImage() {} }),
    toDataURL: () => 'data:image/png;base64,AA==',
  }) };
  const elements = {};
  const $ = id => elements[id] ||= Object.assign(new EventTarget(), {
    value: '', classList: { toggle() {}, add() {} },
    showModal() { this.open = true; },
    close() { this.open = false; this.dispatchEvent(new Event('close')); },
  });
  const id = ai ? '__ai_auto__' : 'T';
  $('activeTemplateSelect').value = id;
  const state = {
    config: {
      provider: { active: 'google', hasGoogleApiKey: true },
      scanner: { firstSide: mode }, activeTemplateId: id, configVersion: 'v1', grading: { concurrency },
    },
    templates: [{ id: 'T', name: '合成题', questions: [question] }],
    view: 'grade', stageMode: 'preview', activeSourceKind: 'folder', gradeRecords: {},
    folder: { configured: true, displayPath: 'test', files: Array.from({ length: pages }, (_, i) => file(i + 1)) },
  };
  const remote = structuredClone(state);
  let now = 10000, sleep, checks = 0;
  const posted = [], detected = [], ink = [];
  const deps = {
    state, getElement: $, getActiveFolderKey: () => state.folder.displayPath,
    getActiveQueueFiles: () => buildQueueFiles({ folder: state.folder, firstSide: mode }),
    getCachedEntryForQueueItem: () => null, cancelAutoNext() {},
    paperInk: { gradeSaved(folder, pages) {
      ink.push([folder, pages.map(page => page.name)]);
    } },
    recordWriter: { flush: async () => true },
    firstPaper: {
      ensure: async () => { checks++; return true; },
      isApproved: () => true, questionsFor: () => undefined,
    },
    scanNow: () => now,
    scanWait: signal => {
      sleep = createDeferred();
      signal.addEventListener('abort', sleep.resolve, { once: true });
      return sleep.promise;
    },
    apiJson: async (url, opts) => {
      if (url === '/api/grade/capabilities') return { onlyUngraded: true, gradingPolicyGuard: true };
      if (url === '/api/config') return structuredClone(remote.config);
      if (url === '/api/templates') return { templates: structuredClone(remote.templates) };
      if (url.startsWith('/api/folder/files?')) return structuredClone(remote.folder);
      if (url === '/api/layout/detect') {
        detected.push(opts.body);
        return { questions: [question, { ...question, id: 'two' }] };
      }
      throw new Error('unexpected ' + url);
    },
    postBatchPaper: async request => {
      posted.push(request.body);
      return post(request);
    },
    hydrateFolderPersistentState: async () => {
      state.gradeRecords = structuredClone(remote.gradeRecords);
      return true;
    },
    applyFolderListing: async listing => { state.folder = listing; return listing; },
  };
  t.after(bindPaperBatch(deps));
  const click = async id => {
    assert.ok(!$(id).disabled && !$(id).hidden, id + ' unavailable: ' + $('paperBatchStatus').textContent);
    $(id).dispatchEvent(new Event('click'));
    await tick();
  };
  const open = async (continuous = true) => {
    await click('btnBatchGrade');
    assert.equal($('paperBatchContinuous').checked, false);
    if (continuous) {
      $('paperBatchContinuous').checked = true;
      $('paperBatchContinuous').dispatchEvent(new Event('change'));
    }
  };
  const poll = async () => {
    assert.ok(sleep && !sleep.settled, 'session was not waiting: ' + $('paperBatchStatus').textContent);
    now += 2000;
    sleep.resolve();
    await tick();
  };
  return { $, state, remote, click, open, poll, posted, detected, ink, firstPaper: deps.firstPaper,
    checks: () => checks, waiting: () => sleep && !sleep.settled,
    status: () => $('paperBatchStatus').textContent };
}

test('持续批阅只在保存成功后触发笔迹检查，跳过失败页和已评分，追加卷仅检查新页', async t => {
  const { remote, open, click, poll, ink, state } = rig(t);
  await open();
  await click('btnBatchStart');
  assert.deepEqual(ink, [['test', ['1.jpg']]]);
  remote.folder.files.push(file(2), file(3));
  remote.gradeRecords['2.jpg'] = state.gradeRecords['2.jpg'] = { questions: [{ manualScore: 0 }] };
  await poll();
  await poll();
  assert.deepEqual(ink, [['test', ['1.jpg']], ['test', ['3.jpg']]]);
  await click('btnBatchStop');
});

test('成绩未确认保存时不触发 EduOCR', async t => {
  const { ink, open, click } = rig(t, { post: () => ({ completeEvent: { persisted: false } }) });
  await open(false);
  await click('btnBatchStart');
  assert.deepEqual(ink, []);
});

test('持续授权仅本窗有效，稳定后新增页自动派发，等待时可暂停续批与停止', async (t) => {
  const { $, open, click, posted, remote, poll, status, waiting } = rig(t);
  await open();
  await click('btnBatchStart');
  assert.match(status(), /等待新扫描件/);
  assert.equal(posted.length, 1);
  assert.equal($('paperBudgetCalls').disabled, true);
  assert.match($('paperBudgetEstimate').textContent, /^0 页/);
  assert.match($('paperBudgetRemaining').textContent, /已预留 [1-9]/);
  remote.folder.files.push(file(2));
  await poll();
  remote.folder.files[1].mtimeMs++;
  await poll();
  assert.equal(posted.length, 1);
  await poll();
  assert.equal(posted.length, 2);
  assert.ok(posted.every(body => body.onlyUngraded && body.expectedGradingPolicy));
  await click('btnBatchPause');
  assert.equal(waiting(), false);
  assert.equal($('paperBudgetCalls').disabled, false);
  remote.folder.files.push(file(3));
  await click('btnBatchResume');
  await poll();
  assert.deepEqual(posted.map(body => body.sourceFile), ['1.jpg', '2.jpg', '3.jpg']);
  await click('btnBatchStop');
  assert.equal(waiting(), false);
  assert.equal($('paperBatchContinuous').checked, false);
  assert.match(status(), /已停止/);
  await click('btnBatchClose');
  await open(false);
  assert.equal($('paperBatchContinuous').checked, false);
});

test('空目录可开始等待，首批到达后先确认模板，取消不会自动评分', async (t) => {
  const { $, firstPaper, state, open, click, posted, remote, poll, status, waiting } = rig(t, { pages: 0 });
  $('activeTemplateSelect').value = state.config.activeTemplateId = remote.config.activeTemplateId = '';
  let approved = false;
  firstPaper.isApproved = () => approved;
  firstPaper.ensure = async () => false;
  await open();
  await click('btnBatchStart');
  assert.equal(waiting(), true);
  remote.folder.files.push(file(1));
  await poll();
  await poll();
  assert.match(status(), /已暂停/);
  assert.equal(posted.length, 0);
  firstPaper.ensure = async () => {
    $('activeTemplateSelect').value = state.config.activeTemplateId = remote.config.activeTemplateId = 'T';
    approved = true;
    return true;
  };
  await click('btnBatchResume');
  assert.equal(posted.length, 1);
  assert.equal(waiting(), true);
});

test('首份另一面补齐后签名失效时须再次核对，用户确认前不发图', async (t) => {
  const { firstPaper, open, click, posted, remote, poll, state } = rig(t, { mode: 'front' });
  await open();
  await click('btnBatchStart');
  const gate = createDeferred();
  let accepted = false;
  firstPaper.isApproved = () => state.folder.files.length === 1 || accepted;
  firstPaper.ensure = async () => { accepted = await gate.promise; return accepted; };
  remote.folder.files.push(file(2));
  await poll();
  await poll();
  assert.equal(posted.length, 0);
  gate.resolve(true);
  await tick();
  assert.equal(posted.length, 2);
});

test('全部已有成绩仍可持续等待，新到同名但时间不符的原图暂停，不覆盖旧分', async (t) => {
  const { state, open, click, posted, remote, poll, status } = rig(t);
  state.gradeRecords = remote.gradeRecords = {
    '1.jpg': { mtimeMs: 1, questions: [{ manualScore: 0 }] },
    '2.jpg': { mtimeMs: 99, questions: [{ manualScore: 0 }] },
  };
  await open();
  await click('btnBatchStart');
  assert.match(status(), /等待新扫描件/);
  remote.folder.files.push(file(2));
  await poll();
  await poll();
  assert.match(status(), /原图不一致/);
  assert.equal(posted.length, 0);
});

test('双面先背扫描等齐一对后才评分，新增的单页继续等待，已有人工 0 跳过', async (t) => {
  const { open, click, posted, remote, poll, status } = rig(t, { mode: 'back' });
  await open();
  await click('btnBatchStart');
  assert.equal(posted.length, 0);
  assert.match(status(), /等待另一面/);
  remote.folder.files.push(file(2), file(3));
  await poll();
  assert.equal(posted.length, 0);
  await poll();
  assert.deepEqual(posted.map(body => [body.pageSide, body.pairing.partner]),
    [['back', '2.jpg'], ['front', '1.jpg']]);
  assert.match(status(), /等待另一面/);
  remote.gradeRecords['4.jpg'] = { questions: [{ manualScore: 0 }] };
  remote.folder.files.push(file(4));
  await poll();
  await poll();
  assert.deepEqual(posted.map(body => body.sourceFile), ['1.jpg', '2.jpg', '3.jpg']);
  await click('btnBatchClose');
});

for (const [name, change] of [
  ['插页', source => source.folder.files.push(file(0))],
  ['替换', source => source.folder.files[0].mtimeMs++],
  ['删页', source => source.folder.files.pop()],
  ['其他窗口调整策略', source => { source.config.grading.threshold = .3; }],
  ['其他窗口调整模板', source => { source.templates[0].questions[0].box.y = .15; }],
  ['其他窗口更换模型', source => { source.config.configVersion = 'v2'; }],
  ['切换目录', source => { source.folder.displayPath = 'different'; }],
]) {
  test('持续扫描遇到' + name + '时暂停并停止自动派发', async (t) => {
    const { open, click, posted, remote, poll, status, waiting } = rig(t);
    await open();
    await click('btnBatchStart');
    change(remote);
    await poll();
    assert.match(status(), /已暂停/);
    assert.equal(posted.length, 1);
    assert.equal(waiting(), false);
  });
}

test('同窗失败清单保留所有并行失败页，429 降并发只重试失败，随后续批未派发页', async (t) => {
  let failing = true;
  const { $, open, click, posted } = rig(t, { pages: 4, post: ({ body, onEvent }) => {
    if (!failing) return saved();
    if (body.sourceFile === '1.jpg') onEvent({ type: 'question_done', result: { status: 'error', fullReason: 'HTTP 429' } });
    return { streamError: true, errorMessage: '模型请求失败' };
  } });
  await open(false);
  await click('btnBatchStart');
  assert.match($('paperBatchFailures').textContent, /1.jpg.*429/);
  assert.match($('paperBatchFailures').textContent, /2.jpg/);
  failing = false;
  await click('btnBatchRetrySlow');
  assert.deepEqual(posted.slice(2).map(body => [body.sourceFile, body.pageConcurrency]), [['1.jpg', 1], ['2.jpg', 1]]);
  assert.equal($('paperBatchFailurePanel').hidden, true);
  await click('btnBatchResume');
  assert.deepEqual(posted.slice(4).map(body => body.sourceFile), ['3.jpg', '4.jpg']);
  assert.equal($('paperBatchMeter').value, 4);
});

test('关闭只停止新派发，已发出的评分允许保存，等待结束后才关闭', async (t) => {
  const gate = createDeferred();
  const { $, click, open, posted, waiting } = rig(t, { pages: 3, concurrency: 1, post: () => gate.promise });
  await open();
  await click('btnBatchStart');
  await click('btnBatchClose');
  assert.equal($('paperBatchDialog').open, true);
  gate.resolve(saved());
  await tick();
  assert.equal($('paperBatchDialog').open, false);
  assert.equal(posted.length, 1);
  assert.equal($('paperBatchMeter').value, 1);
  assert.ok(!waiting());
});

test('AI 切题先预扣，再按题数预扣。预算不足可原窗调高续批，不重复发送样页', async (t) => {
  const { $, open, click, posted, detected, status } = rig(t, { ai: true });
  await open(false);
  $('paperBudgetCalls').value = '1';
  await click('btnBatchStart');
  assert.equal(detected.length, 1);
  assert.equal(posted.length, 0);
  assert.match(status(), /预算不足/);
  assert.equal($('paperBatchFailurePanel').hidden, true);
  $('paperBudgetCalls').value = '10';
  await click('btnBatchResume');
  assert.equal(posted.length, 1);
  assert.equal(detected.length, 1);
});

test('降低批次题目并发不可提高配置上限，不影响手动阅卷与其他批次', async () => {
  let route;
  const config = { grading: { concurrency: 3 } };
  const limits = [];
  registerGradingRoutes({ on(method, path, handler) { if (path === '/api/grade/paper') route = handler; } }, {
    store: { loadConfig: async () => config },
    gradePaperUseCase: async ({ config }) => {
      limits.push(config.grading.concurrency);
      return { status: 'complete', results: [], persisted: true };
    },
  });
  for (const [onlyUngraded, pageConcurrency] of [[true, 1], [true, 6], [false, 1], [true, undefined]]) {
    await route([Buffer.from(JSON.stringify({ items: [{}], onlyUngraded, pageConcurrency }))], {
      on() {}, writeHead() {}, write() {}, end() {},
    });
  }
  assert.deepEqual(limits, [1, 3, 3, 3]);
  assert.equal(config.grading.concurrency, 3);
});

test('稳定检测即使同时看到多页，也不越过前面的未写完文件', () => {
  const tracker = createScanTracker([]);
  const pages = buildQueueFiles({ folder: { configured: true, files: [file(1), file(2)] }, firstSide: 'single' });
  assert.equal(tracker.observe(pages, 1).ready.length, 0);
  const changed = [{ ...pages[0], size: 2 }, pages[1]];
  assert.equal(tracker.observe(changed, 2001).ready.length, 0);
  assert.equal(tracker.observe(changed, 4001).ready.length, 2);
  assert.throws(() => tracker.observe(pages, 6001), /替换/);
});
