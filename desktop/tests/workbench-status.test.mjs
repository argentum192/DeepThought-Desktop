import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveQueueViewModel } from '../public/queue/selectors.js';
import { computeTotalsFromQuestions } from '../public/grading/commit.js';
import { createGradingController } from '../public/grading/controller.js';
import { formatBaseStatus } from '../public/grading/auto-next.js';
import { evaluateAutoNext } from '../public/auto-switch.js';
import { openNextPending, bindWorkbenchControls } from '../public/app/workbench-controls.js';
import { createDefaultConfig, mergeConfig } from '../lib/store/config.mjs';

const queue = ['a', 'b', 'c', 'd'].map((key, i) => ({
  key, name: key + '.png', side: i % 2 ? 'back' : 'front', paperNumber: 1 + Math.floor(i / 2),
}));
const score = (manualScore) => computeTotalsFromQuestions([{ maxScore: 3, score: null, manualScore }]);
const getCached = ({ key }) => key === 'c' ? null : { totals: score(key === 'a' ? 0 : null) };

test('整卷已评包含待核，0 分已定分，双面待核筛选保留物理配对并定位命中面', () => {
  const model = deriveQueueViewModel({ queue, getCached, filter: 'pending' });
  assert.deepEqual([model.gradedCount, model.pendingCount, model.finalizedCount, model.ungradedCount], [3, 2, 1, 1]);
  assert.deepEqual(model.groups.map(g => g.firstMatch.key), ['b', 'd']);
  assert.deepEqual(model.groups[1].members.map(p => p.key), ['c', 'd']);
  for (const [filter, keys] of Object.entries({
    pending: 'bd', graded: 'abd', finalized: 'a', ungraded: 'c',
  })) {
    assert.equal(deriveQueueViewModel({ queue, getCached, filter }).visible.map(p => p.key).join(''), keys);
  }
  assert.equal(score(0).rate, 0);
  assert.equal(score(null).rate, null);
  assert.doesNotMatch(formatBaseStatus(score(null)), /0 分|%|完成/);
  assert.match(formatBaseStatus({ ...score(null), earned: 1, doneCount: 2 }), /已得 1 分.*1 题待核/);
  const done = evaluateAutoNext({ enabled: true, completedNormally: true, queueLength: 3, pendingPages: 2 });
  assert.match(done.message, /2 页待核/);
  assert.doesNotMatch(done.message, /定分完成/);
});

test('下一处待核跨页回绕，保留筛选偏好，不触发自动评分，也不跳转过期页面', async () => {
  const state = { activeFileKey: 'b', stageMode: 'graded', view: 'grade', detailPaneCollapsed: true };
  const shown = [];
  const deps = {
    state, getActiveQueueFiles: () => queue, getCachedEntryForQueueItem: getCached,
    getQueueController: () => ({
      async open(page, opts) {
        assert.deepEqual(opts, { autoGrade: false });
        state.activeFileKey = page.key;
        return true;
      },
    }),
    scoreOverlay: {
      items: [{ questionDef: { id: 'q1' } }], questionTone: () => 'warn',
      setFilter(f, opts) {
        assert.equal(f, 'unresolved');
        assert.deepEqual(opts, { persist: false, notify: false });
      },
      selectQuestion(id) { shown.push(state.activeFileKey + id); },
    },
    syncDetailPaneUi() {}, cancelAutoNext() {}, setStatus() {},
  };
  await openNextPending(deps);
  assert.equal(state.detailPaneCollapsed, false);
  await openNextPending(deps);
  state.gradingBusy = true;
  await openNextPending(deps);
  state.gradingBusy = false;
  deps.getQueueController = () => ({ open: async () => false });
  await openNextPending(deps);
  assert.deepEqual(shown, ['dq1', 'bq1']);
});

test('重新载入后清空模板选择再人工定分保留原题框对应的模板和面次', () => {
  const controller = createGradingController({
    writer: {}, session: { getRows: () => [{ id: '1', questionDef: { maxScore: 3 }, manualScore: 0 }] },
    overlay: { paperMeta: { sourceFile: 'a.png', templateId: 'demo', templateName: '演示', pageSide: 'back' } },
    getPageSnapshot: () => ({ activeFileName: 'a.png', sourceKind: 'folder' }),
    getTemplate: () => null,
    getActiveScanMeta: () => ({ matchedSide: 'front', matchedTemplateId: 'other' }),
  });
  const record = controller.buildGradeRecord();
  assert.deepEqual([record.templateId, record.templateName, record.pageSide, record.questions[0].manualScore],
    ['demo', '演示', 'back', 0]);
});

test('新配置遇待核暂停，保留显式偏好，窄屏跟随视口直到手动切换列表', () => {
  const { scanner } = createDefaultConfig();
  assert.equal(scanner.autoNextPauseOnUnresolved, true);
  assert.equal(scanner.autoNextAfterGrade, false);
  assert.equal(scanner.autoGradeOnOpen, false);
  assert.equal(mergeConfig({ scanner: { autoNextPauseOnUnresolved: false } }).scanner.autoNextPauseOnUnresolved, false);
  const mq = Object.assign(new EventTarget(), { matches: true });
  const state = {};
  const dispose = bindWorkbenchControls({ state, getElement: () => null, syncQueuePaneUi() {} }, { matchMedia: () => mq });
  assert.equal(state.queueCollapsed, true);
  mq.matches = false;
  mq.dispatchEvent(new Event('change'));
  assert.equal(state.queueCollapsed, false);
  state.queuePaneUserSet = true;
  mq.matches = true;
  mq.dispatchEvent(new Event('change'));
  assert.equal(state.queueCollapsed, false);
  dispose();
});
