import test from 'node:test';
import assert from 'node:assert/strict';
import {
  readBudget, questionRange, estimatePaperJobs, estimateDailyJobs, dailyReservation,
  createBudgetLedger, describeEstimate,
} from '../public/shared/batch-budget.js';
import { createPaperBudget } from '../public/app/paper-budget.js';
import { createDailyBudget } from '../public/daily/budget.js';
import { syncPaperPreset, dailyStrategies } from '../public/shared/strategy-presets.js';
import { createDefaultConfig } from '../lib/store/config.mjs';

function elements() {
  const all = new Map();
  return (id) => {
    if (!all.has(id)) all.set(id, Object.assign(new EventTarget(), { checked: false, value: '' }));
    return all.get(id);
  };
}

test('按执行能力核算主评、强制复核、终审与未知 AI 题数', () => {
  const plan = { paper: { allowReviewStage: true, allowCarbonStage: true } };
  const range = questionRange(plan);
  assert.deepEqual(range, { min: 1, max: 3 });
  assert.deepEqual(questionRange(plan, { compareAll: true, mode: 'MANUAL' }), { min: 2, max: 2 });
  assert.deepEqual(questionRange({ paper: {} }, { compareAll: true }), { min: 1, max: 1 });
  const job = { template: { questions: [{}, {}] } };
  const ready = estimatePaperJobs([job, job], range);
  assert.deepEqual(ready, { min: 4, max: 12, questions: 4, layouts: 0, pages: 2 });
  assert.match(describeEstimate(ready, readBudget({ rate: '0.05' })), /4–12.*¥0.2–¥0.6/);
  const unknown = estimatePaperJobs([job, { template: null }], range);
  assert.equal(unknown.max, null);
  assert.match(describeEstimate(unknown, readBudget()), /至少 3.*未计价.*1 页尚需切题/);
});

test('用整数微元计算预算，同时受金额与次数约束，非法输入不能变成不限', () => {
  assert.equal(readBudget().limit, Infinity);
  assert.equal(readBudget({ rate: '0.03', amount: '0.09' }).limit, 3);
  assert.equal(readBudget({ rate: '.1', amount: '0.30', calls: '2' }).limit, 2);
  assert.equal(readBudget({ rate: '1', amount: '0.3' }).limit, 0);
  for (const values of [{ calls: 0 }, { calls: -1 }, { calls: 1.2 }, { calls: '1e4' },
    { amount: 5 }, { rate: '0.0000001' }, { rate: Infinity }, { rate: 'NaN' }]) {
    assert.throws(() => readBudget(values));
  }
});

test('并发派发同步预扣，失败和低额度不退还已用次数，人工加额可以续批', async () => {
  const ledger = createBudgetLedger();
  const results = await Promise.allSettled([1,2,3,4].map(async () => {
    ledger.reserve(3, { limit: 8 });
    await Promise.resolve();
  }));
  assert.deepEqual(results.map(r => r.status), ['fulfilled','fulfilled','rejected','rejected']);
  assert.equal(results[2].reason.code, 'BUDGET_LIMIT');
  assert.equal(ledger.used, 6);
  assert.throws(() => ledger.reserve(1, { limit: 2 }), /预算不足/);
  ledger.reserve(3, { limit: 9 });
  assert.equal(ledger.used, 9);
  ledger.reset();
  assert.equal(ledger.used, 0);
});

test('整卷同窗预算对持续扫描和重试合并计数，切题后按实际题数补足', () => {
  const $ = elements();
  const config = createDefaultConfig();
  config.provider.googleApiKey = 'mock';
  const budget = createPaperBudget({ state: { config }, getElement: $ });
  const job = { template: null };
  const plan = { jobs: [job] };
  $('paperBudgetAmount').value = '0.20';
  assert.equal(budget.start(plan), false);
  $('paperBudgetRate').value = '0.20';
  assert.equal(budget.start(plan, { continuous: true }), true);
  budget.beforePage(job);
  budget.preview(plan, { continuous: true });
  assert.match($('paperBudgetRemaining').textContent, /已预留 1 次.*剩余 0.*扫描/);
  assert.throws(() => budget.beforeDetectedPage([{}]), { code: 'BUDGET_LIMIT' });
  assert.throws(() => budget.beforePage(job), { code: 'BUDGET_LIMIT' });
  $('paperBudgetAmount').value = '1.00';
  assert.ok(budget.beforeDetectedPage([{}]));
  budget.reset();
  assert.equal($('paperBudgetRate').disabled, false);
  budget.dispose();
});

test('逐空精细、极速、智能及跨卷复核分别估算，待复核组在无未评页时仍可占用预算', () => {
  const pages = [{ side: 'front' }, { side: 'back' }];
  const plans = { front: { boxes: new Map([['q1', {}], ['q2', {}]]) } };
  assert.deepEqual(estimateDailyJobs(pages, 'detail', plans, 12), { pages: 2, min: 2, max: 2 });
  assert.deepEqual(estimateDailyJobs(pages, 'fast'), { pages: 2, min: 2, max: 2 });
  assert.deepEqual(estimateDailyJobs(pages, 'smart', plans, 4), { pages: 2, min: 3, max: 9 });
  assert.deepEqual(estimateDailyJobs([], 'smart', {}, 4), { pages: 0, min: 1, max: 4 });
  assert.equal(dailyReservation('/api/daily/decide', { mode: 'smart' }), 2);
  assert.equal(dailyReservation('/api/daily/decide', { mode: 'smart', deferReview: true }), 1);
  assert.equal(dailyReservation('/api/daily/review-crops', {}), 1);
});

test('逐空多次继续不重置额度，耗尽时不提交，跨目录重置', () => {
  const $ = elements();
  const daily = createDailyBudget({ $, bind() {} });
  const options = { folder: '1', pages: [{}], records: new Map(), mode: 'detail', busy: false, queued: 0 };
  $('dailyBudgetCalls').value = '1';
  let sent = 0;
  const submit = () => ++sent;
  daily.update(options);
  daily.guard(submit)('/api/daily/grade', {});
  daily.update(options);
  assert.throws(() => daily.guard(submit)('/api/daily/grade', {}), /预算不足/);
  assert.equal(sent, 1);
  daily.update({ ...options, folder: '2' });
  daily.guard(submit)('/api/daily/grade', {});
  assert.equal(sent, 2);
  daily.dispose();
});

test('策略只影响相关选项。单模型保留无效字段，改动后转自定义', () => {
  const $ = elements();
  $('cfgConcurrency').value = '2';
  syncPaperPreset($, 'strict');
  assert.equal($('cfgMode').value, 'MANUAL');
  assert.ok($('cfgCompareAll').checked && $('cfgPolicyPause').checked);
  syncPaperPreset($, 'quick');
  assert.equal($('cfgThreshold').value, 0.75);
  assert.equal($('cfgPolicyPause').checked, false);
  syncPaperPreset($, 'balanced');
  assert.equal($('cfgPolicyPause').checked, true);
  assert.equal($('cfgPolicyPreset').value, 'balanced');
  $('cfgReviewThreshold').value = 0.88;
  syncPaperPreset($);
  assert.equal($('cfgPolicyPreset').value, '');
  for (const id of ['cfgMode','cfgCompareAll','cfgThreshold']) $(id).disabled = true;
  syncPaperPreset($, 'strict');
  assert.equal($('cfgCompareAll').checked, false);
  assert.equal($('cfgMode').value, 'AUTO');
  assert.equal($('cfgConcurrency').value, '2');
  assert.match($('cfgPresetHint').textContent, /没有独立复核/);
  const native = dailyStrategies({ allowedModes: ['detail', 'fast', 'smart'] });
  assert.deepEqual(native.strict, { decisionMode: 'smart', decisionThreshold: 0.99, conflictPolicy: 'human' });
  const single = dailyStrategies({ allowedModes: ['detail'], visionStrategy: 'adaptive' });
  assert.equal(single.quick, undefined);
  assert.equal(single.strict.visionStrategy, 'transcribe-first');
});
