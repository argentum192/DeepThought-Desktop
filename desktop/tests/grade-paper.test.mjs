import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { gradePaper } from '../lib/grade-paper.mjs';
import { gradeSingleQuestion } from '../lib/grading-service.mjs';
import { createDesktopServer } from '../server.mjs';
import { createRouter } from '../lib/http/router.mjs';
import { registerGradingRoutes } from '../lib/http/routes/grading.mjs';
import { handleHttpError } from '../lib/http/io.mjs';
import { createDeferred } from './helpers/deferred.mjs';

const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const PNG = `data:image/png;base64,${PNG_BASE64}`;
const PROBS_3 = { score_0: 0.01, score_1: 0.01, score_2: 0, score_3: 0.97, review: 0.01 };

function makeItems() {
  return [
    {
      questionDef: { id: 'q1', question: '1', title: '一', maxScore: 3, scoreStep: 1, box: { x: 0.1, y: 0.11, w: 0.8, h: 0.1 }, rubric: 'F=ma' },
      image: PNG,
    },
    {
      questionDef: { id: 'q2', question: '2', title: '二', maxScore: 3, scoreStep: 1, box: { x: 0.1, y: 0.55, w: 0.8, h: 0.1 }, rubric: 'F=ma' },
      image: PNG,
    },
  ];
}

function decisionResponse(choice = 'score_3', confidence = 0.98, probs = PROBS_3) {
  return Response.json({
    answers: { grade: { type: 'choice', choice, confidence, probabilities: probs } },
  });
}

function geminiJson(obj) {
  return Response.json({
    candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(obj) }] } }],
  });
}

const REVIEW_OK = {
  grade: 'score_3',
  legible: true,
  answerAreaComplete: true,
  cropAffectsScore: false,
  cropReason: '',
  zeroBasis: 'none',
  confidence: 0.95,
  transcription: 'F = ma',
  reason: '公式正确，满分 3 分',
};

function baseConfig() {
  return {
    provider: { active: 'google', googleApiKey: 'synthetic-c03-key' },
    grading: { mode: 'AUTO', threshold: 0.8, reviewThreshold: 0.8, concurrency: 2, pointComparisonEnabled: true },
    scanner: { folderPath: 'C:\\默认目录' },
  };
}

function fakeStore(overrides = {}) {
  const calls = { history: [], records: [] };
  return {
    calls,
    async loadConfig() {
      return baseConfig();
    },
    async appendHistory(entry) {
      calls.history.push(entry);
      return entry;
    },
    async upsertGradeRecord(folderKey, record) {
      calls.records.push({ folderKey, record });
      return record;
    },
    ...overrides,
  };
}

async function postJson(base, route, payload) {
  const res = await fetch(base + route, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return { status: res.status, headers: res.headers, text: await res.text() };
}

async function postBatchPaper(base, payload) {
  const res = await postJson(base, '/api/grade/paper', {
    onlyUngraded: true, folderKey: '__local__', items: makeItems(), ...payload,
  });
  assert.equal(res.status, 200);
  return res.text.trim().split('\n').map((line) => JSON.parse(line));
}

test('交互整卷在写入锁内校验版本和人工授权，拒绝在途改分及过期补写', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'pg-interactive-guard-'));
  const folderKey = '__local__',
    fileName = '1.png';
  const manual = (score) => ({
    fileName,
    questions: [{ id: 'q1', maxScore: 3, score: 3, manualScore: score }],
  });
  let concurrentScore;
  const app = createDesktopServer({
    dataDir,
    fetcher: async () => {
      if (concurrentScore !== undefined)
        await app.store.upsertGradeRecord(folderKey, manual(concurrentScore));
      return decisionResponse();
    },
  });
  const { port } = await app.listen(0);
  const base = 'http://127.0.0.1:' + port;
  t.after(async () => {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  await app.store.saveConfig(baseConfig());
  const snapshot = async () =>
    (await fetch(base + '/api/folder/records?folderKey=__local__&fileName=1.png')).json();
  const submit = async (recordGuard) => {
    const response = await postJson(base, '/api/grade/paper', {
      folderKey,
      sourceFile: fileName,
      items: [makeItems()[0]],
      recordGuard,
    });
    return JSON.parse(response.text.trim().split('\n').at(-1));
  };
  concurrentScore = 0;
  assert.equal((await submit({ version: (await snapshot()).version })).code, 'GRADE_RECORD_CHANGED');
  concurrentScore = undefined;
  const before = await snapshot();
  assert.equal(before.record.questions[0].manualScore, 0);
  assert.equal((await submit()).code, 'GRADE_RECORD_CHANGED');
  assert.equal((await submit({ version: before.version })).code, 'GRADE_RECORD_CHANGED');
  concurrentScore = 2;
  assert.equal(
    (await submit({ version: before.version, confirmManualOverwrite: true })).code,
    'GRADE_RECORD_CHANGED',
  );
  assert.deepEqual(await app.store.loadHistory(10), []);
  concurrentScore = undefined;
  const current = await snapshot();
  assert.equal(current.record.questions[0].manualScore, 2);
  const done = await submit({ version: current.version, confirmManualOverwrite: true });
  assert.equal(done.type, 'complete');
  assert.equal(done.recordVersion, (await snapshot()).version);
  assert.equal((await snapshot()).record.questions[0].manualScore, null);
  await app.store.upsertGradeRecord(folderKey, manual(0));
  const stale = { ...manual(1), recordGuard: { version: done.recordVersion } };
  for (const body of [{ record: stale }, { records: [stale] }]) {
    const result = await postJson(base, '/api/folder/records', { folderKey, ...body });
    assert.equal(result.status, 409);
    assert.equal(JSON.parse(result.text).code, 'GRADE_RECORD_CHANGED');
  }
  assert.equal((await snapshot()).record.questions[0].manualScore, 0);
});

test('并行整卷批阅在模型调用前和写入锁内检查同名记录，保留其他模板、时间戳下的人工零分', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'pg-batch-guard-'));
  const folderKey = '__local__';
  const manual = (fileName) => ({
    fileName, mtimeMs: 200, templateId: 'manual',
    questions: [{ id: 'q1', maxScore: 3, score: 3, manualScore: 0 }],
  });
  let calls = 0;
  let lateRecord;
  const app = createDesktopServer({
    dataDir,
    fetcher: async () => {
      calls++;
      // This save starts after the request's preflight, before its commit.
      lateRecord ??= app.store.upsertGradeRecord(folderKey, manual('late.jpg'));
      await lateRecord;
      return decisionResponse();
    },
  });
  const { port } = await app.listen(0);
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const { store } = app;
  await store.saveConfig(baseConfig());
  const features = await fetch(base + '/api/grade/capabilities');
  const capabilities = await features.json();
  assert.equal(capabilities.onlyUngraded, true);
  assert.equal(capabilities.gradingPolicyGuard, true);
  const invalid = await postBatchPaper(base, { sourceFile: '  ' });
  assert.equal(invalid[0].type, 'error');
  assert.equal(calls, 0);

  // The summary label stops at 180 characters. The grade record key is longer.
  const name = '长'.repeat(195) + '.jpg';
  const existing = await store.upsertGradeRecord(folderKey, manual(name));
  const meta = { sourceMtimeMs: 300, templateId: 'new' };
  const early = await postBatchPaper(base, { ...meta, sourceFile: name });
  assert.equal(calls, 0);
  assert.equal(early.length, 1);
  assert.equal(early[0].code, 'ALREADY_GRADED');
  assert.match(early[0].error, /已有成绩/);
  const late = await postBatchPaper(base, { ...meta, sourceFile: 'late.jpg' });
  assert.equal(calls, 2);
  assert.equal(late.at(-1).type, 'error');
  assert.equal(late.at(-1).code, 'ALREADY_GRADED');
  assert.equal(late.some((ev) => ev.type === 'complete'), false);
  assert.deepEqual(await store.loadGradeRecords(folderKey), {
    [name]: existing, 'late.jpg': await lateRecord,
  });
  assert.deepEqual(await store.loadHistory(10), []);
});

test('并行整卷批阅共享跨页模型并发上限，正常完成的每页只写一次', { timeout: 5000 }, async (t) => {
  // Synchronize both preflight reads so all four questions compete for two slots.
  const ready = createDeferred();
  let readers = 0;
  const store = fakeStore({
    async loadGradeRecords() {
      if (++readers === 2) ready.resolve();
      await ready.promise;
      return {};
    },
  });
  let active = 0, peak = 0, calls = 0;
  const app = createDesktopServer({
    store,
    fetcher: async () => {
      calls++;
      peak = Math.max(peak, ++active);
      await nextTurn();
      active--;
      return decisionResponse();
    },
  });
  const { port } = await app.listen(0);
  t.after(() => app.close());
  const base = `http://127.0.0.1:${port}`;
  const runs = await Promise.all(['1.jpg', '2.jpg'].map((sourceFile) => postBatchPaper(base, { sourceFile })));
  assert.equal(peak, 2);
  assert.equal(calls, 4);
  for (const events of runs) {
    assert.equal(events.at(-1).type, 'complete');
    assert.equal(events.at(-1).persisted, true);
  }
  assert.deepEqual(store.calls.records.map(({ record }) => record.fileName).sort(), ['1.jpg', '2.jpg']);
  assert.equal(store.calls.history.length, 2);
});

test('并行整卷批阅拒交部分请求失败或保存失败的页面，允许正常待核', async () => {
  const store = fakeStore({ loadGradeRecords: async () => ({}) });
  const run = (overrides = {}) => gradePaper({
    onlyUngraded: true, items: makeItems(), meta: { sourceFile: '1.jpg' }, config: baseConfig(), store,
    runQuestions: async () => [
      { id: 'q1', question: '1', maxScore: 3, score: 3, status: 'full' },
      { id: 'q2', question: '2', maxScore: 3, score: null, status: 'needs_review', ...overrides },
    ],
  });
  for (const failure of [{ status: 'error' }, { route: 'error' }, { reviewError: '503' }, { carbonError: 'timeout' }]) {
    assert.deepEqual(await run(failure), { status: 'rejected', reason: 'model_failed', failedQuestions: ['2'] });
  }
  assert.equal(store.calls.records.length, 0);
  const save = store.upsertGradeRecord;
  store.upsertGradeRecord = async () => { throw new Error('EBUSY'); };
  assert.deepEqual(await run(), { status: 'rejected', reason: 'persist_failed' });
  assert.equal(store.calls.history.length, 0);
  store.upsertGradeRecord = save;
  const ok = await run();
  assert.equal(ok.status, 'complete');
  assert.equal(ok.persisted, true);
  assert.equal(ok.summary.unresolvedCount, 1);
  assert.equal(store.calls.history.length, 1);
  assert.equal(store.calls.records[0].record.questions[1].score, null);
});

test('C03 gradePaper rejects pre-aborted and sparse/mismatched results with 0 persistence calls', async () => {
  const store = fakeStore();
  let runCalls = 0;
  const aborted = await gradePaper({
    items: makeItems(),
    meta: { sourceFile: 'a.jpg' },
    config: baseConfig(),
    signal: AbortSignal.abort('client gone'),
    store,
    runQuestions: async () => {
      runCalls++;
      return [];
    },
  });
  // Pre-aborted signal still exits workers without slots; commitGate refuses commit either way.
  assert.equal(aborted.status, 'rejected');
  assert.ok(['aborted', 'invalid_items', 'length_mismatch', 'missing_slot'].includes(aborted.reason));
  assert.equal(store.calls.history.length, 0);
  assert.equal(store.calls.records.length, 0);

  const sparse = new Array(2);
  sparse[1] = { id: 'q2', question: '2', maxScore: 3, score: 3, scoreStep: 1, status: 'scored' };
  const sparseOutcome = await gradePaper({
    items: makeItems(),
    meta: { sourceFile: 'a.jpg' },
    config: baseConfig(),
    signal: new AbortController().signal,
    store,
    runQuestions: async () => sparse,
  });
  assert.deepEqual(sparseOutcome, { status: 'rejected', reason: 'missing_slot' });

  const mismatch = await gradePaper({
    items: makeItems(),
    meta: { sourceFile: 'a.jpg' },
    config: baseConfig(),
    store,
    runQuestions: async () => [{ id: 'q2', score: 3 }, { id: 'q1', score: 3 }],
  });
  assert.equal(mismatch.status, 'rejected');
  assert.equal(mismatch.reason, 'question_id_mismatch');
  assert.equal(store.calls.history.length, 0);
  assert.equal(store.calls.records.length, 0);
  assert.ok(runCalls <= 1);
});

test('整卷重评遇到鉴权失败、部分请求失败或复核失败时保留人工零分和历史记录', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'pg-protect-regrade-'));
  const app = createDesktopServer({
    dataDir,
    fetcher: async () => Response.json({ error: { message: 'invalid key' } }, { status: 401 }),
  });
  const addr = await app.listen(0);
  t.after(async () => {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const { store } = app;
  await store.saveConfig(baseConfig());
  const meta = { folderKey: '__local__', sourceFile: '1.jpg', sourceMtimeMs: 100 };
  const items = makeItems();
  const old = await store.upsertGradeRecord(meta.folderKey, {
    fileName: meta.sourceFile, mtimeMs: 100,
    questions: items.map(({ questionDef }) => ({ ...questionDef, score: 2, manualScore: 0 })),
  });
  const response = await postJson(`http://127.0.0.1:${addr.port}`, '/api/grade/paper', { ...meta, items });
  const events = response.text.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(events.at(-1).type, 'error');
  assert.match(events.at(-1).error, /模型请求失败/);
  assert.equal(events.some(e => e.type === 'complete'), false);
  const run = (failed) => gradePaper({
    items, meta, config: baseConfig(), store,
    runQuestions: async () => [
      { id: 'q1', question: '1', maxScore: 3, score: 3, status: 'full' },
      { id: 'q2', question: '2', maxScore: 3, score: null, status: 'needs_review', ...failed },
    ],
  });
  for (const failed of [{ status: 'error' }, { reviewError: '503' }, { carbonError: 'timeout' }]) {
    assert.equal((await run(failed)).reason, 'model_failed');
    assert.deepEqual((await store.loadGradeRecords(meta.folderKey))[meta.sourceFile], old);
    assert.deepEqual(await store.loadHistory(10), []);
  }
  // A genuine uncertainty is a valid result, not a transport failure.
  assert.equal((await run({})).persisted, true);
  assert.equal((await store.loadHistory(10)).length, 1);
});

test('C03 gradePaper abort signal during run is checked at commit gate and never persists partial work', async () => {
  const ctrl = new AbortController();
  const store = fakeStore();
  const outcome = await gradePaper({
    items: makeItems(),
    meta: { sourceFile: 'a.jpg' },
    config: baseConfig(),
    signal: ctrl.signal,
    store,
    runQuestions: async () => {
      ctrl.abort();
      return [
        { id: 'q1', question: '1', maxScore: 3, score: 3, scoreStep: 1, status: 'full' },
        { id: 'q2', question: '2', maxScore: 3, score: 3, scoreStep: 1, status: 'full' },
      ];
    },
  });
  assert.deepEqual(outcome, { status: 'rejected', reason: 'aborted' });
  assert.equal(store.calls.history.length, 0);
  assert.equal(store.calls.records.length, 0);
});

test('C03 gradePaper persistence failures are independent and metadata/manualScore rules preserved', async (t) => {
  // 1) history write fails -> still saves grade record, persisted=true, manualScore forced null
  const s1 = fakeStore({
    appendHistory: async () => {
      throw new Error('history disk locked');
    },
  });
  const r1 = await gradePaper({
    items: makeItems(),
    meta: {
      folderKey: 'C:\\自定义目录',
      sourceFile: '长'.repeat(200),
      sourceMtimeMs: '1700000000999',
      paperCode: '046',
      pageSide: '背面',
      templateId: 'tpl-x',
      templateName: '',
    },
    config: baseConfig(),
    store: s1,
    runQuestions: async () => [
      { id: 'q1', question: '1', maxScore: 3, score: 3, scoreStep: 1, status: 'full', manualScore: 99 },
      { id: 'q2', question: '2', maxScore: 3, score: 3, scoreStep: 1, status: 'full' },
    ],
  });
  assert.equal(r1.status, 'complete');
  assert.equal(r1.persisted, true);
  assert.equal(r1.summary.sourceFile.length, 180);
  assert.equal(r1.summary.pageSide, 'back');
  assert.equal(r1.summary.paperCode, '046');
  assert.equal(r1.summary.templateName, '未命名试卷');
  assert.equal(r1.summary.questions[1].box.y, 0.55);
  assert.equal(s1.calls.records.length, 1);
  assert.equal(s1.calls.records[0].folderKey, 'C:\\自定义目录');
  assert.equal(s1.calls.records[0].record.mtimeMs, 1700000000999);
  assert.equal(s1.calls.records[0].record.questions[0].manualScore, null);

  // 2) record write fails -> persisted=false + persistError, still complete outcome
  const s2 = fakeStore({
    upsertGradeRecord: async () => {
      throw new Error('grade record EBUSY');
    },
  });
  const r2 = await gradePaper({
    items: makeItems(),
    meta: { sourceFile: 'a.jpg' },
    config: baseConfig(),
    store: s2,
    runQuestions: async () => [
      { id: 'q1', question: '1', maxScore: 3, score: 2.5, scoreStep: 0.5, status: 'partial' },
      { id: 'q2', question: '2', maxScore: 3, score: null, scoreStep: 1, status: 'needs_review' },
    ],
  });
  assert.equal(r2.status, 'complete');
  assert.equal(r2.persisted, false);
  assert.equal(r2.persistError, 'grade record EBUSY');
  assert.equal(r2.summary.unresolvedCount, 1);
  assert.equal(r2.summary.totalScore, 2.5);
  assert.equal(s2.calls.history.length, 1);

  // 3) no sourceFile -> history still appended, grade record skipped, folderKey fallback from config
  const s3 = fakeStore();
  const r3 = await gradePaper({
    items: makeItems(),
    meta: {},
    config: baseConfig(),
    store: s3,
    runQuestions: async () => [
      { id: 'q1', question: '1', maxScore: 3, score: 1, scoreStep: 1, status: 'partial' },
      { id: 'q2', question: '2', maxScore: 3, score: 2, scoreStep: 1, status: 'partial' },
    ],
  });
  assert.equal(r3.persisted, false);
  assert.equal(r3.persistError, '');
  assert.equal(s3.calls.records.length, 0);
  assert.equal(s3.calls.history.length, 1);
});

test('C03 fast-pass and single-question forceReview use existing routing policy without whole-paper persistence', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'pg-c03-routing-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(dataDir, 'config.json'),
    JSON.stringify({ provider: { active: 'google', googleApiKey: 'synthetic-c03-key' }, grading: { mode: 'AUTO', threshold: 0.8, reviewThreshold: 0.8, concurrency: 2 } }),
  );

  const urls = [];
  let reviewShouldFail = false;
  const fetcher = async (url, init) => {
    const u = String(url);
    urls.push({ url: u, body: JSON.parse(init.body) });
    if (u.endsWith('/decisions')) {
      const text = JSON.stringify(urls.at(-1).body.input || '');
      if (text.includes('LOW_CONF')) return decisionResponse('score_0', 0.42, { score_0: 0.42, score_1: 0.05, score_2: 0.05, score_3: 0.43, review: 0.05 });
      return decisionResponse('score_3', 0.98, PROBS_3);
    }
    if (u.includes(':generateContent')) {
      if (reviewShouldFail) {
        return Response.json({ error: { message: 'review unavailable' } }, { status: 503 });
      }
      return geminiJson(REVIEW_OK);
    }
    throw new Error('unexpected URL ' + u);
  };

  const app = createDesktopServer({ dataDir, fetcher });
  const addr = await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  t.after(() => app.close());

  // Fast pass via whole-paper HTTP: review model not called, persisted once, one complete.
  const fast = await postJson(base, '/api/grade/paper', { items: [makeItems()[0]], folderKey: 'C:\\G', sourceFile: '快判.jpg' });
  assert.equal(fast.status, 200);
  const fastEvents = fast.text.trim().split('\n').map((l) => JSON.parse(l));
  const fastComplete = fastEvents.filter((e) => e.type === 'complete');
  assert.equal(fastComplete.length, 1);
  assert.equal(fastComplete[0].results[0].route, 'decision');
  assert.equal(fastComplete[0].results[0].score, 3);
  assert.equal(urls.filter((c) => c.url.includes(':generateContent')).length, 0);
  assert.equal((await app.store.loadHistory(50)).length, 1);

  // Single-question forceReview: calls review model, agreement route, 0 history/record writes.
  const beforeHist = (await app.store.loadHistory(50)).length;
  const qRes = await postJson(base, '/api/grade/question', {
    questionDef: makeItems()[0].questionDef,
    image: PNG,
    forceReview: true,
  });
  const qJson = JSON.parse(qRes.text);
  assert.equal(qRes.status, 200);
  assert.equal(qJson.result.route, 'agreement');
  assert.equal(qJson.result.compareForced, true);
  assert.equal(urls.filter((c) => c.url.includes(':generateContent')).length, 1);
  assert.equal((await app.store.loadHistory(50)).length, beforeHist);
  const savedKeys = Object.keys(await app.store.loadGradeRecords('C:\\G'));
  assert.deepEqual(savedKeys, ['快判.jpg']);

  // Route error path: low-confidence decision forces review; review upstream failure is surfaced in result without crashing policy.
  const lowItems = makeItems();
  lowItems[0].questionDef.rubric = 'LOW_CONF';
  reviewShouldFail = true;
  const failedReview = await postJson(base, '/api/grade/question', {
    questionDef: makeItems()[0].questionDef, image: PNG, forceReview: true,
  });
  assert.equal(failedReview.status, 502);
  assert.equal(JSON.parse(failedReview.text).code, 'MODEL_FAILED');
  assert.equal((await app.store.loadHistory(50)).length, beforeHist);
  const routed = await postJson(base, '/api/grade/paper', { items: lowItems, folderKey: 'C:\\G' });
  const routedEvents = routed.text.trim().split('\n').map((l) => JSON.parse(l));
  const routedCompletes = routedEvents.filter((e) => e.type === 'complete');
  assert.equal(routedCompletes.length, 1);
  assert.equal(routedCompletes[0].results.length, 2);
  assert.equal(routedCompletes[0].results[0].id, 'q1');
  // Both review and carbon failed -> outcome stays non-automatic with null score (needs_review), error slots info preserved.
  assert.equal(routedCompletes[0].results[0].reviewError !== '' || routedCompletes[0].results[0].carbonError !== '', true);
  assert.equal(routedCompletes[0].summary.questions[0].box.y, 0.11);
  assert.equal(routedCompletes[0].summary.questions[1].box.y, 0.55);

  // Direct gradeSingleQuestion keeps policy/routing separation (no store argument at all).
  const singleDirect = await gradeSingleQuestion({
    questionDef: { ...makeItems()[0].questionDef, rubric: 'LOW_CONF' },
    image: PNG,
    config: baseConfig(),
    fetcher: async (u, init) => {
      if (String(u).endsWith('/decisions')) return decisionResponse('score_3', 0.98, PROBS_3);
      return geminiJson({ ...REVIEW_OK, grade: 'score_0', confidence: 0.5, reason: '需核对' });
    },
    forceReview: true,
  });
  assert.equal(singleDirect.compareForced, true);
  assert.equal(singleDirect.id, 'q1');
});

test('C03 single question failure in paper becomes error slot while sparse/incomplete rejection and transport boundaries hold in route', async (t) => {
  // HTTP whole-paper with q2 failing decision -> q2 error slot + one complete.
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'pg-c03-fail-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const fetcher = async (url, init) => {
    if (String(url).endsWith('/decisions')) {
      const body = JSON.parse(init.body);
      if (JSON.stringify(body.input).includes('FAIL_ME')) {
        return Response.json({ error: { message: 'bad crop' } }, { status: 400 });
      }
      return decisionResponse('score_3', 0.98, PROBS_3);
    }
    return geminiJson(REVIEW_OK);
  };
  const app = createDesktopServer({ dataDir, fetcher });
  await app.store.saveConfig({ provider: { googleApiKey: 'synthetic-key' } });
  const addr = await app.listen(0, '127.0.0.1');
  t.after(() => app.close());

  const items = makeItems();
  items[1].questionDef.rubric = 'FAIL_ME';
  const res = await postJson(`http://127.0.0.1:${addr.port}`, '/api/grade/paper', {
    items,
    sourceFile: '部分错误.jpg',
  });
  const events = res.text.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(events.filter((e) => e.type === 'complete').length, 1);
  const comp = events.find((e) => e.type === 'complete');
  assert.equal(comp.results[0].score, 3);
  assert.equal(comp.results[1].status, 'error');
  assert.equal(comp.results[1].score, null);
  assert.equal(comp.results[1].id, 'q2');
  assert.equal(comp.summary.questions[1].box.y, 0.55);
  assert.equal(comp.summary.unresolvedCount, 1);

  // Router-level tests for rejected outcomes (incomplete vs aborted) and body read once.
  for (const reason of ['missing_slot', 'aborted']) {
    let useCaseCalls = 0;
    const router = createRouter();
    registerGradingRoutes(router, {
      store: { loadConfig: async () => baseConfig() },
      effectiveFetcher: fetcher,
      gradePaperUseCase: async () => {
        useCaseCalls++;
        return { status: 'rejected', reason };
      },
    });
    const srv = http.createServer(async (req, res2) => {
      try {
        const url = new URL(req.url, 'http://127.0.0.1');
        await router.dispatch(req, res2, url);
      } catch (e) {
        handleHttpError(res2, e);
      }
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const port = srv.address().port;
      const out = await postJson(`http://127.0.0.1:${port}`, '/api/grade/paper', { items: makeItems() });
      assert.equal(out.status, 200);
      assert.equal(useCaseCalls, 1);
      const lines = out.text.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      assert.equal(lines.filter((l) => l.type === 'complete').length, 0);
      if (reason === 'missing_slot') {
        assert.deepEqual(lines, [{ type: 'error', error: '评分结果不完整或题目对应关系异常，已拒绝提交残卷' }]);
      } else {
        assert.deepEqual(lines, []);
      }

      // Invalid JSON -> 400 from transport, use case never called again.
      const bad = await fetch(`http://127.0.0.1:${port}/api/grade/paper`, { method: 'POST', body: '{bad' });
      assert.equal(bad.status, 400);
      assert.equal(useCaseCalls, 1);

      // Empty items -> 400 from transport, use case never called again.
      const empty = await postJson(`http://127.0.0.1:${port}`, '/api/grade/paper', { items: [] });
      assert.equal(empty.status, 400);
      assert.equal(useCaseCalls, 1);
    } finally {
      await new Promise((r) => srv.close(r));
    }
  }

  // Structural guard: only one complete emitter site in route module, zero HTTP in grade-paper use case, server has no handleApi.
  const gradingSrc = await fs.readFile(new URL('../lib/http/routes/grading.mjs', import.meta.url), 'utf8');
  const useCaseSrc = await fs.readFile(new URL('../lib/grade-paper.mjs', import.meta.url), 'utf8');
  const serverSrc = await fs.readFile(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.equal((gradingSrc.match(/type:\s*'complete'/g) || []).length, 1);
  assert.equal((useCaseSrc.match(/type:\s*'complete'/g) || []).length, 0);
  assert.doesNotMatch(useCaseSrc, /node:http|writeHead|res\.write/);
  assert.doesNotMatch(serverSrc, /handleApi/);
  assert.ok(serverSrc.split('\n').length < 200);
});
