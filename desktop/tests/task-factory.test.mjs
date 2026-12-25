import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildScoreLevels,
  buildTaskForQuestion,
  listBuiltinTaskPacks,
} from '../lib/task-factory.mjs';
import { TASK as CHEMISTRY_18_4_TASK } from '../engine/task-packs/chemistry-18-4/index.js';
import { classIds, pointsFor } from '../engine/domain/task-spec.js';

test('reuses built-in chemistry-18-4 task pack directly when bound', () => {
  const task = buildTaskForQuestion({
    question: '18(4)',
    maxScore: 3,
    scoreStep: 1,
    taskPackId: 'chemistry-18-4',
    rubric: 'ignored when built-in matches scale',
  });
  assert.equal(task, CHEMISTRY_18_4_TASK);
  assert.equal(listBuiltinTaskPacks()[0].id, 'chemistry-18-4');
});

test('dynamically builds valid task spec for arbitrary integer and half-point questions', () => {
  const halfStep = buildTaskForQuestion({
    question: '19(1)',
    maxScore: 2,
    scoreStep: 0.5,
    rubric: '按步骤给分，每步 0.5 分。',
    scoringPoints: [{ label: '写出公式' }, { label: '代入计算' }],
  });
  assert.deepEqual(classIds(halfStep), [
    'score_0',
    'score_0_5',
    'score_1',
    'score_1_5',
    'score_2',
    'review',
  ]);
  assert.equal(pointsFor(halfStep, 'score_1_5'), 1.5);
  assert.equal(pointsFor(halfStep, 'review'), null);
  assert.equal(halfStep.scoringPoints.length, 2);
  assert.equal(halfStep.zeroException({ zeroBasis: 'blank', transcription: '' }), '白卷');
  assert.equal(halfStep.zeroException({ zeroBasis: 'other', transcription: 'x' }), null);
});

test('rejects invalid score scales cleanly', () => {
  assert.throws(() => buildScoreLevels(0, 1), /满分/);
  assert.throws(() => buildScoreLevels(3, 2), /整除/);
  assert.throws(() => buildScoreLevels(20, 0.5), /超过 30 档/);
});
