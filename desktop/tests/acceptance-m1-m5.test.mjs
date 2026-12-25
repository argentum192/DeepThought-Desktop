import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { scanOrder } from '../public/scan-order.js';
import { buildMergedScoreReport } from '../lib/score-export.mjs';
import { createDesktopServer } from '../server.mjs';
import { createRecordWriter } from '../public/grading/record-writer.js';
import { runAfterSaveCheck, checkSavesBeforeAction } from '../public/grading/save-check.js';
import { createQueueSession } from '../public/queue/session.js';
import { createRunSession } from '../public/grading/run-session.js';
import { createCommitCoordinator } from '../public/grading/commit.js';
import { createAutoNextManager } from '../public/grading/auto-next.js';
import { createAutoSwitchController, evaluateAutoNext } from '../public/auto-switch.js';
import { readGradeStream } from '../public/grading/grade-stream.js';
import { createMockFetcher, ONE_PX_PNG_BASE64, ONE_PX_PNG } from './helpers/fixtures.mjs';
import { createDeferred, createFakeClock, flushMicrotasks } from './helpers/deferred.mjs';

async function closeServer(app) {
  const p = app.close().catch(() => {});
  try { app.server.closeAllConnections?.(); } catch {}
  await p;
}

test('M1 导入卷10、卷2、卷1，首张选背面，自然顺序 1,2,10，001背1正2、002仅背10，过滤与分组后序号不变', async () => {
  const imported = [
    { name: '卷10.jpg', mtimeMs: 10 },
    { name: '卷2.jpg', mtimeMs: 20 },
    { name: '卷1.jpg', mtimeMs: 30 },
  ];
  const ordered = scanOrder(imported, 'back');
  assert.deepEqual(ordered.map((f) => f.name), ['卷1.jpg', '卷2.jpg', '卷10.jpg']);
  assert.deepEqual(ordered.map((f) => Number(f.name.match(/\d+/)[0])), [1, 2, 10]);
  assert.deepEqual(ordered.map((f) => [f.paperNumber, f.side]), [[1, 'back'], [1, 'front'], [2, 'back']]);

  // Seed graded record on 卷1 only -> then switch filters
  const gradeRecords = {
    '卷1.jpg': {
      fileName: '卷1.jpg',
      mtimeMs: 30,
      questions: [{ id: 'q1', question: '1', maxScore: 3, score: 2, manualScore: null }],
    },
  };
  const report = buildMergedScoreReport({
    files: imported,
    firstSide: 'back',
    gradeRecords,
  });
  assert.equal(report.papers.length, 2);
  const p1 = report.papers.find((p) => p.paperCode === '001');
  const p2 = report.papers.find((p) => p.paperCode === '002');
  assert.ok(p1 && p2);
  assert.equal(p1.backFile, '卷1.jpg'); // 001 背1
  assert.equal(p1.frontFile, '卷2.jpg'); // 001 正2
  assert.equal(p1.completeness, '正反齐全');
  assert.equal(p2.backFile, '卷10.jpg'); // 002 仅背10
  assert.ok(!p2.frontFile);
  assert.equal(p2.completeness !== '正反齐全', true);

  // Filter after scanOrder (all / graded / ungraded) -> numbering and sides unchanged
  const filterBy = (mode) =>
    ordered.filter((item) => {
      const graded = Boolean(gradeRecords[item.name]);
      if (mode === 'graded') return graded;
      if (mode === 'ungraded') return !graded;
      return true;
    });
  for (const mode of ['all', 'graded', 'ungraded']) {
    const vis = filterBy(mode);
    for (const item of vis) {
      const orig = ordered.find((o) => o.name === item.name);
      assert.equal(item.paperNumber, orig.paperNumber);
      assert.equal(item.side, orig.side);
      assert.equal(item.pageNumber, orig.pageNumber);
    }
  }
  assert.deepEqual(filterBy('ungraded').map((f) => f.name), ['卷2.jpg', '卷10.jpg']);
  // Grouping after scanOrder also preserves paperNumber keys
  const groups = new Map();
  for (const item of filterBy('all')) {
    if (!groups.has(item.paperNumber)) groups.set(item.paperNumber, []);
    groups.get(item.paperNumber).push(item);
  }
  assert.deepEqual([...groups.keys()], [1, 2]);
  assert.deepEqual(groups.get(1).map((f) => f.side), ['back', 'front']);
});

test('M2 A 与 B 同名同题，A 复核与定位在途时打开 B 逆序返回：B 的图、成绩、题框、提示和落盘只属于 B', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pg-m2-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const dirA = path.join(root, 'A班');
  const dirB = path.join(root, 'B班');
  await mkdir(dirA, { recursive: true });
  await mkdir(dirB, { recursive: true });
  await writeFile(path.join(dirA, '卷1.jpg'), ONE_PX_PNG);
  await writeFile(path.join(dirB, '卷1.jpg'), ONE_PX_PNG);
  await mkdir(dataDir, { recursive: true });
  await writeFile(path.join(dataDir, 'config.json'), JSON.stringify({
    provider: { active: 'google', googleApiKey: 'test-key' },
    grading: { mode: 'AUTO', threshold: 0.8, reviewThreshold: 0.8, concurrency: 1 },
  }));

  const gateA = createDeferred();
  const gateQ = new Set();
  const modelFetcher = createMockFetcher(async (url, init) => {
    if (!url.endsWith('/decisions')) return undefined;
    const txt = JSON.parse(init.body)?.input?.[0]?.text || '';
    if (txt.includes('A复核标记')) {
      gateQ.add('A');
      await gateA.promise;
      return {
        ok: true,
        json: async () => ({
          answers: { grade: { type: 'choice', choice: 'score_3', confidence: 0.98, probabilities: { score_0: 0.005, score_1: 0.005, score_2: 0, score_3: 0.98, review: 0.01 } } },
        }),
      };
    }
    if (txt.includes('B复核标记')) {
      return {
        ok: true,
        json: async () => ({
          answers: { grade: { type: 'choice', choice: 'score_2', confidence: 0.98, probabilities: { score_0: 0.01, score_1: 0.01, score_2: 0.96, score_3: 0.01, review: 0.01 } } },
        }),
      };
    }
    return undefined;
  });

  const app = createDesktopServer({ dataDir, fetcher: modelFetcher });
  const addr = await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  t.after(() => closeServer(app));

  const postJson = (url, body) => fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(async (r) => {
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || 'HTTP ' + r.status);
    return j;
  });
  const getJson = (url) => fetch(base + url).then((r) => r.json());

  // Pre-seed an existing manual 0 record in A and B so落盘比对有基线
  const selA0 = await postJson('/api/folder/select', { folderPath: dirA });
  const listingA = selA0.folder;
  const selB0 = await postJson('/api/folder/select', { folderPath: dirB });
  const listingB = selB0.folder;

  const seedRecordA = { fileName: '卷1.jpg', mtimeMs: listingA.files[0].mtimeMs, questions: [{ id: 'q1', question: '1', maxScore: 3, score: 1, manualScore: 0 }] };
  const seedRecordB = { fileName: '卷1.jpg', mtimeMs: listingB.files[0].mtimeMs, questions: [{ id: 'q1', question: '1', maxScore: 3, score: 2, manualScore: null, box: { x: 0.22, y: 0.33, w: 0.5, h: 0.1 } }] };
  await app.store.upsertGradeRecord(listingA.displayPath, seedRecordA);
  await app.store.upsertGradeRecord(listingB.displayPath, seedRecordB);
  const diskAAtStart = JSON.stringify(await app.store.loadGradeRecords(listingA.displayPath));

  // Re-select A for the UI session
  await postJson('/api/folder/select', { folderPath: dirA });

  const state = {
    folder: { configured: false, missing: false, folderPath: '', displayPath: '', folderName: '', files: [] },
    localQueue: [],
    activeSourceKind: 'none',
    activeFileKey: '',
    activeFileName: '',
    activeFileMtime: 0,
    activeScanMeta: null,
    gradeRecords: {},
    gradeAbort: null,
    gradingBusy: false,
    paperCanvas: { width: 800, height: 1200 },
    paperRotation: 0,
    currentOverlayItems: [],
    stageMode: 'preview',
    view: 'grade',
  };

  const statusLog = []; // [currentFolderAtEmit, msg, kind]
  const setResultCalls = []; // [currentFolderAtCall, qId, score]
  const scoreOverlay = {
    setResult(id, result) {
      setResultCalls.push([state.folder.displayPath, id, result.score]);
      const it = state.currentOverlayItems.find((x) => x.id === id);
      if (it) { it.result = result; if (it.id === id) state.lastSetResultId = id; }
    },
    updateStage() {},
    setQuestions(items) { state.currentOverlayItems = items.map((it) => ({ ...it })); },
    setPaperMeta() {},
  };

  const apiJson = async (url, opts = {}) => {
    const r = await fetch(base + url, { ...opts, body: opts.body, headers: opts.body ? { 'Content-Type': 'application/json' } : undefined });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || 'HTTP ' + r.status);
    return j;
  };

  let qTokenCounter = 0;
  const tokens = new Map();
  const getPageToken = () => {
    const key = `${state.folder.displayPath}|${state.activeFileKey}|${state.activeFileMtime}`;
    if (!tokens.has(key)) tokens.set(key, { id: ++qTokenCounter, key });
    return tokens.get(key);
  };

  const writer = createRecordWriter({
    post: async (url, body) => postJson(url, body),
    onError: () => {},
  });

  const queueSession = createQueueSession({
    state,
    writer,
    fetchImpl: (url, opts) => fetch(base + url, opts),
    getJson: (url) => apiJson(url),
    postJson: (url, body) => postJson(url, body),
    createBitmap: async (blob) => {
      const buf = await blob.arrayBuffer();
      return { tag: `bmp-${buf.byteLength}-${state.folder.folderName}`, closed: false, close() { this.closed = true; } };
    },
    hooks: {
      onStatus: (m, kind) => statusLog.push([state.folder.displayPath, m, kind]),
      cancelAutoNext: () => {},
      abortActiveGrade: () => { state.gradeAbort?.abort(); state.gradeAbort = null; state.gradingBusy = false; },
      getActiveFolderKey: () => state.folder.displayPath || '__local__',
      getActiveQueueFiles: () => state.folder.files.map((f, i) => ({ ...f, side: i === 0 ? 'front' : 'back', paperNumber: Math.floor(i / 2) + 1, sourceKind: 'folder', key: 'folder:' + f.name })),
      getScanMetaForItem: (item) => ({ matchedSide: item.side || 'front', paperNumber: item.paperNumber || 1 }),
      getCachedEntryForQueueItem: (item) => {
        const rec = state.gradeRecords[item.name];
        if (!rec) return null;
        return { fromPersistedRecord: true, record: rec, questions: rec.questions, items: rec.questions.map((q) => ({ questionDef: q, result: { ...q } })), resultsById: { q1: { id: 'q1', score: rec.questions[0].score } }, manualScoresById: {}, templateName: '已存' };
      },
      setLoadedBitmap: (bitmap, info) => {
        state.rawBitmap?.close?.();
        state.rawBitmap = bitmap;
        state.activeSourceKind = info.sourceKind;
        state.activeFileKey = info.key;
        state.activeFileName = info.name;
        state.activeFileMtime = info.mtimeMs;
      },
      analyzeActivePaper: () => { state.activeScanMeta = { matchedSide: 'front', paperNumber: 1 }; },
      restoreCachedGrading: (cached) => {
        state.stageMode = 'graded';
        const qs = cached.record.questions;
        state.currentOverlayItems = qs.map((q) => ({ id: q.id, questionDef: { ...q, box: { x: 0.5, y: 0.6, w: 0.4, h: 0.1 } }, result: { id: q.id, score: q.score }, manualScore: q.manualScore }));
      },
      setStageMode: (m) => { state.stageMode = m; },
      renderFolderQueue: () => {},
      renderPaperMetaStrip: () => {},
      updatePreviewUi: () => {},
      updateAppStatusBadge: () => {},
    },
  });

  const runSession = createRunSession({
    getPageContext: () => ({
      pageToken: queueSession.makePageToken(),
      folderKey: state.folder.displayPath,
      sourceKind: state.activeSourceKind,
      fileKey: state.activeFileKey,
      fileName: state.activeFileName,
      mtimeMs: state.activeFileMtime,
      templateChoice: 'tpl1',
      templateId: 'tpl1',
      templateName: '模板',
      pageSide: 'front',
      rotation: 0,
      padding: 0.012,
      paperCanvas: state.paperCanvas,
    }),
    isPageTokenCurrent: (tok) => queueSession.isPageTokenCurrent(tok),
    getActiveGradeAbort: () => state.gradeAbort,
    postQuestion: (body, { signal }) => apiJson('/api/grade/question', { method: 'POST', body: JSON.stringify(body), signal }),
    postGradePaper: async () => ({ completeEvent: null, streamError: true }),
    hooks: {
      ownsItem: (item) => state.currentOverlayItems.includes(item),
      hasCropImage: () => `data:image/png;base64,${ONE_PX_PNG_BASE64}`,
      updateStage: () => {},
      setResult: (id, r) => scoreOverlay.setResult(id, r),
      updateTotalsBar: () => {},
      saveSnapshot: () => {},
      setStatus: (m, kind) => statusLog.push([state.folder.displayPath, m, kind]),
      setProgressPill: () => {},
      setLatencySummary: () => {},
      setBusy: (busy, run) => { state.gradingBusy = busy; state.gradeAbort = busy ? run.abort : null; },
      cancelAutoNext: () => {},
      onSingleFailure: () => {},
    },
  });

  // Open A page via real listing & image fetch
  await queueSession.applyFolderListing(listingA, { autoOpenFirst: false });
  const itemA = { name: '卷1.jpg', key: 'folder:卷1.jpg', mtimeMs: listingA.files[0].mtimeMs, size: 1, url: listingA.files[0].url, sourceKind: 'folder' };
  await queueSession.openQueueItem(itemA);
  // Replace overlay with A's q1 carrying A layout box and marker
  const itemAOverlay = { id: 'q1', questionDef: { id: 'q1', question: 'A复核标记', maxScore: 3, box: { x: 0.01, y: 0.02, w: 0.3, h: 0.05 } }, result: { id: 'q1', score: 1 }, manualScore: 0, cropPng: `data:image/png;base64,${ONE_PX_PNG_BASE64}` };
  state.currentOverlayItems = [itemAOverlay];

  // Start A single-question regrade (hits real server, blocks on gateA) and A layout run (blocks on deferred)
  const pARegrade = runSession.regradeQuestion(itemAOverlay);
  const layoutGate = createDeferred();
  const pALayout = runSession.startWholePaper({
    prepareQuestions: async () => layoutGate.promise,
  });
  await flushMicrotasks(8);
  for (let i = 0; i < 20 && !gateQ.has('A'); i += 1) await flushMicrotasks(5);

  // Now open B
  await postJson('/api/folder/select', { folderPath: dirB });
  await queueSession.applyFolderListing(listingB, { autoOpenFirst: false });
  const itemB = { name: '卷1.jpg', key: 'folder:卷1.jpg', mtimeMs: listingB.files[0].mtimeMs, size: 1, url: listingB.files[0].url, sourceKind: 'folder' };
  await queueSession.openQueueItem(itemB);
  const bBox = { x: 0.42, y: 0.71, w: 0.45, h: 0.09 };
  const itemBOverlay = { id: 'q1', questionDef: { id: 'q1', question: 'B复核标记', maxScore: 3, box: bBox }, result: { id: 'q1', score: 2 }, manualScore: null };
  state.currentOverlayItems = [itemBOverlay];

  const statusLenAtSwitch = statusLog.length;
  const setResultLenAtSwitch = setResultCalls.length;
  const bBitmapTag = state.rawBitmap.tag;
  const bMtime = state.activeFileMtime;
  const bDisplayPath = state.folder.displayPath;

  // Late A layout and A regrade arrive now (reverse order: layout after regrade or both after B)
  gateA.resolve();
  layoutGate.resolve([{ id: 'q1', question: 'A定位题', box: { x: 0.9, y: 0.9, w: 0.1, h: 0.05 } }]);
  await Promise.all([pARegrade, pALayout]);
  await writer.flush();

  // Assertions for M2
  assert.equal(state.folder.displayPath, bDisplayPath);
  assert.equal(state.rawBitmap.tag, bBitmapTag, 'B bitmap untouched');
  assert.equal(state.activeFileMtime, bMtime, 'B mtime untouched');
  assert.equal(state.currentOverlayItems.length, 1);
  assert.equal(state.currentOverlayItems[0], itemBOverlay, 'B item instance untouched');
  assert.equal(state.currentOverlayItems[0].result.score, 2, 'B q1 score still 2, not A late 3');
  assert.deepEqual(state.currentOverlayItems[0].questionDef.box, bBox, 'B box unchanged by A late layout');
  assert.equal(setResultCalls.length, setResultLenAtSwitch, 'no setResult called after B opened from A stale events');
  assert.ok(statusLog.slice(statusLenAtSwitch).every(([dk]) => dk === bDisplayPath), 'no A statuses shown after switching to B');

  // Disk check: bucket A unchanged (old manual 0 record), B record unchanged, no cross-write
  const diskAAfter = JSON.stringify(await app.store.loadGradeRecords(listingA.displayPath));
  assert.equal(diskAAfter, diskAAtStart, 'folder A records on disk unchanged by stale run');
  const bRecordsOnDisk = await app.store.loadGradeRecords(listingB.displayPath);
  assert.equal(bRecordsOnDisk['卷1.jpg'].questions[0].score, 2);
  assert.equal(bRecordsOnDisk['卷1.jpg'].questions[0].box.x, 0.22);
});

test('M3 改分到 0 立即导出三处一致；保存失败时不下载/不自动跳页，恢复重试后保留 0', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pg-m3-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const scanDir = path.join(root, '扫描');
  await mkdir(scanDir, { recursive: true });
  await writeFile(path.join(scanDir, '卷1.jpg'), ONE_PX_PNG);
  await writeFile(path.join(scanDir, '卷2.jpg'), ONE_PX_PNG);

  const app = createDesktopServer({ dataDir, fetcher: createMockFetcher() });
  const addr = await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  t.after(() => closeServer(app));

  const sel = await (await fetch(`${base}/api/folder/select`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ folderPath: scanDir }),
  })).json();
  const listing = sel.folder;
  const folderKey = listing.displayPath;
  const f0 = listing.files.find((f) => f.name === '卷1.jpg');
  const f1 = listing.files.find((f) => f.name === '卷2.jpg');

  const baseRecord = {
    fileName: '卷1.jpg',
    mtimeMs: f0.mtimeMs,
    pageSide: 'front',
    templateId: 'tpl',
    questions: [{ id: 'q1', question: '1', maxScore: 3, score: 3, manualScore: null, box: { x: 0.1, y: 0.1, w: 0.8, h: 0.2 } }],
  };
  await app.store.upsertGradeRecord(folderKey, baseRecord);
  await app.store.upsertGradeRecord(folderKey, {
    fileName: '卷2.jpg', mtimeMs: f1.mtimeMs, pageSide: 'back', templateId: 'tpl',
    questions: [{ id: 'q1', question: '1', maxScore: 3, score: 2, manualScore: null, box: { x: 0.1, y: 0.1, w: 0.8, h: 0.2 } }],
  });

  let failWrites = false;
  let allowNetwork = false;
  const writer = createRecordWriter({
    post: async (url, body) => {
      if (failWrites) throw new Error('模拟磁盘锁定 EBUSY');
      return (await fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
    },
  });
  let currentContext = { folderKey, activeFileKey: 'folder:卷1.jpg' };
  const getCtx = () => currentContext;

  // Manual score 0 then immediately export (well within 250ms debounce)
  const recWithManual0 = {
    ...baseRecord,
    questions: [{ ...baseRecord.questions[0], score: 3, manualScore: 0, status: 'manual' }],
  };
  writer.enqueue(folderKey, recWithManual0);
  const memoryMap = { '卷1.jpg': recWithManual0 }; // in-memory state.gradeRecords mirror

  const out = await runAfterSaveCheck({ writer, getContext: getCtx }, async (check) => {
    const summaryRes = await fetch(`${base}/api/export/summary?folderKey=${encodeURIComponent(folderKey)}`);
    if (!check.isStillCurrent()) return null;
    const summary = await summaryRes.json();
    const csvRes = await fetch(`${base}/api/export/scores?format=csv&folderKey=${encodeURIComponent(folderKey)}`);
    const csv = await csvRes.text();
    return { summary, csv };
  });
  assert.equal(out.executed, true);

  // Three places consistent: overlay/memory record manual 0, server disk record manual 0, summary/csv effective score 0
  const diskRec = (await app.store.loadGradeRecords(folderKey))['卷1.jpg'];
  assert.equal(memoryMap['卷1.jpg'].questions[0].manualScore, 0);
  assert.equal(diskRec.questions[0].manualScore, 0);
  const paperRow = out.result.summary.report.papers.find((p) => p.frontFile === '卷1.jpg' || p.backFile === '卷1.jpg');
  const cell = Object.values(paperRow.questionScores).find((c) => c.manual === true);
  assert.ok(cell, 'question cell marked manual in summary');
  assert.equal(cell.score, 0, 'summary effective score is manual 0');

  // Now simulate write failure on a pending manual 0 update -> summary CSV XLSX all 0 network calls, autoNext 0 callbacks
  failWrites = true;
  writer.enqueue(folderKey, { ...recWithManual0, updatedAt: new Date().toISOString() });
  const reqCounts = { summary: 0, csv: 0, xlsx: 0, autoNextNav: 0 };
  const clock = createFakeClock();
  void clock;

  const tryAction = async (kind, fn) => runAfterSaveCheck({ writer, getContext: getCtx }, fn).then((r) => {
    assert.equal(r.executed, false, kind + ' should be blocked when save fails');
    assert.equal(r.reason, 'save_failed');
  });
  // Drive real timers briefly (writer retry 350ms real timer if default clock used -> our writer uses real setTimeout here, so just await ~0.8s per or use concurrent)
  const runWithFakeClock = async () => {
    // Rebuild writer with fake clock for fast failure checks
  };
  void runWithFakeClock;

  // Fast fake-clock writer for failure phase
  const fclock = createFakeClock();
  const fastWriter = createRecordWriter({
    clock: fclock,
    post: async () => { throw new Error('EBUSY locked'); },
  });
  fastWriter.enqueue(folderKey, recWithManual0);

  const pump = async (promise) => {
    for (let i = 0; i < 30; i += 1) {
      await fclock.advance(400);
      await flushMicrotasks(6);
    }
    return promise;
  };

  await pump(runAfterSaveCheck({ writer: fastWriter, getContext: getCtx }, async () => { reqCounts.summary += 1; }));
  await pump(runAfterSaveCheck({ writer: fastWriter, getContext: getCtx }, async () => { reqCounts.csv += 1; }));
  await pump(runAfterSaveCheck({ writer: fastWriter, getContext: getCtx }, async () => { reqCounts.xlsx += 1; }));
  const autoNextDecision = evaluateAutoNext({
    enabled: true, suppressed: false, view: 'grade', stageMode: 'graded',
    queueLength: 2, remainingUngraded: 1, completedNormally: true, errorCount: 0, unresolvedCount: 0, delaySec: 0,
  });
  const saveCheckBeforeNext = await pump(checkSavesBeforeAction({ writer: fastWriter, getContext: getCtx }));
  if (saveCheckBeforeNext.ok && autoNextDecision.action === 'schedule') reqCounts.autoNextNav += 1;

  assert.deepEqual(reqCounts, { summary: 0, csv: 0, xlsx: 0, autoNextNav: 0 });

  // Recovery: writer with working post flushes pending manual 0 -> retry succeeds and manual 0 kept
  const recWriter = createRecordWriter({
    post: async (url, body) => (await fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json(),
  });
  recWriter.enqueue(folderKey, { ...recWithManual0 });
  const retryRes = await recWriter.flush();
  assert.equal(retryRes, true);
  const afterRetryDisk = (await app.store.loadGradeRecords(folderKey))['卷1.jpg'];
  assert.equal(afterRetryDisk.questions[0].manualScore, 0);
  void failWrites;
});

test('M4 完整评分后改分，重评中断，再成功重评：中断不清旧记录，成功只应用一次，旧请求不反写', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'pg-m4-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const app = createDesktopServer({ dataDir, fetcher: createMockFetcher() });
  t.after(() => closeServer(app));
  await app.listen(0, '127.0.0.1');

  const folderKey = 'DIR_M4';
  const questions = [
    { id: 'q1', question: '1', maxScore: 3, scoreStep: 1, box: { x: 0.1, y: 0.1, w: 0.8, h: 0.1 } },
    { id: 'q2', question: '2', maxScore: 3, scoreStep: 1, box: { x: 0.1, y: 0.4, w: 0.8, h: 0.1 } },
  ];
  const initialRecord = {
    fileName: '卷1.jpg', mtimeMs: 10, pageSide: 'front', templateId: 'tpl1', templateName: '模板',
    questions: questions.map((q, i) => ({ ...q, score: i === 0 ? 2 : 2, manualScore: i === 1 ? 1.5 : null, status: i === 1 ? 'manual' : 'scored' })),
  };
  // 1. Complete run persisted + manual override 1.5
  await app.store.upsertGradeRecord(folderKey, initialRecord);

  const writer = createRecordWriter({
    post: async (url, body) => {
      await app.store.upsertGradeRecord(body.folderKey, body.record || body.records[0]);
      return body.records ? { ok: true, count: body.records.length } : { ok: true, record: body.record };
    },
  });

  let committedCache = {
    name: '卷1.jpg', mtimeMs: 10, templateId: 'tpl1', templateName: '模板', questions,
    resultsById: { q1: { id: 'q1', score: 2 }, q2: { id: 'q2', score: 2 } },
    manualScoresById: { q2: 1.5 }, totals: { earned: 3.5, max: 6 }, totalMs: 100,
  };
  let memoryRecord = (await app.store.loadGradeRecords(folderKey))['卷1.jpg'];
  let overlayState = { results: { q1: 2, q2: 2 }, manual: { q2: 1.5 } };
  let completeAppliedCount = 0;
  const pageToken = { id: 'page-1' };
  let pageTokenOk = true;
  let lastStreamHandler = null;

  const coordinator = createCommitCoordinator({
    writer,
    getContextIdentity: () => ({
      folderKey, sourceKind: 'folder', fileKey: 'folder:卷1.jpg', fileName: '卷1.jpg', mtimeMs: 10,
      templateChoice: 'tpl1', templateId: 'tpl1', templateName: '模板', pageSide: 'front', pageToken,
    }),
    isPageTokenCurrent: () => pageTokenOk,
    getCommitted: () => ({ cacheEntry: committedCache, record: memoryRecord }),
    fetchServerRecord: async (fk, fn) => (await app.store.loadGradeRecords(fk))[fn] || null,
    hooks: {
      confirmManualOverwrite: () => true,
      setCacheEntry: (k, entry) => { committedCache = entry; },
      setMemoryRecord: (fk, fn, rec) => { memoryRecord = rec; },
      buildCacheKey: () => 'cache-k',
      restoreSnapshot: (entry) => {
        // Read-only restore from committed cache maps (like app.js restoreCachedGrading)
        overlayState = {
          results: Object.fromEntries(Object.entries(entry.resultsById || {}).map(([id, r]) => [id, r.score])),
          manual: { ...(entry.manualScoresById || {}) },
        };
      },
      restorePreviewMode: () => {},
      setStatus: () => {},
      onDirtyChange: () => {},
    },
  });

  let runMode = 'interrupt'; // 'interrupt' then 'success'
  const runSession = createRunSession({
    getPageContext: () => ({
      pageToken, folderKey, sourceKind: 'folder', fileKey: 'folder:卷1.jpg', fileName: '卷1.jpg', mtimeMs: 10,
      templateChoice: 'tpl1', templateId: 'tpl1', templateName: '模板', pageSide: 'front', rotation: 0, padding: 0.012,
      paperCanvas: { width: 100, height: 100 },
    }),
    isPageTokenCurrent: () => pageTokenOk,
    getActiveGradeAbort: () => stateAbort,
    postQuestion: async () => ({}),
    postGradePaper: async ({ onEvent }) => {
      lastStreamHandler = onEvent;
      if (runMode === 'interrupt') {
        onEvent({ type: 'question_done', result: { id: 'q1', score: 3 } }); // partial only!
        return { completeEvent: null, streamError: true, reason: 'missing_complete', errorMessage: '断流' };
      }
      onEvent({ type: 'question_done', result: { id: 'q1', score: 3 } });
      onEvent({ type: 'question_done', result: { id: 'q2', score: 3 } });
      await app.store.upsertGradeRecord(folderKey, {
        ...initialRecord,
        questions: questions.map((q) => ({ ...q, score: 3, manualScore: null })),
      });
      return { completeEvent: { type: 'complete', persisted: true, summary: { totalMs: 20 }, results: questions.map((q) => ({ id: q.id, score: 3 })) } };
    },
    hooks: {
      ownsItem: () => true,
      setStatus: () => {},
      setBusy: (busy, run) => { stateAbort = busy ? run.abort : null; },
      cancelAutoNext: () => {},
      prepareWholeItems: (run, qs) => qs.map((q) => ({ questionDef: q })),
      onStreamEvent: (ev) => {
        if (ev.type === 'question_done') overlayState.results[ev.result.id] = ev.result.score;
      },
      onWholeComplete: async (run, completeEvent, opts) => {
        completeAppliedCount += 1;
        await coordinator.handleWholeRunComplete(run, completeEvent, opts);
        overlayState = {
          results: Object.fromEntries(run.questions.map((q) => [q.id, run.resultsById[q.id].score])),
          manual: {},
        };
      },
      onWholeFailed: async (run, info) => {
        await coordinator.handleWholeRunFailed(run, info);
      },
    },
  });
  let stateAbort = null;

  // 2. Regrade interrupted mid-stream
  const prep1 = await coordinator.prepareRegrade();
  assert.equal(prep1.ok, true);
  const r1 = await runSession.startWholePaper({
    replace: true,
    onRunCreated: (run) => coordinator.bindRunDraft(run, prep1.draft),
    prepareQuestions: async () => questions,
  });
  assert.equal(r1.ok, false);
  const diskAfterInterrupt = (await app.store.loadGradeRecords(folderKey))['卷1.jpg'];
  assert.equal(diskAfterInterrupt.questions[1].manualScore, 1.5, 'interrupted regrade did NOT clear old manual 1.5');
  assert.equal(memoryRecord.questions[1].manualScore, 1.5);
  assert.equal(completeAppliedCount, 0);
  assert.deepEqual(overlayState.manual, { q2: 1.5 }, 'overlay restored to committed snapshot');
  const interruptedStreamHandler = lastStreamHandler;

  // 3. Successful regrade -> applies once
  runMode = 'success';
  const prep2 = await coordinator.prepareRegrade();
  const r2 = await runSession.startWholePaper({
    replace: true,
    onRunCreated: (run) => coordinator.bindRunDraft(run, prep2.draft),
    prepareQuestions: async () => questions,
  });
  assert.equal(r2.ok, true);
  assert.equal(completeAppliedCount, 1);
  assert.deepEqual(overlayState.results, { q1: 3, q2: 3 });

  // 4. Old interrupted request fires late events -> must not overwrite new results
  interruptedStreamHandler({ type: 'question_done', result: { id: 'q1', score: 0 } });
  await writer.flush();
  const diskFinal = (await app.store.loadGradeRecords(folderKey))['卷1.jpg'];
  assert.equal(diskFinal.questions[0].score, 3, 'stale request event did not overwrite new committed result');
  assert.deepEqual(overlayState.results, { q1: 3, q2: 3 });
  assert.equal(completeAppliedCount, 1);
});

test('M5 断流不提交残卷（真实服务端）；末页新增图只刷新一次，自动切换倒计时 ESC 可取消且不重入', async (t) => {
  // Part 1: Real server stream cancellation (reader.cancel mid-body) -> no history/record commit
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'pg-m5-'));
  await writeFile(path.join(dataDir, 'config.json'), JSON.stringify({
    provider: { active: 'google', googleApiKey: 'test-key' },
    grading: { mode: 'AUTO', threshold: 0.8, reviewThreshold: 0.8, concurrency: 1 },
  })).catch(async () => {
    await mkdir(dataDir, { recursive: true });
    await writeFile(path.join(dataDir, 'config.json'), JSON.stringify({
      provider: { active: 'google', googleApiKey: 'test-key' },
      grading: { mode: 'AUTO', threshold: 0.8, reviewThreshold: 0.8, concurrency: 1 },
    }));
  });

  const q2Gate = createDeferred();
  const fetcher = createMockFetcher(async (url, init) => {
    if (!url.endsWith('/decisions')) return undefined;
    const txt = JSON.parse(init.body)?.input?.[0]?.text || '';
    if (txt.includes('SLOWQ')) {
      // Wait until server abort signal fires (deterministic: no race with client cancel timing)
      await new Promise((resolve) => {
        if (init?.signal?.aborted) return resolve();
        init?.signal?.addEventListener('abort', resolve, { once: true });
      });
      throw new Error("aborted upstream after client disconnect");
    }
    return { ok: true, json: async () => ({ answers: { grade: { type: 'choice', choice: 'score_3', confidence: 0.98, probabilities: { score_0: 0.01, score_1: 0.01, score_2: 0, score_3: 0.97, review: 0.01 } } } }) };
  });
  const app = createDesktopServer({ dataDir, fetcher });
  const addr = await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  t.after(async () => {
    await closeServer(app);
    await rm(dataDir, { recursive: true, force: true });
  });
  const seedStoreDir = 'DIR_M5';
  await app.store.upsertGradeRecord(seedStoreDir, {
    fileName: '卷2.jpg', mtimeMs: 2, questions: [{ id: 'q1', question: '1', maxScore: 3, score: 2, manualScore: 0 }],
  });
  const histBefore = (await app.store.loadHistory(50)).length;

  const png = `data:image/png;base64,${ONE_PX_PNG_BASE64}`;
  const items = [
    { questionDef: { id: 'q1', question: 'FASTQ', maxScore: 3, box: { x: 0.1, y: 0.1, w: 0.8, h: 0.1 } }, image: png },
    { questionDef: { id: 'q2', question: 'SLOWQ', maxScore: 3, box: { x: 0.1, y: 0.4, w: 0.8, h: 0.1 } }, image: png },
  ];
  const res = await fetch(`${base}/api/grade/paper`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ folderKey: seedStoreDir, sourceFile: '卷2.jpg', sourceMtimeMs: 2, items }),
  });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let got = '';
  while (!got.includes('question_done')) {
    const { value, done } = await reader.read();
    if (done) break;
    got += decoder.decode(value, { stream: true });
  }
  // Simulate stream cut mid-paper
  await reader.cancel();
  await new Promise((r) => setTimeout(r, 300));

  assert.equal((await app.store.loadHistory(50)).length, histBefore, 'history count unchanged after cut stream');
  const recAfterCut = (await app.store.loadGradeRecords(seedStoreDir))['卷2.jpg'];
  assert.equal(recAfterCut.questions[0].manualScore, 0, 'old manual 0 on disk unchanged after cut stream');

  // Also verify readGradeStream returns ok:false on out-of-order frames then EOF without complete
  const nd = [
    JSON.stringify({ type: 'question_done', result: { id: 'q2', score: 2 } }),
    JSON.stringify({ type: 'question_done', result: { id: 'q1', score: 3 } }),
  ].join('\n') + '\n';
  const bytes = new TextEncoder().encode(nd);
  const fakeRes = {
    ok: true, status: 200,
    body: { getReader() { let s = false; return { async read() { if (!s) { s = true; return { done: false, value: bytes }; } return { done: true }; }, cancel() {}, releaseLock() {} }; } },
  };
  const streamOut = await readGradeStream(fakeRes, { onEvent: () => {} });
  assert.equal(streamOut.ok, false);
  assert.equal(streamOut.completeEvent, null);

  // Part 2: Last-page new scan refresh once + ESC cancel + reentry guard via auto-next module
  const clock = createFakeClock(0);
  const controller = createAutoSwitchController({
    setTimer: clock.setTimeout, clearTimer: clock.clearTimeout, now: clock.now,
    onTrigger: (meta) => { void mgr.handleTrigger(meta); },
  });
  let queue = ['卷1.jpg'];
  let activeFile = '卷1.jpg';
  let refreshCalls = 0;
  let navCalls = 0;
  const writer = createRecordWriter({ clock, post: async (u, b) => ({ ok: true, record: b.record }) });
  const mgr = createAutoNextManager({
    controller, writer,
    getScannerConfig: () => ({ autoNextAfterGrade: true, autoNextDelaySec: 1.5, autoNextPauseOnUnresolved: false }),
    getSnapshot: () => ({
      folderKey: 'D', activeFileKey: activeFile, queueSig: queue.join(','), view: 'grade', stageMode: 'graded',
      suppressed: false, gradingBusy: false, queueLength: queue.length,
      remainingUngraded: queue.filter((n) => n !== activeFile).length, folderConfigured: true, folderMissing: false,
      unresolved: 0, earned: 3, max: 3, rate: 100,
    }),
    refreshListingOnce: async () => {
      refreshCalls += 1;
      if (!queue.includes('卷2.jpg')) queue.push('卷2.jpg'); // new scan appears on last page
    },
    onNavigate: async () => {
      // Simulate slow navigation to test reentry guard
      await new Promise((r) => setTimeout(r, 10));
      navCalls += 1;
    },
    hooks: { onStatus: () => {}, onSyncUi: () => {} },
  });

  const s = await mgr.maybeSchedule({ completeEvent: { results: [] }, expectedFileKey: '卷1.jpg', completionId: 'm5-run-1' });
  assert.equal(s.scheduled, true);
  assert.equal(refreshCalls, 1);

  // ESC cancels countdown
  controller.cancel('ESC 取消');
  await clock.advance(3000);
  await flushMicrotasks();
  assert.equal(navCalls, 0);
  assert.equal(refreshCalls, 1);

  // Reentry test: trigger twice without cancel -> only one navigation due to identity/guard
  const s2 = await mgr.maybeSchedule({ completeEvent: { results: [] }, expectedFileKey: '卷1.jpg', completionId: 'm5-run-2' });
  assert.equal(s2.scheduled, true);
  assert.equal(refreshCalls, 1); // new paper already discovered; ungraded > 0 now so no redundant refresh
  await Promise.all([mgr.handleTrigger({ sourceFileKey: '卷1.jpg' }), mgr.handleTrigger({ sourceFileKey: '卷1.jpg' })]);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(navCalls, 1, 'concurrent triggers never navigate more than once');
});
