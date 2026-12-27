import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../lib/store.mjs';
import {
  buildGradeRecordFromOverlay,
  buildRestorePlan,
} from '../public/grading/record-codec.js';
import { computeRecordTotals } from '../public/shared/scores.js';

function sampleOverlayItems() {
  return [
    {
      id: 'q1',
      questionDef: { id: 'q1', question: '1', title: '选择', maxScore: 2, scoreStep: 0.5, box: { x: 0.1, y: 0.1, w: 0.8, h: 0.1 } },
      box: { x: 0.1, y: 0.1, w: 0.8, h: 0.1 },
      image: 'data:image/png;base64,CROP_SECRET_IMAGE_SHOULD_NOT_PERSIST',
      cropPng: 'data:image/png;base64,CROP_TOO',
      result: { score: 2, status: 'scored', shortReason: '对', fullReason: '正确', transcription: 'A', route: 'decision', pointComparison: { summary: '1/1' } },
      manualScore: 0,
    },
    {
      id: 'q2',
      questionDef: { id: 'q2', question: '2', title: '', maxScore: 3, scoreStep: 1, box: { x: 0.1, y: 0.3, w: 0.8, h: 0.2 } },
      box: { x: 0.1, y: 0.3, w: 0.8, h: 0.2 },
      image: 'data:image/png;base64,SECOND_CROP',
      result: { score: 1.5, status: 'scored', shortReason: '半对', fullReason: '部分正确', transcription: 'B', route: 'review' },
      manualScore: null,
    },
    {
      id: 'q3',
      questionDef: { id: 'q3', question: '3', maxScore: 5, scoreStep: 1, box: { x: 0.1, y: 0.6, w: 0.8, h: 0.3 } },
      box: { x: 0.1, y: 0.6, w: 0.8, h: 0.3 },
      result: null,
      manualScore: null,
    },
  ];
}

test('B01 buildGradeRecordFromOverlay preserves required fields and never writes crops or keys', () => {
  const rec = buildGradeRecordFromOverlay({
    fileName: '卷A.jpg',
    sourceKind: 'folder',
    mtimeMs: 123456,
    pageSide: 'front',
    template: { id: 'tpl-1', name: '正面模板' },
    paperMeta: { templateName: '正面模板', totalMs: 2500 },
    items: sampleOverlayItems(),
  });
  assert.equal(rec.fileName, '卷A.jpg');
  assert.equal(rec.mtimeMs, 123456);
  assert.equal(rec.pageSide, 'front');
  assert.equal(rec.templateId, 'tpl-1');
  assert.equal(rec.questions.length, 3);
  assert.equal(rec.questions[0].manualScore, 0);
  assert.equal(rec.questions[0].pointSummary, '1/1');
  const text = JSON.stringify(rec);
  assert.ok(!text.includes('CROP'), 'crop image data URLs must not be written into grade JSON');
  assert.ok(!text.includes('base64'));
  assert.equal('image' in rec.questions[0], false);
  assert.equal('cropPng' in rec.questions[0], false);

  assert.equal(buildGradeRecordFromOverlay({ fileName: '', items: sampleOverlayItems() }), null);
  assert.equal(buildGradeRecordFromOverlay({ fileName: 'a.jpg', sourceKind: 'none', items: sampleOverlayItems() }), null);
  assert.equal(buildGradeRecordFromOverlay({ fileName: 'a.jpg', sourceKind: 'folder', items: [] }), null);
});

test('恢复重复题号预留精确 ID，只按顺序使用剩余细则，每题至多匹配一次', () => {
  const template = {
    id: 't',
    questions: ['a', 'b', 'c'].map((id, index) => ({
      id,
      question: '1',
      rubric: '规则' + id,
      taskPackId: 'pack-' + id,
      scoringPoints: [{ id }],
      box: { x: 0, y: index * 0.2, w: 0.9, h: 0.1 },
    })),
  };
  const record = {
    templateId: 't',
    questions: [
      { id: 'old', question: '1', score: 1 },
      { id: 'b', question: '1', score: 2 },
      { id: 'a', question: '1', score: 3, manualScore: 0 },
      { question: '1', score: 0 },
    ],
  };
  const restore = () => buildRestorePlan({ fromPersistedRecord: true, record }, { templates: [template] });
  const plan = restore();
  assert.deepEqual(
    plan.items.map((i) => i.questionDef.rubric),
    ['规则c', '规则b', '规则a', ''],
  );
  assert.equal(plan.questions[1].taskPackId, 'pack-b');
  assert.equal(plan.questions[1].scoringPoints[0].id, 'b');
  assert.equal(plan.questions[1].box.y, 0.2);
  assert.equal(plan.manualScoresById.a, 0);
  record.questions = [
    { question: '1', score: 3 },
    { question: '1', score: 1 },
  ];
  const legacy = restore();
  assert.deepEqual(
    legacy.questions.map((q) => q.rubric),
    ['规则a', '规则b'],
  );
  assert.equal(legacy.resultsById.a.score, 3);
  assert.equal(legacy.resultsById.b.score, 1);
});

test('B01 persist -> actual store sanitize -> restore plan matches stored values and template fallback boxes', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pg-b01-codec-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const store = createStore({ dataDir });
  const raw = buildGradeRecordFromOverlay({
    fileName: '卷A.jpg',
    sourceKind: 'folder',
    mtimeMs: 123456.7,
    pageSide: 'front',
    template: { id: 'tpl-1', name: '正面模板' },
    paperMeta: { templateName: '正面模板', totalMs: 2500 },
    items: sampleOverlayItems(),
  });
  await store.upsertGradeRecord('C:\\Scans\\A', raw);
  const loadedMap = await store.loadGradeRecords('C:\\Scans\\A');
  const rec = loadedMap['卷A.jpg'];
  assert.ok(rec, 'store roundtrip record exists');
  assert.equal(rec.mtimeMs, 123457, 'store rounds mtimeMs');

  const tpl = {
    id: 'tpl-1',
    name: '正面模板',
    questions: [
      { id: 'q1', question: '1', title: '选择T', maxScore: 2, scoreStep: 0.5, taskPackId: 'pack-a', rubric: '细则1', scoringPoints: [{ id: 'p1', label: '点' }], box: { x: 0.2, y: 0.2, w: 0.5, h: 0.1 } },
      { id: 'q2', question: '2', title: '填空2', maxScore: 3, scoreStep: 1, box: { x: 0.2, y: 0.4, w: 0.5, h: 0.1 } },
    ],
  };

  delete rec.questions[2].box; // simulate legacy persisted record missing box for q3
  const cropCalls = [];
  const plan = buildRestorePlan(
    { fromPersistedRecord: true, record: rec, templateName: rec.templateName, totalMs: rec.totalMs },
    {
      templates: [tpl],
      paperCanvas: { width: 1000, height: 1400 },
      cropPadding: 0.012,
      cropImage: (canvas, box, opts) => {
        cropCalls.push({ canvasW: canvas.width, box, opts });
        return `data:image/png;base64,crop-${box.y}`;
      },
    },
  );
  assert.equal(cropCalls.length, 3);
  assert.equal(cropCalls[0].opts.maxSide, 1600);
  assert.equal(cropCalls[0].opts.padding, 0.012);
  assert.equal(plan.questions.length, 3);
  assert.deepEqual(plan.questions[1].box, rec.questions[1].box);
  assert.equal(plan.questions[2].box.y, 0.2, 'missing box falls back to template/fallback box');
  assert.equal(plan.items.length, 3);
  assert.equal(plan.resultsById.q3.status, 'needs_review');
  assert.equal(plan.manualScoresById.q1, 0);
  assert.equal('q2' in plan.manualScoresById, false);
  assert.equal(plan.resultsById.q2.score, 1.5);

  const totals = computeRecordTotals(rec);
  assert.equal(totals.earned, 1.5);
  assert.equal(totals.max, 10);
  assert.equal(totals.manualCount, 1);

  // Memory cache branch keeps items and manual score maps without recropping.
  const memPlan = buildRestorePlan({
    questions: [{ id: 'q9', question: '9', maxScore: 4, box: { x: 0, y: 0, w: 1, h: 0.2 } }],
    items: [{ questionDef: { id: 'q9' }, image: 'data:image/png;base64,MEM' }],
    resultsById: { q9: { score: 4 } },
    manualScoresById: { q9: 0 },
    templateName: '缓存模板',
  });
  assert.equal(memPlan.items[0].image, 'data:image/png;base64,MEM');
  assert.equal(memPlan.manualScoresById.q9, 0);
  assert.equal(cropCalls.length, 3, 'memory cache restore does not call cropImage');
});
