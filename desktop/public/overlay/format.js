// Pure formatting, probability, point-breakdown and detail-filter helpers (no DOM).
import { isSingleModelResult } from '../grading/trial-record.js';

export function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export function formatScore(val) {
  if (!Number.isFinite(val)) return '?';
  return Number.isInteger(val)
    ? String(val)
    : String(Math.round(val * 10) / 10);
}

export function formatPercent(val, digits = 0) {
  if (!Number.isFinite(val)) return '—';
  return `${(val * 100).toFixed(digits)}%`;
}

export function formatDuration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 1000) return `${Math.round(n)}ms`;
  return `${(n / 1000).toFixed(2)}s`;
}

export function buildScoreOptions(maxScore, step = 1) {
  if (!Number.isFinite(maxScore) || maxScore <= 0 || maxScore > 50) return [];
  if (![0.5, 1, 2].includes(step)) step = 1;
  const opts = [];
  const count = Math.floor(maxScore / step);
  for (let i = 0; i <= count; i++) {
    opts.push(i * step);
  }
  // Legacy templates might not divide evenly. Still allow the exact maximum.
  if (opts.at(-1) !== maxScore) opts.push(maxScore);
  return opts;
}

export function describeRoute(result, isManual = false) {
  if (isManual)
    return { label: '教师已改分', shortLabel: '已改分', tone: 'manual' };
  if (isSingleModelResult(result)) {
    return Number.isFinite(result?.score)
      ? { label: '单模型判分', shortLabel: '单模型判分', tone: 'decision' }
      : { label: '待教师确认', shortLabel: '待确认', tone: 'warn' };
  }
  const route = result?.route || '';
  if (route === 'decision') {
    const conf = Number.isFinite(result?.decision?.confidence)
      ? ` ${formatPercent(result.decision.confidence, 0)}`
      : '';
    return {
      label: `快判通过${conf}`,
      shortLabel: `快判${conf}`,
      tone: 'decision',
    };
  }
  if (route === 'agreement')
    return { label: '两次评分一致', shortLabel: '复核一致', tone: 'agreement' };
  if (route === 'carbon')
    return { label: '终审定分', shortLabel: '终审', tone: 'carbon' };
  if (route === 'review_zero')
    return { label: '复核确认白卷', shortLabel: '白卷', tone: 'zero' };
  if (route === 'human')
    return { label: '分歧待核', shortLabel: '待核', tone: 'warn' };
  if (route === 'unresolved')
    return { label: '终审待核', shortLabel: '待核', tone: 'warn' };
  if (route === 'problem')
    return { label: '疑似裁缺', shortLabel: '裁缺', tone: 'warn' };
  if (route === 'error')
    return { label: '评分异常', shortLabel: '异常', tone: 'error' };
  return { label: '已评分', shortLabel: '已评', tone: 'decision' };
}

export function parseProbabilities(probabilities) {
  if (!probabilities || typeof probabilities !== 'object') return [];
  const entries = Object.entries(probabilities)
    .filter(([, p]) => typeof p === 'number' && Number.isFinite(p))
    .map(([key, prob]) => {
      if (key === 'review') {
        return { key, label: '待核', sortKey: Infinity, prob, isReview: true };
      }
      const m = /^score_(\d+(?:_\d+)?)$/.exec(key);
      if (m) {
        const num = Number(m[1].replace('_', '.'));
        return {
          key,
          label: `${formatScore(num)}分`,
          sortKey: num,
          prob,
          isReview: false,
        };
      }
      return { key, label: key, sortKey: 9999, prob, isReview: false };
    })
    .sort((a, b) => a.sortKey - b.sortKey);

  const maxProb = entries.reduce((best, e) => Math.max(best, e.prob), -1);
  return entries.map((e) => ({
    ...e,
    isTop: e.prob > 0 && Math.abs(e.prob - maxProb) < 1e-6,
  }));
}

export function resolvePointBreakdown(item) {
  const r = item?.result;
  if (!r) return [];
  if (Array.isArray(r.pointBreakdown) && r.pointBreakdown.length) {
    return r.pointBreakdown;
  }
  const defs = r.scoringPoints?.length
    ? r.scoringPoints
    : item.questionDef?.scoringPoints || [];
  if (!defs.length) return [];
  const cmpById = new Map(
    (r.pointComparison?.rows || []).map((row) => [row.id, row]),
  );
  const hasAny = Boolean(
    r.decision?.pointMarks || r.review?.pointMarks || r.carbon?.pointMarks,
  );
  if (!hasAny && !cmpById.size) return [];

  return defs.map((pt) => {
    const cmp = cmpById.get(pt.id);
    const decisionMark = r.decision?.pointMarks?.[pt.id] || cmp?.first || null;
    const reviewMark = r.review?.pointMarks?.[pt.id] || cmp?.second || null;
    const carbonMark = r.carbon?.pointMarks?.[pt.id] || null;
    const decisionNote = r.decision?.pointNotes?.[pt.id] || '';
    const reviewNote = r.review?.pointNotes?.[pt.id] || '';
    const carbonNote = r.carbon?.pointNotes?.[pt.id] || '';
    const status =
      (r.route === 'carbon' && carbonMark && carbonMark !== 'unknown'
        ? carbonMark
        : null) ||
      cmp?.status ||
      carbonMark ||
      reviewMark ||
      decisionMark ||
      'unknown';
    return {
      id: pt.id,
      label: pt.label,
      instruction: pt.instruction || '',
      status,
      decisionMark,
      reviewMark,
      carbonMark,
      decisionNote,
      reviewNote,
      carbonNote,
      note: carbonNote || reviewNote || decisionNote || '',
    };
  });
}

export function collectQualityFlags(result) {
  if (!result) return [];
  const flags = [];
  const model =
    result.carbon ||
    result.review ||
    (result.decision?.confidenceKind === 'self' ? result.decision : null);

  if (model?.zeroBasis === 'blank') {
    flags.push({ tone: 'muted', text: '识别为白卷 / 未作答' });
  }
  if (model?.legible === false) {
    flags.push({ tone: 'warn', text: '字迹模糊或难以辨认，建议人工核对原图' });
  }
  if (model?.cropAffectsScore === true) {
    const suffix = model.cropReason ? `：${model.cropReason}` : '';
    flags.push({ tone: 'danger', text: `答题区裁切可能影响得分${suffix}` });
  } else if (model?.answerAreaComplete === false) {
    const suffix = model.cropReason ? `：${model.cropReason}` : '';
    flags.push({
      tone: 'info',
      text: `图像边缘有裁切（判定不影响得分）${suffix}`,
    });
  }
  if (result.carbon?.problemType === 'card_crop') {
    const pct = Number.isFinite(result.carbon.problemConfidence)
      ? `（把握 ${formatPercent(result.carbon.problemConfidence, 1)}）`
      : '';
    const ev = result.carbon.problemEvidence
      ? `：${result.carbon.problemEvidence}`
      : '';
    flags.push({ tone: 'warn', text: `终审提示疑似答题卡裁缺${pct}${ev}` });
  }
  if (result.reviewError) {
    flags.push({
      tone: 'danger',
      text: `复核未完成：${result.reviewError}`,
    });
  }
  if (result.carbonError) {
    flags.push({
      tone: 'danger',
      text: `终审未完成：${result.carbonError}`,
    });
  }
  return flags;
}

export function buildFastPassSummary(item, breakdown = []) {
  const r = item?.result;
  if (!r) return '';
  // Saved grades retain the route and written explanation but may omit stage data.
  if (isSingleModelResult(r)) {
    if (!Number.isFinite(r.score)) {
      return Number.isFinite(r.candidateScore)
        ? `模型建议给 ${formatScore(r.candidateScore)} 分，尚未计入成绩。请对照原卷定分。`
        : '请对照原卷和评分细则，确认这道题的分数。';
    }
    const confidence = Number.isFinite(r.decision?.confidence)
      ? `，模型自评把握为 ${formatPercent(r.decision.confidence, 0)}` : '';
    return `主评给出 ${formatScore(r.score)} 分${confidence}。`;
  }
  const source = r.route === 'decision' ? '快判' : '批阅';
  const confidence = Number.isFinite(r.decision?.confidence) && r.route === 'decision'
    ? `（把握 ${formatPercent(r.decision.confidence, 1)}）` : '';
  const max = Number(item.questionDef?.maxScore);
  const score = r.score;

  if (breakdown.length) {
    const earned = breakdown
      .filter((p) => p.status === 'earned')
      .map((p) => p.label);
    const missed = breakdown
      .filter((p) => p.status === 'missed')
      .map((p) => p.label);
    const unknown = breakdown
      .filter((p) => p.status === 'unknown')
      .map((p) => p.label);
    const parts = [];
    if (earned.length) parts.push(`已得分点「${earned.join('、')}」`);
    if (missed.length) parts.push(`未得分点「${missed.join('、')}」`);
    if (unknown.length) parts.push(`待核对点「${unknown.join('、')}」`);
    if (parts.length) {
      return `${source}结果${confidence}。${parts.join('，')}。`;
    }
  }
  if (Number.isFinite(score) && Number.isFinite(max) && score >= max) {
    return `${source}给出满分 ${formatScore(score)} 分${confidence}。`;
  }
  if (Number.isFinite(score)) {
    return `${source}给出 ${formatScore(score)} 分${confidence}。`;
  }
  return r.resolution || '请对照原卷确认分数。';
}

export function pointStatusMeta(status) {
  if (status === 'earned') return { sym: '✓', text: '得分', cls: 'earned' };
  if (status === 'missed') return { sym: '✗', text: '未得', cls: 'missed' };
  if (status === 'disputed') return { sym: '!', text: '分歧', cls: 'disputed' };
  return { sym: '?', text: '待核', cls: 'unknown' };
}

export function markMiniText(mark) {
  if (mark === 'earned') return '✓得分';
  if (mark === 'missed') return '✗未得';
  if (mark === 'unknown') return '?待核';
  return '—';
}

export function hasDetailedTextReason(r) {
  if (!r) return false;
  if (r.fullReason && (r.route === 'error' || (!r.decision && !r.review && !r.carbon))) return true;
  if (r.carbon?.reason || r.review?.reason) return true;
  if (r.decision?.confidenceKind === 'self' && r.decision?.reason) return true;
  return false;
}

export const DETAIL_FILTER_STORAGE_KEY = 'geminiGrader.detailFilter';
export const VALID_DETAIL_FILTERS = ['all', 'attention', 'unresolved'];

export function normalizeDetailFilter(value, fallback = 'all') {
  return VALID_DETAIL_FILTERS.includes(value) ? value : fallback;
}

export function loadSavedDetailFilter(storage = globalThis?.localStorage) {
  try {
    return normalizeDetailFilter(
      storage?.getItem?.(DETAIL_FILTER_STORAGE_KEY),
      'all',
    );
  } catch {
    return 'all';
  }
}

export function saveDetailFilter(filter, storage = globalThis?.localStorage) {
  const normalized = normalizeDetailFilter(filter, '');
  if (!normalized) return false;
  try {
    storage?.setItem?.(DETAIL_FILTER_STORAGE_KEY, normalized);
    return true;
  } catch {
    return false;
  }
}
