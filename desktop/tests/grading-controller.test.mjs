import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDesktopServer } from '../server.mjs';
import { createGradingSession } from '../public/grading/session.js';
import { createGradingController } from '../public/grading/controller.js';
import { createRecordWriter } from '../public/grading/record-writer.js';
import { createCommitCoordinator } from '../public/grading/commit.js';
import { createRunSession } from '../public/grading/run-session.js';
import { ScoreOverlay } from '../public/overlay.js';
import { buildRestorePlan } from '../public/grading/record-codec.js';

function baseQuestions() {
  return [
    { id: 'q1', question: '1', maxScore: 2, scoreStep: 0.5, box: { x: 0.05, y: 0.1, w: 0.9, h: 0.2 } },
    { id: 'q2', question: '2', maxScore: 3, scoreStep: 0.5, box: { x: 0.05, y: 0.4, w: 0.9, h: 0.3 } },
  ];
}

test('整卷首次切题和重新定位均使用该次阅卷捕获的供应商版本', async () => {
  const canvas = { width: 1 };
  const session = createGradingSession();
  session.getQuestions = () => baseQuestions().map((q) => ({ ...q, question: '1', rubric: q.id }));
  const bodies = [];
  const run = { expectedConfigVersion: 'saved-v', paperCanvas: canvas, abort: new AbortController() };
  const controller = createGradingController({
    session, overlay: {}, writer: {},
    runSession: {
      getActiveWholeRun: () => null, isRunCurrent: () => true,
      startWholePaper: ({ prepareQuestions }) => prepareQuestions(run),
    },
    commitCoordinator: { prepareRegrade: async () => ({ ok: true }) },
    getPageSnapshot: () => ({}), getTemplate: () => null,
    hooks: { getPaperCanvas: () => canvas },
    exportLayoutJpeg: () => 'image',
    postJson: async (url, body) => {
      assert.equal(url, '/api/layout/detect');
      bodies.push(body);
      return { questions: baseQuestions().map((q) => ({ ...q, id: 'auto-' + q.id, question: '1' })) };
    },
  });
  await controller.gradeCurrentPaper();
  const redetected = await controller.aiRedetect();
  assert.deepEqual(redetected.map((q) => q.rubric), ['q1', 'q2']);
  assert.deepEqual(bodies.map((body) => body.expectedConfigVersion), ['saved-v', 'saved-v']);
  assert.ok(Array.isArray(bodies[1].hintQuestions));
});

test('B04.2 UI/session, cache, disk and HTTP export converge on manual 0 with frozen crop-free writer snapshots', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pg-b04-ctrl-'));
  const mockFetcher = async () => {
    throw new Error('no real model calls allowed');
  };
  const app = createDesktopServer({ dataDir, fetcher: mockFetcher });
  await app.listen(0, '127.0.0.1');
  t.after(async () => {
    await app.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const folderKey = '__local__';
  const fileName = '卷1.jpg';
  const qs = baseQuestions();

  const session = createGradingSession();
  const gradedCache = new Map();
  const memoryRecords = {};
  const frozenFlags = [];
  const writer = createRecordWriter({
    debounceMs: 500,
    retryDelayMs: 1,
    post: async (url, body) => {
      const r = await fetch(base + url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return r.json();
    },
  });
  const origEnqueue = writer.enqueue;
  const writerProxy = {
    ...writer,
    enqueue: (fk, rec) => {
      frozenFlags.push({
        frozen: Object.isFrozen(rec) && Object.isFrozen(rec.questions) && Object.isFrozen(rec.questions[0]),
        text: JSON.stringify(rec),
      });
      return origEnqueue(fk, rec);
    },
  };

  const overlay = new ScoreOverlay({ layerEl: null, popoverEl: null, storage: null, session });
  const getPageSnapshot = () => ({
    folderKey,
    sourceKind: 'local',
    activeFileName: fileName,
    activeFileMtime: 100,
    paperIndex: 1,
  });
  const buildCacheKeyFn = (sk, name, mtime, tplKey = 'tpl-1') => `${folderKey}:${sk}:${name}:${mtime}:${tplKey}`;

  const commitCoordinator = createCommitCoordinator({
    writer: writerProxy,
    getContextIdentity: () => ({
      folderKey,
      sourceKind: 'local',
      fileKey: 'local:卷1.jpg',
      fileName,
      mtimeMs: 100,
      templateChoice: 'tpl-1',
      templateId: 'tpl-1',
      templateName: '模板一',
      pageSide: 'front',
      pageToken: { ok: 1 },
      rotation: 0,
    }),
    isPageTokenCurrent: () => true,
    getCommitted: () => ({
      cacheEntry: gradedCache.get(buildCacheKeyFn('local', fileName, 100, 'tpl-1')) || null,
      record: memoryRecords[fileName] || null,
    }),
    fetchServerRecord: async () => null,
    hooks: {
      setCacheEntry: (k, v) => gradedCache.set(k, v),
      setMemoryRecord: (fk, fn, rec) => {
        memoryRecords[fn] = rec;
      },
      restoreSnapshot: (entry) => {
        overlay.restoreBatch({
          items: entry.items,
          resultsById: entry.resultsById,
          manualScoresById: entry.manualScoresById,
          paperMeta: { templateName: entry.templateName, totalMs: entry.totalMs },
        });
      },
      setStatus: () => {},
    },
  });

  const controller = createGradingController({
    session,
    overlay,
    writer: writerProxy,
    commitCoordinator,
    getPageSnapshot,
    getTemplate: () => ({ id: 'tpl-1', name: '模板一', pageSide: 'front' }),
    getActiveTemplateKey: () => 'tpl-1',
    getActiveScanMeta: () => ({ matchedSide: 'front', matchedTemplateId: 'tpl-1' }),
    getScanMetaForFile: () => ({ matchedSide: 'front', matchedTemplateId: 'tpl-1' }),
    buildCacheKey: buildCacheKeyFn,
    setCacheEntry: (k, v) => gradedCache.set(k, v),
    getCacheEntry: (k) => gradedCache.get(k),
    setMemoryRecord: (fn, rec) => {
      memoryRecords[fn] = rec;
    },
    cropQuestion: () => '',
  });
  overlay.onOverrideScore = (id, m) => controller.overrideScore(id, m);

  // Initial graded items from whole-paper run context.
  const inputItems = qs.map((q, i) => ({ questionDef: q, image: `data:image/png;base64,CROP_${i}` }));
  overlay.setQuestions(inputItems);
  overlay.setPaperMeta({ templateName: '模板一', sourceFile: fileName });
  session.setResult('q1', { id: 'q1', score: 2, status: 'scored', shortReason: '对' });
  session.setResult('q2', { id: 'q2', score: 1.5, status: 'scored', shortReason: '半对' });
  controller.saveSnapshotToCache();

  assert.equal(session.computeTotals().earned, 3.5);
  // Teacher overrides q1 to manual 0.
  overlay.setManualScore('q1', 0);
  assert.equal(session.computeTotals().earned, 1.5, 'session/UI reflects manual 0');
  const ck = buildCacheKeyFn('local', fileName, 100, 'tpl-1');
  assert.equal(gradedCache.get(ck).manualScoresById.q1, 0, 'memory cache reflects manual 0');
  assert.equal(gradedCache.get(ck).totals.earned, 1.5);

  const flushOk = await writer.flush();
  assert.equal(flushOk, true);
  assert.ok(frozenFlags.length >= 1);
  assert.ok(frozenFlags.every((f) => f.frozen), 'every record handed to writer is deeply frozen');
  assert.ok(frozenFlags.every((f) => !f.text.includes('CROP_')), 'writer snapshot contains no crop image strings');

  const diskRecs = await app.store.loadGradeRecords(folderKey);
  assert.equal(diskRecs[fileName].questions[0].manualScore, 0, 'disk JSON has manual 0');

  const sumRes = await fetch(`${base}/api/export/summary?folderKey=${encodeURIComponent(folderKey)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ files: [{ name: fileName, mtimeMs: 100 }] }),
  }).then((r) => r.json());
  const paperRow = sumRes.report.papers[0];
  assert.equal(paperRow.totalScore, 1.5);
  const q1CellKey = Object.keys(paperRow.questionScores)[0];
  assert.equal(paperRow.questionScores[q1CellKey].score, 0);
  assert.equal(paperRow.questionScores[q1CellKey].manual, true);

  const csvRes = await fetch(`${base}/api/export/scores?format=csv&folderKey=${encodeURIComponent(folderKey)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ files: [{ name: fileName, mtimeMs: 100 }] }),
  });
  const csvText = await csvRes.text();
  assert.ok(csvText.includes(',1.5,') || csvText.includes('1.5'), 'CSV includes total 1.5');
});

test('B04.2 run-session uses session rows without writing item.manualScore directly and keeps crop semantics', async () => {
  const session = createGradingSession();
  const overlay = new ScoreOverlay({ layerEl: null, popoverEl: null, storage: null, session });
  const postedBodies = [];
  const runSession = createRunSession({
    getPageContext: () => ({
      pageToken: { t: 1 },
      folderKey: 'fk',
      sourceKind: 'folder',
      fileKey: 'k',
      fileName: 'a.jpg',
      mtimeMs: 1,
      templateChoice: 'tpl',
      templateId: 'tpl',
      templateName: 'tpl',
      pageSide: 'front',
      rotation: 0,
      padding: 0.012,
      paperCanvas: { width: 100, height: 100 },
    }),
    isPageTokenCurrent: () => true,
    getActiveGradeAbort: () => null,
    postQuestion: async (body) => {
      postedBodies.push(body);
      return { result: { id: 'q1', score: 1.5, status: 'scored', route: 'decision' } };
    },
    postGradePaper: async () => ({ completeEvent: null, streamError: true }),
    hooks: {
      ownsItem: (item) => session.getRows().includes(item),
      hasCropImage: (item) => item.cropPng || item.image || '',
      clearManualScore: (id) => session.clearManualScore(id),
      updateStage: (id, t, s) => overlay.updateStage(id, t, s),
      setResult: (id, r) => overlay.setResult(id, r),
      saveSnapshot: () => {},
      updateTotalsBar: () => {},
      setStatus: () => {},
    },
  });

  // Restored history item recropped at maxSide 1600 (via record-codec + restoreBatch).
  const rec = {
    fileName: 'a.jpg', mtimeMs: 1, templateId: 'tpl', templateName: 'tpl',
    questions: [{ id: 'q1', question: '1', maxScore: 2, score: 2, manualScore: 0, box: { x: 0.1, y: 0.1, w: 0.8, h: 0.2 } }],
  };
  const cropCalls = [];
  const plan = buildRestorePlan(
    { fromPersistedRecord: true, record: rec },
    {
      templates: [],
      paperCanvas: { width: 2000, height: 3000 },
      cropPadding: 0.012,
      cropImage: (c, box, opts) => {
        cropCalls.push(opts);
        return `data:image/png;base64,RESTORED_CROP_${opts.maxSide}`;
      },
    },
  );
  assert.equal(cropCalls[0].maxSide, 1600);
  overlay.restoreBatch({ items: plan.items, resultsById: plan.resultsById, manualScoresById: plan.manualScoresById });
  const row = session.getRows()[0];
  assert.equal(row.manualScore, 0);

  const res = await runSession.regradeQuestion(row, { forceReview: false });
  assert.equal(res.applied, true);
  assert.equal(postedBodies[0].image, 'data:image/png;base64,RESTORED_CROP_1600', 'regrade uses row crop image');
  assert.equal(row.manualScore, null, 'stale manual cleared through session hook without direct external write');
  assert.equal(row.result.score, 1.5);

  const runSrc = await fs.readFile(new URL('../public/grading/run-session.js', import.meta.url), 'utf8');
  assert.doesNotMatch(runSrc, /item\.manualScore\s*=/, 'run-session never directly assigns item.manualScore');
});

test('B04.2 app.js no longer holds currentItems/currentQuestions fields', async () => {
  const appSrc = await fs.readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.ok(!appSrc.includes('state.currentItems'), 'no state.currentItems references remain');
  assert.ok(!appSrc.includes('state.currentQuestions'), 'no state.currentQuestions references remain');
  assert.ok(appSrc.includes('./grading/controller.js'));
});
