import {
  DEFAULT_DECISION_PREFS,
  DECISION_ONLY_MODES,
  normalizeDecisionPrefs,
  parseDecisionRules,
} from './decision-rules.js';

export { normalizeDecisionPrefs, DEFAULT_DECISION_PREFS };

export const MODE_LABELS = Object.freeze({
  detail: '精细',
  fast: '极速',
  smart: '智能',
});

export const MODE_SWITCH_NOTE = '仅影响后续批阅，已评页保留';
export const NO_POSITION_HINT = '尚无落笔位置，可从已校正样卷复用或手动设置';

const LOCAL_DECISION_MODEL_RE = /^gemini-decision(?:-[\w.-]+)?$/i;

export function isLocalDecisionModelId(value) {
  const normalized = String(value || '')
    .trim()
    .replace(/^models\//i, '');
  return LOCAL_DECISION_MODEL_RE.test(normalized);
}

export function modeCallHint(mode) {
  if (mode === 'smart') return '每页快判 1 次，疑难空合并复核最多 1 次';
  if (mode === 'fast') return '每页快判 1 次，不复核';
  return '每页一次';
}

export function modeModelLabel(mode, provider = {}) {
  const gm = provider?.googleModels || {};
  if (mode === 'fast' || mode === 'smart') {
    return String(gm.decision || 'gemini-decision-1').replace(/^models\//i, '');
  }
  if (provider?.active === 'google') {
    return gm.review || '';
  }
  const profile = (provider?.customProfiles || []).find(
    (p) => p.base === provider?.active,
  );
  return profile?.models?.review || '';
}

/**
 * Availability of a mode using GET /api/config public provider fields.
 */
export function decisionAvailability(provider, mode) {
  const p = provider && typeof provider === 'object' ? provider : {};
  if (mode === 'detail') {
    return { available: true, reason: '', settingsHref: 'index.html#settings' };
  }
  const unavailable = (reason) => ({
    available: false,
    reason,
    settingsHref: 'index.html#settings',
  });
  if (p.active !== 'google') {
    return unavailable(
      '当前供应商不是 Google，极速/智能仅支持原生 Gemini Decisions；请在设置中切换至 Google 或改用精细模式。',
    );
  }
  if (!p.hasGoogleApiKey) {
    return unavailable(
      '尚未配置 Google API Key，请先在设置中填写后再使用极速/智能批阅。',
    );
  }
  const gm = p.googleModels || {};
  if (!isLocalDecisionModelId(gm.decision)) {
    return unavailable(
      '决策模型槽须配置原生 Decisions 模型（gemini-decision-1 或 gemini-decision-2），请在设置中调整。',
    );
  }
  if (mode === 'smart' && (!gm.review || isLocalDecisionModelId(gm.review))) {
    return unavailable(
      '智能模式的复核模型槽须为生成式视觉模型（不能填入 Decisions），请在设置中调整。',
    );
  }
  return { available: true, reason: '', settingsHref: 'index.html#settings' };
}

export function formatConfidencePercent(confidence) {
  if (typeof confidence !== 'number' || !Number.isFinite(confidence))
    return '未知';
  return String(Number((confidence * 100).toFixed(4))) + '%';
}

function cleanSum(n) {
  return Number(n.toFixed(6));
}

export function scoreSourceLabel(blank) {
  const b = blank || {};
  if (b.scoreEdited === true) return '人工改分';
  if (b.offGrid === true) return '分档外待核（单模型精细）';
  if (b.offGrid === false && !b.audit) return '单模型精细';
  if (b.audit?.route === 'pending') return '等待跨卷复核';
  if (b.audit && typeof b.audit === 'object') {
    if (b.audit.route === 'decision') return '快判';
    if (b.audit.route === 'review') return '复核';
    return '待人工核分';
  }
  return b.manual ? '人工校正' : '精细模型';
}

export function transcriptionDisplay(blank) {
  const b = blank || {};
  if (typeof b.transcription === 'string' && b.transcription !== '') {
    return b.transcription;
  }
  if (b.audit && typeof b.audit === 'object') {
    if (
      b.audit.reviewModel &&
      (b.audit.reviewScore === null || b.audit.reasonCode === 'review_unknown')
    ) {
      return '无法辨认';
    }
    return '未转录';
  }
  return b.transcription || '（空）';
}

export function blankAuditText(blank) {
  const b = blank || {};
  const a = b.audit;
  if (!a || typeof a !== 'object') return '';
  const pct = formatConfidencePercent(a.confidence);
  switch (a.reasonCode) {
    case 'queued':
      return (
        '快判 ' +
        (a.candidateScore == null ? '未定分' : a.candidateScore + ' 分') +
        ' · ' +
        pct +
        '，等待同题合并'
      );
    case 'manual':
      return '已移出复核队列';
    case 'review_override':
      return `快判候选 ${a.candidateScore} 分 · ${pct}　冲突时采用复核 ${a.reviewScore} 分`;
    case 'conflict':
      return `快判候选 ${a.candidateScore} 分 · ${pct}\u3000复核 ${a.reviewScore} 分\u3000请确认`;
    case 'accepted':
      return `快判 ${b.score} 分 · 置信度 ${pct}`;
    case 'partial':
      return `快判判断部分得分（置信度 ${pct}），待核`;
    case 'unknown':
      return `快判无法确定（置信度 ${pct}），待核`;
    case 'low_confidence':
      return `快判候选 ${a.candidateScore} 分 · ${pct}（低于阈值 ${a.threshold}），待核`;
    case 'reviewed':
      return `复核采用 ${a.reviewScore} 分（快判置信度 ${pct}）`;
    case 'review_unknown':
      return `复核后仍无法辨认（快判置信度 ${pct}）`;
    case 'off_grid':
      return `复核给出 ${a.reviewScore} 分，不在允许分档内，请确认`;
    default:
      return '需教师确认';
  }
}

export function scoreSubtotalText(blanks) {
  if (!Array.isArray(blanks) || !blanks.length) return '暂无逐空结果';
  let sum = 0;
  let max = 0;
  let pending = 0;
  for (const b of blanks) {
    max += Number(b.max) || 0;
    if (b.score === null || b.score === undefined) pending += 1;
    else sum += b.score;
  }
  sum = cleanSum(sum);
  max = cleanSum(max);
  if (pending === 0) return `${sum} / ${max} 分`;
  return `已确认小计 ${sum} / ${max} 分（${pending} 空待核）`;
}

export function pairTotalText(groups) {
  const complete =
    Array.isArray(groups) &&
    groups.length === 2 &&
    groups.every(
      (g) =>
        Array.isArray(g) &&
        g.length > 0 &&
        g.every((b) => b && b.score !== null && b.score !== undefined),
    );
  if (!complete) return '未完成';
  const all = groups.flat();
  const sum = cleanSum(all.reduce((s, b) => s + b.score, 0));
  const max = cleanSum(all.reduce((s, b) => s + (Number(b.max) || 0), 0));
  return `${sum} / ${max} 分`;
}

export function buildTrialComparison(savedBlanks, previewBlanks, rules) {
  const savedById = new Map(
    (Array.isArray(savedBlanks) ? savedBlanks : []).map((b) => [b.id, b]),
  );
  return (previewBlanks || []).map((pb) => {
    const sb = savedById.get(pb.id);
    const hasSaved = Boolean(sb);
    const savedScore = hasSaved ? sb.score : null;
    return {
      id: pb.id,
      max: pb.max,
      answer: pb.answer,
      hasSaved,
      savedScore: hasSaved ? savedScore : null,
      savedText: hasSaved
        ? savedScore === null
          ? '待核'
          : String(savedScore)
        : '未评',
      trialScore: pb.score,
      trialText: pb.score === null ? '待核' : String(pb.score),
      candidateScore: pb.audit ? pb.audit.candidateScore : null,
      reviewScore: pb.audit ? pb.audit.reviewScore : null,
      confidence: pb.audit ? pb.audit.confidence : null,
      sourceText: scoreSourceLabel(pb),
      auditText: blankAuditText(pb) || pb.reason || '',
      transcriptionText: transcriptionDisplay(pb),
      reason: pb.reason || '',
    };
  });
}

export function accumulateUsage(acc, summary) {
  const base = acc || {
    pages: 0,
    decisionCalls: 0,
    reviewCalls: 0,
    reviewRequested: 0,
  };
  if (!summary) return { ...base };
  return {
    pages: base.pages + 1,
    decisionCalls: base.decisionCalls + (summary.decisionCalls || 0),
    reviewCalls: base.reviewCalls + (summary.reviewCalls || 0),
    reviewRequested: base.reviewRequested + (summary.reviewRequested || 0),
  };
}

export function isNewMode(mode) {
  return DECISION_ONLY_MODES.includes(mode);
}

/**
 * Plan-aware availability for buttons and options. Legacy decisionAvailability(provider, mode)
 * remains untouched for callers that need raw Decisions support; daily.js uses this plan view
 * so selectedMode ('smart') and effectiveMode ('detail' on single-model) stay distinct.
 */
export function planModeAvailability(provider, mode, plan) {
  if (!plan?.daily) return decisionAvailability(provider, mode);
  const d = plan.daily;
  if (!d.available) {
    return {
      available: false,
      reason: d.notice || d.reason || '当前配置缺少可用视觉模型能力',
      settingsHref: 'index.html#settings',
      plan: d,
    };
  }
  const eff = d.effectiveMode;
  const modeDisabledReason =
    eff === mode || mode === eff
      ? ''
      : mode === 'detail' && !d.allowedModes.includes('detail')
        ? d.disabledModes?.detail || ''
        : '';
  if (mode === 'detail' && eff !== 'detail') {
    return {
      available: false,
      reason: modeDisabledReason || d.reason || '当前配置不支持精细批阅',
      settingsHref: 'index.html#settings',
      plan: d,
    };
  }
  return {
    available: true,
    reason: '',
    settingsHref: 'index.html#settings',
    plan: d,
    effectiveMode: eff,
    switched: eff !== mode,
    notice: d.notice || '',
  };
}

export function modeModelLabelForPlan(mode, provider, plan) {
  if (
    plan?.daily?.effectiveMode === 'detail' &&
    plan?.capabilities?.primaryVisionModel
  ) {
    return plan.capabilities.primaryVisionModel;
  }
  return modeModelLabel(mode, provider);
}

/** Preview per-rule usable scores for teacher before sending requests. */
export function ruleScalePreviewText(rulesText) {
  const rules = parseDecisionRules(rulesText);
  if (!rules.length) return '未填写空';
  return rules
    .map((r) => {
      const opts = r.scale ? r.scale.join('/') : `0/${r.max}（或部分分）`;
      return `${r.id} 可用分值：${opts}`;
    })
    .join('；');
}
