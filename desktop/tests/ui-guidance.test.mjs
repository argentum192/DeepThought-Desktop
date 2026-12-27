import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { buildExecutionPlan } from '../public/shared/execution-plan.js';
import { syncDailyPreset } from '../public/shared/strategy-presets.js';

const base = 'https://api.deepseek.com';
const deepseek = {
  active: base, customKeyBases: [base],
  customProfiles: [{ base, singleModel: true, models: { review: 'deepseek-flash' } }],
};
const google = {
  active: 'google', hasGoogleApiKey: true,
  googleModels: { decision: 'gemini-decision-1', review: 'sample-vision' },
};

function view() {
  const fields = {
    dailyPreset: { options: ['', 'quick', 'balanced', 'strict'].map(value => ({ value })) },
    dailyPresetHint: {}, dailyPresetAvailability: {},
    decisionMode: { value: 'fast' }, decisionThreshold: { value: '0.98' },
    visionStrategy: { value: 'adaptive' }, conflictPolicy: { value: 'human' },
  };
  const render = (provider, busy = false) => {
    const { daily, providerKind } = buildExecutionPlan(provider, {
      selectedDailyMode: fields.decisionMode.value,
      visionStrategy: fields.visionStrategy.value,
    });
    syncDailyPreset(id => fields[id], daily, busy, providerKind);
  };
  return { ...fields, quick: fields.dailyPreset.options[1], render };
}

test('逐空策略按实际可用模型解释灰色快速选项，不改原快判选择，切换模型后恢复', () => {
  const ui = view();
  ui.render(deepseek);
  assert.equal(ui.dailyPreset.disabled, false);
  assert.equal(ui.quick.disabled, true);
  assert.match(ui.quick.textContent, /需 Google 快判/);
  assert.equal(ui.dailyPresetAvailability.hidden, false);
  assert.match(ui.dailyPresetAvailability.textContent, /DeepSeek.*均衡.*严谨.*快速.*Google.*快判模型.*模型连接/);
  assert.equal(ui.dailyPreset.value, 'balanced');
  assert.match(ui.dailyPresetHint.textContent, /直接对照评分表/);
  ui.visionStrategy.value = 'transcribe-first';
  ui.render(deepseek);
  assert.equal(ui.dailyPreset.value, 'strict');
  assert.match(ui.dailyPresetHint.textContent, /先按原样读出.*再对照/);
  assert.equal(ui.decisionMode.value, 'fast');
  assert.equal(ui.decisionThreshold.value, '0.98');
  ui.render(google);
  assert.equal(ui.dailyPreset.value, 'quick');
  assert.equal(ui.quick.disabled, false);
  assert.equal(ui.quick.textContent, '快速 · 日常练习');
  assert.equal(ui.dailyPresetAvailability.hidden, true);
  assert.equal(ui.dailyPresetAvailability.textContent, '');
  assert.match(ui.dailyPresetHint.textContent, /不记录学生原文.*套印/);
  ui.render(google, true);
  assert.equal(ui.dailyPreset.disabled, true);
});

test('未配置模型、仅快判、无法独立复核三种情况分别提示下一步', () => {
  const ui = view();
  ui.render({ active: 'google', hasGoogleApiKey: false });
  assert.equal(ui.dailyPreset.disabled, true);
  assert.match(ui.dailyPresetHint.textContent, /模型连接/);
  assert.equal(ui.dailyPresetAvailability.hidden, true);
  ui.render({ ...google, googleModels: { decision: 'gemini-decision-1',
    review: 'gemini-decision-1', carbon: 'gemini-decision-2' } });
  assert.match(ui.dailyPresetAvailability.textContent, /只能快判.*复核模型/);
  ui.render({ ...google, googleModels: { decision: 'gemini-decision-1',
    review: 'gemini-decision-2', carbon: 'sample-vision' } });
  assert.match(ui.dailyPresetAvailability.textContent, /严谨.*复核模型/);
  ui.decisionMode.value = 'smart';
  ui.decisionThreshold.value = '0.99';
  ui.render(google);
  assert.match(ui.dailyPresetHint.textContent, /两次给分不同.*确认/);
  assert.equal(ui.dailyPresetAvailability.hidden, true);
});

test('切换到仅支持快判的配置时保留原选择，说明中只显示实际执行的模式', () => {
  const ui = view();
  ui.decisionMode.value = 'smart';
  const onlyFast = { ...google, googleModels: { decision: 'gemini-decision-1',
    review: 'gemini-decision-1', carbon: 'gemini-decision-2' } };
  ui.render(onlyFast);
  assert.equal(ui.decisionMode.value, 'smart');
  assert.equal(ui.dailyPreset.value, 'quick');
  assert.match(ui.dailyPresetHint.textContent, /快判不记录学生原文/);
  const { daily } = buildExecutionPlan(onlyFast, { selectedDailyMode: 'smart' });
  assert.match(daily.notice, /极速/);
  assert.doesNotMatch(daily.notice, /精细/);
});

test('新增操作说明通过可访问的文字关联到控件，不依赖鼠标悬停', async () => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]));
  for (const [, refs] of html.matchAll(/aria-describedby="([^"]+)"/g)) {
    for (const id of refs.split(/\s+/)) assert.ok(ids.has(id), '说明不存在 ' + id);
  }
  assert.match(html, /id="dailyPreset" aria-describedby="dailyPresetHint dailyPresetAvailability"/);
  assert.match(html, /<summary>怎样让程序找到每一空？<\/summary>/);
  assert.match(html, /<summary>双面扫描怎样排列文件？<\/summary>/);
  assert.match(html, /实际大小（100%）.*白纸/);
});
