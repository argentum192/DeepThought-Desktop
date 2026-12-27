import test from 'node:test';
import assert from 'node:assert/strict';
import {
  round1,
  effectiveScore,
  scoreTone,
  computeRuntimeTotals,
  computeRecordTotals,
} from '../public/shared/scores.js';
import { buildMergedScoreReport } from '../lib/score-export.mjs';

function runtimeItems({ manualFirst = true, thirdDone = true } = {}) {
  return [
    {
      id: 'q1',
      state: 'done',
      questionDef: { id: 'q1', maxScore: 2 },
      result: { score: 2, status: 'scored' },
      manualScore: manualFirst ? 0 : null,
    },
    {
      id: 'q2',
      state: 'done',
      questionDef: { id: 'q2', maxScore: 3 },
      result: { score: 1.5, status: 'scored' },
      manualScore: null,
    },
    {
      id: 'q3',
      state: thirdDone ? 'done' : 'grading',
      questionDef: { id: 'q3', maxScore: 5 },
      result: thirdDone ? { score: null, status: 'needs_review' } : null,
      manualScore: null,
    },
  ];
}

test('B01 effectiveScore and round1 share manual-first semantics and half-point rounding', () => {
  assert.equal(effectiveScore({ score: 2, manualScore: 0 }), 0, 'manual 0 is valid');
  assert.equal(effectiveScore({ score: 1.5, manualScore: null }), 1.5);
  assert.equal(effectiveScore({ score: null, manualScore: null }), null);
  assert.equal(round1(1.5), 1.5);
  assert.equal(round1(0.1 + 0.2), 0.3);
  assert.equal(round1(2.25), 2.3);
});

test('B01 pending is not unresolved: explicit done/maxScore/status drive tone and runtime totals', () => {
  assert.equal(
    scoreTone({ done: false, maxScore: 5, status: 'pending', score: null, manualScore: null }),
    'pending',
  );
  assert.equal(
    scoreTone({ done: true, maxScore: 5, status: 'needs_review', score: null, manualScore: null }),
    'warn',
  );

  const completed = computeRuntimeTotals(runtimeItems({ manualFirst: true, thirdDone: true }));
  assert.equal(completed.earned, 1.5);
  assert.equal(completed.max, 10);
  assert.equal(completed.rate, null, 'unresolved scores have no final rate');
  assert.equal(completed.manualCount, 1);
  assert.equal(completed.unresolved, 1);
  assert.equal(completed.doneCount, 3);

  const withoutManual = computeRuntimeTotals(runtimeItems({ manualFirst: false, thirdDone: true }));
  assert.equal(withoutManual.earned, 3.5);
  assert.equal(withoutManual.rate, null);

  const thirdPending = computeRuntimeTotals(runtimeItems({ manualFirst: true, thirdDone: false }));
  assert.equal(thirdPending.doneCount, 2);
  assert.equal(thirdPending.unresolved, 0);
  assert.equal(thirdPending.rate, null);
});

test('B01 record adapter matches runtime numeric contract and handles explicit pending slots', () => {
  const allDoneQuestions = [
    { id: 'q1', maxScore: 2, score: 2, manualScore: 0, status: 'scored' },
    { id: 'q2', maxScore: 3, score: 1.5, manualScore: null, status: 'scored' },
    { id: 'q3', maxScore: 5, score: null, manualScore: null, status: 'needs_review' },
  ];
  const recTotals = computeRecordTotals({ questions: allDoneQuestions });
  assert.deepEqual(recTotals, {
    earned: 1.5,
    max: 10,
    rate: null,
    totalCount: 3,
    doneCount: 3,
    unresolved: 1,
    fullCount: 0,
    partialCount: 1,
    zeroCount: 1,
    manualCount: 1,
  });

  const partial = computeRecordTotals([
    allDoneQuestions[0],
    allDoneQuestions[1],
    { id: 'q3', maxScore: 5, score: null, manualScore: null, done: false, status: 'pending' },
  ]);
  assert.equal(partial.doneCount, 2);
  assert.equal(partial.unresolved, 0);
  assert.equal(partial.rate, null);
  allDoneQuestions[2].manualScore = 0;
  assert.equal(computeRecordTotals(allDoneQuestions).rate, 15, 'manual zero completes grading');
});

test('B01 report layer keeps its own pairing/average rules while sharing effective score and round1', () => {
  const report = buildMergedScoreReport({
    files: [{ name: '卷1.jpg', mtimeMs: 100 }],
    firstSide: 'front',
    gradeRecords: {
      '卷1.jpg': {
        fileName: '卷1.jpg',
        mtimeMs: 100,
        templateId: 't1',
        questions: [{ id: 'q1', question: '1', maxScore: 2, score: 2, manualScore: 0 }],
      },
    },
    templates: [{ id: 't1', name: '模板', questions: [{ id: 'q1', question: '1', maxScore: 2 }] }],
  });
  assert.equal(report.papers.length, 1);
  assert.equal(report.papers[0].totalScore, 0, 'report still prefers manual 0 via shared effectiveScore');
  assert.equal(report.stats.avgTotal, null, 'missing back page excluded from final statistics');
});
