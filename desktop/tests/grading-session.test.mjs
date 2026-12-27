import test from 'node:test';
import assert from 'node:assert/strict';
import { createGradingSession } from '../public/grading/session.js';
import { ScoreOverlay, buildScoreOptions } from '../public/overlay.js';

function inputItems() {
  return [
    { questionDef: { id: 'q1', question: '1', maxScore: 2, box: { x: 0, y: 0, w: 1, h: 0.3 } }, image: 'data:image/png;base64,A' },
    { questionDef: { id: 'q2', question: '2', maxScore: 3, box: { x: 0, y: 0.35, w: 1, h: 0.3 } }, image: 'data:image/png;base64,B' },
    { questionDef: { id: 'q3', question: '3', maxScore: 5, box: { x: 0, y: 0.7, w: 1, h: 0.2 } }, image: 'data:image/png;base64,C' },
  ];
}

test('旧模板满分不能整除步长时不产生超分按钮，越界改分不触发保存', () => {
  assert.deepEqual(buildScoreOptions(3, 2), [0, 2, 3]);
  assert.deepEqual(buildScoreOptions(0.5, 1), [0, 0.5]);
  assert.deepEqual(buildScoreOptions(2, 0.5), [0, 0.5, 1, 1.5, 2]);
  const overrides = [];
  const overlay = new ScoreOverlay({
    layerEl: null,
    popoverEl: null,
    storage: null,
    onOverrideScore: (id, score) => overrides.push([id, score]),
  });
  overlay.setQuestions(inputItems());
  overlay.setManualScore('q2', 0);
  for (const score of [-1, 4, NaN, Infinity]) overlay.setManualScore('q2', score);
  assert.deepEqual(overrides, [['q2', 0]]);
  assert.equal(overlay.items[1].manualScore, 0);
});

test('B04.1 session data methods update rows and computeTotals delegates shared semantics', () => {
  const session = createGradingSession();
  session.setQuestions(inputItems());
  assert.equal(session.getRows().length, 3);
  assert.equal(session.getQuestions()[0].id, 'q1');
  assert.equal(session.getSourceItems()[0].image, 'data:image/png;base64,A');

  session.updateStage('q1', '快判中…', 'decision');
  assert.equal(session.getRows()[0].state, 'grading');
  assert.equal(session.getRows()[0].stageText, '快判中…');

  session.setResult('q1', { score: 2, status: 'scored' });
  session.setResult('q2', { score: 1.5, status: 'scored' });
  session.setResult('q3', { score: null, status: 'needs_review' });
  session.setManualScore('q1', 0);
  assert.equal(session.getRows()[0].manualScore, 0);

  const t = session.computeTotals();
  assert.equal(t.earned, 1.5);
  assert.equal(t.max, 10);
  assert.equal(t.doneCount, 3);
  assert.equal(t.manualCount, 1);

  const snap = session.snapshot();
  snap.rows[0].manualScore = 99;
  assert.equal(session.getRows()[0].manualScore, 0, 'snapshot is detached from live state');
});

test('B04.1 ScoreOverlay delegates setQuestions/updateStage/setResult/setManualScore and exposes read-only items', () => {
  const overlay = new ScoreOverlay({ layerEl: null, popoverEl: null, storage: null });
  const overrides = [];
  overlay.onOverrideScore = (id, m) => overrides.push([id, m]);

  overlay.setQuestions(inputItems());
  assert.equal(overlay.items.length, 3);
  assert.throws(() => {
    overlay.items = [];
  }, TypeError, 'ScoreOverlay.items has no setter');

  overlay.updateStage('q1', '复核中', 'review');
  assert.equal(overlay.items[0].activeStage, 'review');
  overlay.setResult('q1', { score: 2, status: 'scored' });
  assert.equal(overlay.items[0].result.score, 2);
  overlay.setManualScore('q1', 0.5);
  assert.equal(overlay.items[0].manualScore, 0.5);
  assert.deepEqual(overrides, [['q1', 0.5]]);
  assert.equal(overlay.computeTotals().earned, 0.5);
});

test('B04.1 batch restore renders exactly once and never triggers save/override callbacks', () => {
  const session = createGradingSession();
  const overrides = [];
  let renders = 0;
  const overlay = new ScoreOverlay({
    layerEl: null,
    popoverEl: null,
    storage: null,
    session,
    onOverrideScore: (...args) => overrides.push(args),
  });
  const originalRender = overlay.render.bind(overlay);
  overlay.render = () => {
    renders += 1;
    return originalRender();
  };

  overlay.restoreBatch({
    items: inputItems(),
    resultsById: {
      q1: { id: 'q1', score: 2, status: 'scored', route: 'decision' },
      q2: { id: 'q2', score: 1.5, status: 'scored', route: 'review' },
      q3: { id: 'q3', score: null, status: 'needs_review', route: 'carbon' },
    },
    manualScoresById: { q1: 0 },
    paperMeta: { templateName: '恢复模板', sourceFile: '卷A.jpg', totalMs: 1200 },
  });

  assert.equal(renders, 1, 'batch restore performs a single render pass');
  assert.deepEqual(overrides, [], 'restoring manual score never fires onOverrideScore / save');
  assert.equal(overlay.paperMeta.templateName, '恢复模板');
  assert.equal(overlay.paperMeta.totalMs, 1200);
  assert.equal(overlay.items[0].manualScore, 0);
  assert.equal(overlay.items[0].result.score, 2);
  assert.equal(overlay.items[2].state, 'done');
  const t = overlay.computeTotals();
  assert.equal(t.earned, 1.5);
  assert.equal(t.manualCount, 1);
  assert.equal(t.unresolved, 1);

  // Subsequent user manual edit still renders and fires exactly once.
  overlay.setManualScore('q2', 1);
  assert.equal(renders, 2);
  assert.equal(overrides.length, 1);
});
