// Presets are shortcuts for real, editable controls. Do not persist a name
// that could become untrue after a manual edit or a change of provider.
export const PAPER_PRESETS = {
  quick: { mode: 'AUTO', threshold: 0.75, reviewThreshold: 0.8,
    pointComparisonEnabled: false, compareAll: false, pause: false },
  balanced: { mode: 'AUTO', threshold: 0.8, reviewThreshold: 0.8,
    pointComparisonEnabled: true, compareAll: false, pause: true },
  strict: { mode: 'MANUAL', threshold: 0.9, reviewThreshold: 0.9,
    pointComparisonEnabled: true, compareAll: true, pause: true },
};

const paperFields = {
  mode: 'cfgMode', threshold: 'cfgThreshold', reviewThreshold: 'cfgReviewThreshold',
  pointComparisonEnabled: 'cfgPointComparison', compareAll: 'cfgCompareAll', pause: 'cfgPolicyPause',
};

export function syncPaperPreset($, selected) {
  if (!$('cfgPolicyPreset')) return;
  const match = {};
  for (const [key, id] of Object.entries(paperFields)) {
    const field = $(id);
    if (!field || field.disabled) continue;
    const property = typeof PAPER_PRESETS.balanced[key] === 'boolean' ? 'checked' : 'value';
    if (Object.hasOwn(PAPER_PRESETS, selected)) field[property] = PAPER_PRESETS[selected][key];
    match[key] = field[property];
  }
  const current = Object.keys(PAPER_PRESETS).find(name =>
    Object.entries(match).every(([key, value]) => String(PAPER_PRESETS[name][key]) === String(value)));
  $('cfgPolicyPreset').value = current || '';
  const descriptions = {
    quick: $('cfgThreshold')?.disabled
      ? '每题直接给分，省去逐项核对。遇到拿不准的题也继续批，最后集中看。'
      : '快判门槛调到 0.75，省去逐项核对。建议先试批一份，再继续。',
    balanced: '逐项核对得分点。遇到需要你定分的题，暂停自动切页和连批。',
    strict: $('cfgCompareAll')?.disabled
      ? '当前没有独立复核。对给分把握的要求更高，遇到疑问会停下来等你确认。'
      : '每题都交给第二个模型复核。两次给分不同，由你确认。',
  };
  const hint = $('cfgPresetHint');
  if (hint) hint.textContent = (descriptions[current] || '按下方的设置批阅。') +
    '保存后只影响之后批阅的试卷。';
}

// Respect independent per-folder daily preferences, including single-model
// vision plans. Only set a mode the active plan can actually execute.
export function dailyStrategies(daily) {
  const modes = daily.allowedModes ?? [];
  const options = {};
  if (modes.includes('fast')) {
    options.quick = { decisionMode: 'fast', decisionThreshold: 0.98 };
  }
  if (modes.includes('detail')) {
    options.balanced = { decisionMode: 'detail', ...(daily.visionStrategy ? { visionStrategy: 'adaptive' } : {}) };
  }
  if (modes.includes('smart')) {
    options.strict = { decisionMode: 'smart', decisionThreshold: 0.99, conflictPolicy: 'human' };
  } else if (daily.visionStrategy) {
    options.strict = { decisionMode: 'detail', visionStrategy: 'transcribe-first' };
  }
  return options;
}

// The hidden mode selector can still hold a previous provider's preference.
// Explain what will run now without overwriting that saved choice.
function dailyPresetHelp(daily, options, current, providerKind) {
  if (!daily.available) return ['请先在「模型连接」中设置可用的模型。', ''];
  let availability = '';
  if (!options.quick) {
    const source = providerKind === 'deepseek' ? 'DeepSeek 可选「均衡」或「严谨」。' : '';
    availability = source + '「快速」需要 Google 的快判模型，可在「模型连接」中设置。';
  } else if (!options.balanced) {
    availability = '当前只能快判。配好能看图的复核模型后，才可选「均衡」或「严谨」。';
  } else if (!options.strict) {
    availability = '「严谨」需要能看图的独立复核模型。可在「模型连接」里设置。';
  }
  const descriptions = {
    quick: '先给出分数，拿不准的空留给你。快判不记录学生原文，套印前需要另设落笔位置。',
    balanced: daily.visionStrategy
      ? '按卷面分区，直接对照评分表给分。每页批阅一次。'
      : '逐空读出学生的答案并给分，同时标出勾叉位置。',
    strict: daily.visionStrategy
      ? '先按原样读出学生的答案，再对照评分表给分。每页仍只批一次，可能稍慢。'
      : '先快判，把握不足的空再复核。两次给分不同，由你确认。',
  };
  return [descriptions[current] || '已按下方的选项单独调整，选一个策略即可恢复推荐设置。', availability];
}

export function syncDailyPreset($, daily, busy, providerKind) {
  const select = $('dailyPreset');
  if (!select?.options) return;
  const options = dailyStrategies(daily);
  select.disabled = busy || !daily.available;
  for (const opt of select.options) {
    if (!opt.value) continue;
    opt.disabled = !Object.hasOwn(options, opt.value);
    if (opt.value === 'quick') {
      const label = opt.disabled && daily.available ? '快速 · 需 Google 快判' : '快速 · 日常练习';
      if (opt.textContent !== label) opt.textContent = label;
    }
  }
  const current = Object.keys(options).find(name =>
    Object.entries(options[name]).every(([id, value]) => {
      const shown = id === 'decisionMode' ? daily.effectiveMode ?? $(id)?.value : $(id)?.value;
      return String(shown) === String(value);
    }));
  select.value = current || '';
  const [description, reason] = dailyPresetHelp(daily, options, current, providerKind);
  const hint = $('dailyPresetHint');
  if (hint && hint.textContent !== description) hint.textContent = description;
  const availability = $('dailyPresetAvailability');
  if (availability) {
    availability.hidden = !reason;
    if (availability.textContent !== reason) availability.textContent = reason;
  }
}
