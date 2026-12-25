import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  validatePaperResults,
  buildPaperResultBundle,
} from '../lib/paper-result.mjs';
import { gradePaperQuestions } from '../lib/grading-service.mjs';
import { evaluateAutoNext } from '../public/auto-switch.js';
import { createDesktopServer } from '../server.mjs';
import { createMockFetcher, ONE_PX_PNG_BASE64 } from './helpers/fixtures.mjs';

const png = `data:image/png;base64,${ONE_PX_PNG_BASE64}`;
const PROBS_3 = { score_0: 0.01, score_1: 0.01, score_2: 0, score_3: 0.97, review: 0.01 };
const PROBS_2 = { score_0: 0.01, score_1: 0.01, score_2: 0.97, score_3: 0, review: 0.01 };

function makeItems() {
  return [
    { questionDef: { id: 'q1', question: '1', maxScore: 3, box: { x: 0.1, y: 0.1, w: 0.8, h: 0.1 } }, image: png },
    { questionDef: { id: 'q2', question: '2', maxScore: 3, box: { x: 0.1, y: 0.5, w: 0.8, h: 0.1 } }, image: png },
  ];
}

const summaryMeta = {
  id: 'test-summary-id',
  time: '2026-12-23T12:00:00.000Z',
  sourceFile: '卷1.jpg',
  paperCode: '001',
  pageSide: 'front',
  templateId: 'tpl1',
  templateName: '模板一',
  totalMs: 456,
};

test('A06 validatePaperResults rejects sparse hole even though Array.every skips holes', () => {
  const items = makeItems();
  const sparse = new Array(2);
  // slot 0 is a hole; Array.prototype.every skips holes!
  assert.equal(sparse.every(Boolean), true); // demonstrates the trap: Array.every skips holes
  sparse[1] = { id: 'q2', score: 3, maxScore: 3, status: 'done' };

  const v = validatePaperResults({ items, results: sparse });
  assert.equal(v.ok, false);
  assert.equal(v.reason, 'missing_slot');
  assert.deepEqual(v.missingIndices, [0]);

  const bundle = buildPaperResultBundle({ items, results: sparse, meta: summaryMeta });
  assert.equal(bundle.ok, false);
});

test('A06 validatePaperResults checks length, presence and question IDs by original index', () => {
  const items = makeItems();
  // Length mismatch
  assert.equal(validatePaperResults({ items, results: [{ id: 'q1', score: 3 }] }).ok, false);
  // Extra length also rejected
  assert.equal(
    validatePaperResults({
      items,
      results: [{ id: 'q1', score: 1 }, { id: 'q2', score: 1 }, { id: 'q3', score: 1 }],
    }).ok,
    false,
  );
  // Swapped IDs rejected even if both slots non-null
  const swapped = validatePaperResults({
    items,
    results: [{ id: 'q2', score: 3 }, { id: 'q1', score: 3 }],
  });
  assert.equal(swapped.ok, false);
  assert.equal(swapped.reason, 'question_id_mismatch');

  // Valid error slot (score null, status error) is NOT treated as missing slot
  const withError = validatePaperResults({
    items,
    results: [
      { id: 'q1', score: 3, maxScore: 3, status: 'scored' },
      { id: 'q2', score: null, maxScore: 3, status: 'error', route: 'error', shortReason: '超时' },
    ],
  });
  assert.equal(withError.ok, true);
  assert.equal(withError.orderedResults.length, 2);
  assert.equal(withError.orderedResults[1].status, 'error');
});

test('A06 buildPaperResultBundle pairs boxes by input index and preserves summary fields and error status', () => {
  const items = makeItems();
  // Worker for q2 finished before q1, but results sit in original slots [slot0, slot1]
  const results = [
    { id: 'q1', question: '1', title: '', score: 3, maxScore: 3, scoreStep: 1, status: 'scored', shortReason: '对', fullReason: '对', transcription: 'a', route: 'decision' },
    { id: 'q2', question: '2', title: '', score: null, maxScore: 3, scoreStep: 1, status: 'error', shortReason: '异常', fullReason: '模型超时', route: 'error' },
  ];
  const bundle = buildPaperResultBundle({ items, results, meta: summaryMeta });
  assert.equal(bundle.ok, true);
  assert.equal(bundle.summary.id, 'test-summary-id');
  assert.equal(bundle.summary.time, summaryMeta.time);
  assert.equal(bundle.summary.sourceFile, '卷1.jpg');
  assert.equal(bundle.summary.pageSide, 'front');
  assert.equal(bundle.summary.templateId, 'tpl1');
  assert.equal(bundle.summary.totalScore, 3);
  assert.equal(bundle.summary.maxTotal, 6);
  assert.equal(bundle.summary.unresolvedCount, 1);
  assert.equal(bundle.summary.questions.length, 2);
  assert.equal(bundle.summary.questions[0].id, 'q1');
  assert.equal(bundle.summary.questions[0].box.y, 0.1);
  assert.equal(bundle.summary.questions[1].id, 'q2');
  assert.equal(bundle.summary.questions[1].box.y, 0.5); // q2 paired with its own box, not q1's
  assert.equal(bundle.summary.questions[1].status, 'error');
  assert.equal(bundle.results.length, 2);
  assert.equal(bundle.results[1].status, 'error');

  // Error result makes evaluateAutoNext pause (not auto-switch)
  const decision = evaluateAutoNext({
    enabled: true,
    suppressed: false,
    view: 'grade',
    stageMode: 'graded',
    queueLength: 3,
    remainingUngraded: 2,
    completedNormally: true,
    errorCount: bundle.results.filter((r) => r?.status === 'error' || r?.route === 'error').length,
    unresolvedCount: bundle.summary.unresolvedCount,
    pauseOnUnresolved: false,
    delaySec: 0,
  });
  assert.equal(decision.action, 'pause');
  assert.equal(decision.reason, 'error');
});

test('A06 gradePaperQuestions keeps original indices and concurrency cap (<=6, default 3)', async () => {
  const items = Array.from({ length: 8 }, (_, i) => ({
    questionDef: { id: `q${i + 1}`, question: String(i + 1), maxScore: 3, box: { x: 0.1, y: 0.1 + i * 0.05, w: 0.8, h: 0.04 } },
    image: png,
  }));
  const cfg = {
    provider: { active: 'google', googleApiKey: 'k', googleModels: { decision: 'gemini-decision-1', review: 'gemini-4-hydrogen', carbon: 'gemini-4-carbon' } },
    grading: { mode: 'AUTO', threshold: 0.8, concurrency: 99 }, // cap must clamp to 6
  };
  let active = 0;
  let peak = 0;
  const fetcher = async () => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 15));
    active -= 1;
    return {
      ok: true,
      json: async () => ({
        answers: { grade: { type: 'choice', choice: 'score_3', confidence: 0.97, probabilities: PROBS_3 } },
      }),
    };
  };
  const results = await gradePaperQuestions({ items, config: cfg, fetcher });
  assert.equal(results.length, 8);
  assert.ok(peak <= 6 && peak > 3);
  for (let i = 0; i < items.length; i += 1) {
    assert.equal(results[i].id, `q${i + 1}`);
    assert.ok(Number.isFinite(results[i].score), `item ${i} scored, got ${JSON.stringify(results[i])}`);
  }
});

import { createStore } from '../lib/store.mjs';

function makeCountingStore(dataDir) {
  const real = createStore({ dataDir });
  const counts = { appendHistory: 0, upsertGradeRecord: 0 };
  const wrapped = {
    ...real,
    loadConfig: (...a) => real.loadConfig(...a),
    publicConfig: (c) => real.publicConfig(c),
    appendHistory: async (entry) => {
      counts.appendHistory += 1;
      return real.appendHistory(entry);
    },
    upsertGradeRecord: async (fk, rec) => {
      counts.upsertGradeRecord += 1;
      return real.upsertGradeRecord(fk, rec);
    },
  };
  return { real, wrapped, counts };
}

async function seedProviderConfig(dataDir, concurrency = 1) {
  await mkdir(dataDir, { recursive: true });
  await writeFile(
    path.join(dataDir, 'config.json'),
    JSON.stringify({
      provider: { active: 'google', googleApiKey: 'test-key' },
      grading: { mode: 'AUTO', threshold: 0.8, reviewThreshold: 0.8, concurrency },
    }),
  );
}

test('A06 server aborts mid-paper (q1 done, q2 slow): injected fake store 0 writes, history and old manual 0 unchanged', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'pg-a06-abort-'));
  await seedProviderConfig(dataDir, 1);
  const { real, wrapped, counts } = makeCountingStore(dataDir);
  await real.upsertGradeRecord('DIR_A', {
    fileName: '卷1.jpg',
    mtimeMs: 555,
    pageSide: 'front',
    templateId: 'tpl1',
    questions: [{ id: 'q1', question: '1', maxScore: 3, score: 2.5, manualScore: 0, status: 'done' }],
  });
  const histBefore = await real.loadHistory(50);

  const q2Started = (() => { let r; const p = new Promise(res => { r = res; }); return { promise: p, resolve: r }; })();
  const fetcher = createMockFetcher(async (url, init) => {
    if (!url.endsWith('/decisions')) return undefined;
    const text = JSON.parse(init.body)?.input?.[0]?.text || '';
    if (text.includes('Q1MARK')) {
      return { ok: true, json: async () => ({ answers: { grade: { type: 'choice', choice: 'score_3', confidence: 0.98, probabilities: PROBS_3 } } }) };
    }
    if (text.includes('Q2MARK')) {
      q2Started.resolve();
      await new Promise((r) => setTimeout(r, 250)); // ignore abort briefly, resolve late
      return { ok: true, json: async () => ({ answers: { grade: { type: 'choice', choice: 'score_2', confidence: 0.98, probabilities: PROBS_2 } } }) };
    }
    return undefined;
  });

  const app = createDesktopServer({ dataDir, fetcher, store: wrapped });
  const addr = await app.listen(0, '127.0.0.1');
  const base = 'http://127.0.0.1:' + addr.port;
  try {
    const items = makeItems();
    items[0].questionDef.question = 'Q1MARK';
    items[1].questionDef.question = 'Q2MARK';
    const clientAbort = new AbortController();
    const res = await fetch(base + '/api/grade/paper', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folderKey: 'DIR_A', sourceFile: '卷1.jpg', sourceMtimeMs: 555, pageSide: 'front', templateId: 'tpl1', templateName: '模板一', items }),
      signal: clientAbort.signal,
    });
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let received = '';
    while (!received.includes('question_done')) {
      const { value, done } = await reader.read();
      if (done) break;
      received += decoder.decode(value, { stream: true });
    }
    await q2Started.promise;
    clientAbort.abort();
    await new Promise((r) => setTimeout(r, 500));

    assert.equal(counts.appendHistory, 0);
    assert.equal(counts.upsertGradeRecord, 0);
    assert.equal((await real.loadHistory(50)).length, histBefore.length);
    assert.equal((await real.loadGradeRecords('DIR_A'))['卷1.jpg'].questions[0].manualScore, 0);
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('A06 normal complete writes history+record once and emits one complete; all-present-with-error keeps error slot and box', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'pg-a06-normal-'));
  await seedProviderConfig(dataDir, 1);
  const { wrapped, counts } = makeCountingStore(dataDir);
  const fetcher = createMockFetcher(async (url, init) => {
    if (!url.endsWith('/decisions')) return undefined;
    const text = JSON.parse(init.body)?.input?.[0]?.text || '';
    if (text.includes('FAILQ')) {
      return { ok: false, status: 400, json: async () => ({ error: 'bad request q2' }) };
    }
    return { ok: true, json: async () => ({ answers: { grade: { type: 'choice', choice: 'score_3', confidence: 0.98, probabilities: PROBS_3 } } }) };
  });
  const app = createDesktopServer({ dataDir, fetcher, store: wrapped });
  const addr = await app.listen(0, '127.0.0.1');
  const base = 'http://127.0.0.1:' + addr.port;
  try {
    const items = makeItems();
    const res = await fetch(base + '/api/grade/paper', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folderKey: 'DIR_A', sourceFile: '卷1.jpg', sourceMtimeMs: 1, items }),
    });
    const lines = (await res.text()).trim().split('\n').map((l) => JSON.parse(l));
    const completes = lines.filter((l) => l.type === 'complete');
    assert.equal(completes.length, 1);
    assert.equal(completes[0].persisted, true);
    assert.equal(completes[0].results.length, 2);
    assert.ok(Number.isFinite(completes[0].results[0].score));
    assert.equal(counts.appendHistory, 1);
    assert.equal(counts.upsertGradeRecord, 1);

    // Error on q2 only
    const items2 = makeItems();
    items2[1].questionDef.question = 'FAILQ';
    const res2 = await fetch(base + '/api/grade/paper', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folderKey: 'DIR_A', sourceFile: '卷2.jpg', sourceMtimeMs: 1, items: items2 }),
    });
    const lines2 = (await res2.text()).trim().split('\n').map((l) => JSON.parse(l));
    const completes2 = lines2.filter((l) => l.type === 'complete');
    assert.equal(completes2.length, 1);
    const comp = completes2[0];
    assert.equal(comp.results.length, 2);
    const errSlot = comp.results.find((r) => r.status === 'error');
    assert.ok(errSlot);
    assert.equal(errSlot.score, null);
    const errorCount = comp.results.filter((r) => r?.status === 'error' || r?.route === 'error').length;
    assert.ok(errorCount > 0);
    const boxOfErr = comp.summary.questions.find((q) => q.id === errSlot.id)?.box;
    assert.equal(boxOfErr.y, 0.5); // q2 box paired by input index
    assert.equal(counts.appendHistory, 2);
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('A06 worker finishing out of order still maps results and boxes by original input index', async () => {
  const items = [
    { questionDef: { id: 'q1', question: '1', maxScore: 3, box: { x: 0.1, y: 0.11, w: 0.8, h: 0.1 } }, image: png },
    { questionDef: { id: 'q2', question: '2', maxScore: 3, box: { x: 0.1, y: 0.77, w: 0.8, h: 0.1 } }, image: png },
  ];
  const cfg = {
    provider: { active: 'google', googleApiKey: 'k', googleModels: { decision: 'gemini-decision-1', review: 'gemini-4-hydrogen', carbon: 'gemini-4-carbon' } },
    grading: { mode: 'AUTO', threshold: 0.8, reviewThreshold: 0.8, concurrency: 2 },
  };
  const doneOrder = [];
  const fetcher = async (url, init) => {
    const text = JSON.parse(init.body)?.input?.[0]?.text || '';
    if (text.includes('SLOWQ1')) await new Promise((r) => setTimeout(r, 60));
    else await new Promise((r) => setTimeout(r, 5));
    return {
      ok: true,
      json: async () => ({
        answers: { grade: { type: 'choice', choice: 'score_2', confidence: 0.97, probabilities: PROBS_2 } },
      }),
    };
  };
  items[0].questionDef.question = 'SLOWQ1';
  items[1].questionDef.question = 'FASTQ2';
  const results = await gradePaperQuestions({
    items,
    config: cfg,
    fetcher,
    onProgress: (ev) => {
      if (ev.type === 'question_done') doneOrder.push(ev.result.id);
    },
  });
  assert.deepEqual(doneOrder, ['q2', 'q1']); // q2 truly finished first
  assert.ok(results.every((r) => Number.isFinite(r.score)));
  const bundle = buildPaperResultBundle({ items, results, meta: summaryMeta });
  assert.equal(bundle.ok, true);
  assert.equal(bundle.summary.questions[0].id, 'q1');
  assert.equal(bundle.summary.questions[0].box.y, 0.11);
  assert.equal(bundle.summary.questions[1].id, 'q2');
  assert.equal(bundle.summary.questions[1].box.y, 0.77); // q2 keeps its own box
});
