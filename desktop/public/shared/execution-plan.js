// Pure capability & execution-plan derivation shared by backend routes and browser UI.
// No DOM, storage, network or Node imports. Secrets never enter fingerprints or returned objects.

import { normalizeVisionStrategy } from '../daily/vision-strategy.js';

export const EXECUTION_POLICY_VERSION = 'adaptive-page-2026-12-27';
export const DEEPSEEK_OFFICIAL_BASE = 'https://api.deepseek.com';
export const DEEPSEEK_LEGACY_BASE = 'https://api.deepseek.com/v1';
export const DEEPSEEK_DEFAULT_MODEL = 'deepseek-flash';
export const DEEPSEEK_VISION_OPTIONS = Object.freeze([
  Object.freeze({ id: 'deepseek-flash', label: 'deepseek-flash（支持图片）' }),
]);
export const SINGLE_MODEL_DAILY_NOTICE =
  '本批使用单模型精细批阅，每页 1 次。切回支持快判的配置后恢复智能模式。';
export const DAILY_MODES = Object.freeze(['detail', 'fast', 'smart']);
export const STAGE_ORDER = Object.freeze(['decision', 'review', 'carbon']);

export function normalizeEndpointBase(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    const path = u.pathname
      .replace(/\/+$/, '')
      .replace(/\/chat\/completions$/i, '');
    return u.origin.toLowerCase() + path;
  } catch {
    return raw.replace(/\/+$/, '').replace(/\/chat\/completions$/i, '');
  }
}

export function isDeepSeekOfficialBase(base) {
  if (!base || base === 'google') return false;
  try {
    return new URL(normalizeEndpointBase(base)).hostname === 'api.deepseek.com';
  } catch {
    return false;
  }
}

export function isDeepSeekTextOnlyModelId(model) {
  return /^deepseek-(?:v4-pro|chat|reasoner)(?:-[\w.-]+)?$/i.test(
    String(model || '').trim(),
  );
}

export function isDeepSeekVisionModelId(model) {
  return /^deepseek-(?:flash|v4-flash|v4-flash-vision)(?:-[\w.-]+)?$/i.test(
    String(model || '').trim(),
  );
}

export function isGeminiDecisionsModelId(model) {
  const id = String(model || '')
    .trim()
    .replace(/^models\//i, '');
  return /^gemini-decision(?:-[\w.-]+)?$/i.test(id);
}

export function stripGoogleModelPrefix(model) {
  return String(model || '')
    .trim()
    .replace(/^models\//i, '');
}

/**
 * Canonical identity for deduplicating slots on the SAME endpoint.
 * Third-party unknown aliases stay verbatim (never assumed independent or identical).
 */
export function canonicalModelId(base, model) {
  const raw = String(model || '').trim();
  if (!raw) return '';
  if (base === 'google') return stripGoogleModelPrefix(raw).toLowerCase();
  if (isDeepSeekOfficialBase(base)) {
    const lower = raw.toLowerCase();
    if (
      lower === 'deepseek-flash' ||
      lower === 'deepseek-v4-flash' ||
      lower === 'deepseek-v4-flash-vision-exp'
    ) {
      return 'deepseek-flash';
    }
    return lower;
  }
  return raw;
}

export function modelCheckKey(base, model) {
  const endpoint =
    base === 'google' ? 'google' : normalizeEndpointBase(base).toLowerCase();
  return `${endpoint}|${canonicalModelId(base, model)}`;
}

function fnv1a(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

export function computeExecutionConfigVersion(provider) {
  const p = provider && typeof provider === 'object' ? provider : {};
  const active = String(p.active || 'google');
  const payload = {
    policy: EXECUTION_POLICY_VERSION,
    active,
    googleModels:
      active === 'google'
        ? {
            decision: String(p.googleModels?.decision || '').trim(),
            review: String(p.googleModels?.review || '').trim(),
            carbon: String(p.googleModels?.carbon || '').trim(),
          }
        : undefined,
    customProfiles: (p.customProfiles || [])
      .filter((prof) => prof && typeof prof === 'object')
      .map((prof) => ({
        base: normalizeEndpointBase(prof.base),
        models: Object.fromEntries(
          STAGE_ORDER.map((s) => [s, String(prof.models?.[s] || '').trim()]),
        ),
        singleModel: prof.singleModel === true,
        primaryModel: String(prof.primaryModel || '').trim() || undefined,
      }))
      .sort((a, b) => a.base.localeCompare(b.base)),
  };
  return `${EXECUTION_POLICY_VERSION}.${fnv1a(JSON.stringify(payload))}`;
}

function hasGoogleKey(provider) {
  return Boolean(
    provider?.hasGoogleApiKey || String(provider?.googleApiKey || '').trim(),
  );
}

function hasCustomKey(provider, profile, active) {
  const bases = Array.isArray(provider?.customKeyBases)
    ? provider.customKeyBases
    : [];
  const keys = provider?.customKeys || {};
  return Boolean(
    bases.includes(profile.base) ||
      bases.includes(active) ||
      String(keys[profile.base] || '').trim() ||
      String(keys[active] || '').trim(),
  );
}

function checkFailed(modelChecks, base, model) {
  if (!modelChecks || typeof modelChecks !== 'object') return null;
  const entry = modelChecks[modelCheckKey(base, model)];
  if (!entry || entry.ok !== false) return null;
  return entry;
}

/**
 * Analyze provider configuration into a single execution plan.
 * Accepts a full config object ({provider, grading}) or a provider object directly.
 * options: { selectedDailyMode?: 'detail'|'fast'|'smart', visionStrategy?: string, visionChecks?: object, trialMode?: boolean }
 */
export function buildExecutionPlan(configOrProvider, options = {}) {
  const root = configOrProvider || {};
  const provider =
    root.provider && typeof root.provider === 'object' ? root.provider : root;
  const active = String(provider?.active || 'google');
  const isGoogle = active === 'google';
  const visionChecks = options.visionChecks || provider?.modelChecks || {};

  const slots = {};
  let customProfile = null;
  let profileMissing = false;

  if (isGoogle) {
    const gm = provider?.googleModels;
    for (const s of STAGE_ORDER) {
      // Only when googleModels object itself is omitted (pre-merge legacy callers), use Google defaults.
      // Explicit empty strings inside a provided googleModels object are respected as cleared slots.
      slots[s] =
        gm == null
          ? s === 'decision'
            ? 'gemini-decision-1'
            : s === 'review'
              ? 'gemini-4-hydrogen'
              : 'gemini-4-carbon'
          : stripGoogleModelPrefix(gm[s]);
    }
  } else {
    customProfile = (provider?.customProfiles || []).find(
      (p) =>
        p &&
        (p.base === active ||
          normalizeEndpointBase(p.base) === normalizeEndpointBase(active)),
    );
    if (!customProfile && isDeepSeekOfficialBase(active)) {
      customProfile = {
        name: 'DeepSeek 官方',
        base: active,
        models: {
          decision: DEEPSEEK_DEFAULT_MODEL,
          review: DEEPSEEK_DEFAULT_MODEL,
          carbon: DEEPSEEK_DEFAULT_MODEL,
        },
        singleModel: true,
      };
    }
    if (!customProfile) profileMissing = true;
    for (const s of STAGE_ORDER) {
      slots[s] = String(customProfile?.models?.[s] || '').trim();
    }
  }

  const hasKey = isGoogle
    ? hasGoogleKey(provider)
    : !profileMissing && hasCustomKey(provider, customProfile, active);

  const explicitSingleModel = Boolean(
    customProfile &&
      (customProfile.singleModel === true ||
        customProfile.settingsMode === 'simple'),
  );

  const nativeDecisionModels = [];
  const visionCandidates = new Map(); // canonicalKey -> entry
  const textOnlyModels = [];
  const failedVisionModels = [];

  for (const stage of STAGE_ORDER) {
    const id = slots[stage];
    if (!id) continue;
    if (isGoogle && isGeminiDecisionsModelId(id)) {
      if (!nativeDecisionModels.includes(id)) nativeDecisionModels.push(id);
      continue;
    }
    if (isDeepSeekTextOnlyModelId(id)) {
      if (!textOnlyModels.includes(id)) textOnlyModels.push(id);
      continue;
    }
    const canon = canonicalModelId(active, id);
    const mapKey = `${normalizeEndpointBase(active)}|${canon}`;
    if (visionCandidates.has(mapKey)) {
      const existing = visionCandidates.get(mapKey);
      if (!existing.slots.includes(stage)) existing.slots.push(stage);
      continue;
    }
    visionCandidates.set(mapKey, {
      id,
      canonicalId: canon,
      slots: [stage],
      preferredStage: stage,
    });
  }

  // Prefer the review slot's id when a model appears in multiple slots (custom review slot = main model).
  const visionCandidatesList = [...visionCandidates.values()].sort((a, b) => {
    const rank = (e) =>
      Math.min(
        ...e.slots.map((s) => (s === 'review' ? 0 : s === 'decision' ? 1 : 2)),
      );
    return rank(a) - rank(b);
  });

  const usableVision = [];
  for (const entry of visionCandidatesList) {
    // Only unknown/custom aliases get gated off by a failed vision probe. Known vision models
    // (DeepSeek Flash family, Google generative models) are never locked out by a flaky probe.
    const knownVision =
      isGoogle ||
      (isDeepSeekOfficialBase(active) && isDeepSeekVisionModelId(entry.id));
    const failed = checkFailed(visionChecks, active, entry.id);
    if (failed && !knownVision) {
      failedVisionModels.push({
        id: entry.id,
        code: failed.code || 'format',
        message: failed.message || '',
      });
    } else {
      usableVision.push(entry);
    }
  }

  // Native Decisions on the decision slot specifically drives fast/smart Decisions API calls.
  const hasNativeDecisions = isGoogle && nativeDecisionModels.length > 0;
  const decisionSlotIsNative =
    isGoogle && isGeminiDecisionsModelId(slots.decision);

  const providerKind = isGoogle
    ? 'google'
    : isDeepSeekOfficialBase(active)
      ? 'deepseek'
      : 'custom';
  const providerLabel = isGoogle
    ? 'Google AI Studio'
    : providerKind === 'deepseek'
      ? customProfile?.name || 'DeepSeek 官方'
      : customProfile?.name || '自定义兼容接口';

  const selectedMode = DAILY_MODES.includes(options.selectedDailyMode)
    ? options.selectedDailyMode
    : 'detail';

  const configVersion = computeExecutionConfigVersion(provider);
  const reasonsMissing = [];
  if (!hasKey) {
    reasonsMissing.push(
      isGoogle
        ? '尚未配置 Google API Key（可在设置中导入 .env 或填写密钥）'
        : `尚未填写 ${providerLabel} 的 API Key`,
    );
  }
  if (profileMissing) {
    reasonsMissing.push('当前选中的自定义供应商配置不存在，请在设置中重新保存');
  }
  if (!nativeDecisionModels.length && !usableVision.length) {
    if (textOnlyModels.length) {
      reasonsMissing.push(
        `当前仅配置纯文本模型（${textOnlyModels.join('、')}），不支持读取试卷图片`,
      );
    } else if (failedVisionModels.length) {
      reasonsMissing.push(
        `模型读图或 JSON 格式测试未通过（${failedVisionModels.map((m) => m.id).join('、')}），请重新测试或更换视觉模型`,
      );
    } else if (hasKey && !profileMissing) {
      reasonsMissing.push('未找到可用的生成式视觉模型，请在设置中填写模型 ID');
    }
  }

  const plan = {
    version: 1,
    policyVersion: EXECUTION_POLICY_VERSION,
    configVersion,
    activeProvider: active,
    providerKind,
    providerLabel,
    hasKey,
    profileMissing,
    explicitSingleModel,
    isSingleModel: false, // refined below: single generative vision model drives whole page / single stage
    models: { ...slots },
    modelChecksSummary: {
      failed: failedVisionModels.map((m) => ({ ...m })),
    },
    capabilities: {
      nativeDecisions: Boolean(hasNativeDecisions && decisionSlotIsNative),
      nativeDecisionModels,
      generativeVisionCount: usableVision.length,
      generativeVisionModels: usableVision.map((m) => m.id),
      textOnlyModels: [...textOnlyModels],
      visionFailedModels: failedVisionModels.map((m) => m.id),
      primaryVisionModel: usableVision[0]?.id || '',
      secondaryVisionModel: null,
      tertiaryVisionModel: null,
    },
    missingCapabilities: reasonsMissing,
    ready:
      hasKey &&
      !profileMissing &&
      (usableVision.length > 0 || (hasNativeDecisions && decisionSlotIsNative)),
    canTrial: false,
    daily: {},
    paper: {},
    badgeLines: [],
    legacySameModelNotice: '',
  };

  // Historical identical three-slot config without explicit singleModel flag: inform about fewer calls.
  const rawDistinctCount = new Set(
    STAGE_ORDER.map((s) => slots[s])
      .filter(Boolean)
      .map((id) => canonicalModelId(active, id)),
  ).size;
  const allThreeFilled = STAGE_ORDER.every((s) => Boolean(slots[s]));
  if (allThreeFilled && rawDistinctCount === 1 && !explicitSingleModel) {
    plan.legacySameModelNotice =
      '检测到三个阶段填写了同一模型：本版按单模型处理，不再重复调用快判、复核与终审，调用次数会相应减少。';
  }

  const dailyUnavailable = (effectiveFallback = 'detail') => {
    plan.daily = {
      selectedMode,
      requestedMode: selectedMode,
      effectiveMode: effectiveFallback,
      route: 'unavailable',
      available: false,
      allowedModes: [],
      disabledModes: {
        detail: plan.missingCapabilities.join('；'),
        fast: plan.missingCapabilities.join('；'),
        smart: plan.missingCapabilities.join('；'),
      },
      perPageDetailCalls: 0,
      perPageDecisionCalls: 0,
      crossPaperReview: false,
      transcription: false,
      autoLocate: false,
      canTrial: false,
      thresholdApplicable: false,
      conflictPolicyApplicable: false,
      reason: plan.missingCapabilities.join('；') || '当前配置不能发送试卷',
      notice:
        plan.missingCapabilities.join('；') +
        '。可继续离线查看原图、手工校正并导出已有结果。',
    };
    plan.paper = {
      strategy: 'unavailable',
      available: false,
      callsPerQuestion: 0,
      allowReviewStage: false,
      allowCarbonStage: false,
      enabledStages: [],
      primaryModel: '',
      reviewModel: null,
      carbonModel: null,
      label: '未发送试卷',
      reason: plan.missingCapabilities.join('；'),
      compareHint: '需另配可用的视觉复核模型',
    };
    plan.canTrial = false;
    plan.badgeLines = [
      '逐空批阅　暂不发模型请求 · 可离线查看、手工校正与导出',
      '阅卷台　　暂不发模型请求 · ' +
        (plan.missingCapabilities[0] || '缺少可用模型'),
    ];
  };

  if (!plan.ready) {
    dailyUnavailable('detail');
    return plan;
  }

  // Case A: native Gemini Decisions + generative vision model(s) -> legacy behavior.
  if (hasNativeDecisions && decisionSlotIsNative && usableVision.length > 0) {
    const smartOk = Boolean(
      slots.review &&
        !isGeminiDecisionsModelId(slots.review) &&
        usableVision.some((m) => m.slots.includes('review')),
    );
    const smartReason = smartOk
      ? ''
      : '智能模式的复核模型槽须为生成式视觉模型（不能填入 Decisions）';
    const effectiveMode =
      selectedMode === 'smart' && !smartOk ? 'detail' : selectedMode;
    plan.daily = {
      selectedMode,
      requestedMode: selectedMode,
      effectiveMode,
      route:
        effectiveMode === 'detail'
          ? 'fine'
          : effectiveMode === 'fast'
            ? 'decision-fast'
            : 'decision-smart',
      available: true,
      allowedModes: smartOk ? ['detail', 'fast', 'smart'] : ['detail', 'fast'],
      disabledModes: {
        detail: '',
        fast: '',
        smart: smartReason,
      },
      perPageDetailCalls: effectiveMode === 'detail' ? 1 : 0,
      perPageDecisionCalls: effectiveMode === 'detail' ? 0 : 1,
      crossPaperReview: effectiveMode === 'smart' && smartOk,
      transcription: true,
      autoLocate: effectiveMode === 'detail',
      canTrial: true,
      thresholdApplicable: effectiveMode !== 'detail',
      conflictPolicyApplicable: effectiveMode === 'smart',
      reason:
        effectiveMode !== selectedMode
          ? smartReason + '，本批暂按精细批阅。'
          : '',
      notice:
        effectiveMode !== selectedMode
          ? smartReason + '，本批暂按精细批阅。'
          : '',
    };
    plan.canTrial = true;

    // Independent carbon must be a distinct generative model not used in earlier stages.
    const canonDecision = canonicalModelId('google', slots.decision);
    const canonReview = canonicalModelId('google', slots.review);
    const canonCarbon = canonicalModelId('google', slots.carbon);
    const reviewIndependent =
      Boolean(slots.review) &&
      !isGeminiDecisionsModelId(slots.review) &&
      canonReview !== canonDecision;
    const carbonIndependent =
      Boolean(slots.carbon) &&
      !isGeminiDecisionsModelId(slots.carbon) &&
      canonCarbon !== canonDecision &&
      canonCarbon !== canonReview;
    plan.paper = {
      strategy: 'native-routing',
      available: true,
      callsPerQuestion: null,
      allowReviewStage: reviewIndependent,
      allowCarbonStage: carbonIndependent,
      enabledStages: [
        'decision',
        ...(reviewIndependent ? ['review'] : []),
        ...(carbonIndependent ? ['carbon'] : []),
      ],
      primaryModel: slots.decision,
      reviewModel: reviewIndependent ? slots.review : null,
      carbonModel: carbonIndependent ? slots.carbon : null,
      label: carbonIndependent
        ? '原生分流 + 独立终审'
        : '原生分流（无独立终审）',
      reason: carbonIndependent
        ? ''
        : '未配置独立终审模型：复核后仍有分歧时交教师确认，不用同一模型重复终审',
      compareHint: reviewIndependent
        ? '调用已配置的独立复核模型做双模型对照'
        : '复核模型与快判模型相同或未配置，不提供独立对照',
    };
    plan.badgeLines = [
      `逐空批阅　精细每页 1 次 · 极速每页 1 次 · 智能含疑难复核${smartOk ? '' : '（智能复核未配置）'}`,
      `阅卷台　　按策略分流 · ${reviewIndependent ? '有独立复核' : '无独立复核'} · ${carbonIndependent ? '有独立终审' : '无独立终审，分歧交人工'}`,
    ];
    return plan;
  }

  // Case B: only native Decisions -> fast only for daily, fast-judgement only for paper.
  if (hasNativeDecisions && !usableVision.length) {
    plan.daily = {
      selectedMode,
      requestedMode: selectedMode,
      effectiveMode: 'fast',
      route: 'decision-fast',
      available: true,
      allowedModes: ['fast'],
      disabledModes: {
        detail:
          '缺少生成式视觉模型：精细批阅需要转录与自动定位能力，仅开放极速',
        fast: '',
        smart: '缺少转录、复核与自动定位能力，不能进行智能复核',
      },
      perPageDetailCalls: 0,
      perPageDecisionCalls: 1,
      crossPaperReview: false,
      transcription: false,
      autoLocate: false,
      canTrial: true,
      thresholdApplicable: true,
      conflictPolicyApplicable: false,
      reason:
        '当前仅配置原生 Decisions 模型，缺少转录、复核和自动定位能力，仅开放极速。',
      notice:
        selectedMode !== 'fast'
          ? `仅配置原生 Decisions 模型，本批按极速批阅（缺少转录与自动定位）。${selectedMode === 'smart' ? SINGLE_MODEL_DAILY_NOTICE : ''}`.trim()
          : '',
    };
    plan.paper = {
      strategy: 'decisions-only',
      available: true,
      callsPerQuestion: 1,
      allowReviewStage: false,
      allowCarbonStage: false,
      enabledStages: ['decision'],
      primaryModel: slots.decision,
      reviewModel: null,
      carbonModel: null,
      label: '仅快判（疑难交人工）',
      reason:
        '只有原生 Decisions 模型：仅快判可用的题目直接采用，无法判定交人工',
      compareHint: '缺少独立视觉复核模型，不能使用对照',
    };
    plan.canTrial = true;
    plan.badgeLines = [
      '逐空批阅　仅开放极速 · 每页 1 次 · 缺少转录、复核和自动定位',
      '阅卷台　　每题 1 次快判 · 无法判定交教师确认',
    ];
    return plan;
  }

  // Case C: exactly one usable generative vision model -> single-model fine path everywhere.
  if (usableVision.length === 1) {
    const modelId = usableVision[0].id;
    plan.isSingleModel = true;
    plan.capabilities.primaryVisionModel = modelId;
    const fellBack = selectedMode !== 'detail';
    plan.daily = {
      visionStrategy: normalizeVisionStrategy(options.visionStrategy),
      selectedMode,
      requestedMode: selectedMode,
      effectiveMode: 'detail',
      route: 'fine',
      available: true,
      allowedModes: ['detail'],
      disabledModes: {
        detail: '',
        fast: '当前只有一个生成式视觉模型，极速本批转单模型精细；切回支持快判的配置后恢复',
        smart:
          '当前只有一个生成式视觉模型，智能本批转单模型精细；切回支持快判的配置后恢复',
      },
      perPageDetailCalls: 1,
      perPageDecisionCalls: 0,
      crossPaperReview: false,
      transcription: true,
      autoLocate: true,
      canTrial: true,
      thresholdApplicable: false,
      conflictPolicyApplicable: false,
      reason: fellBack
        ? `当前为单模型配置（${modelId}），极速/智能本批按单模型精细执行。`
        : '',
      notice: fellBack
        ? selectedMode === 'smart'
          ? SINGLE_MODEL_DAILY_NOTICE
          : '本批使用单模型精细批阅，每页 1 次。切回支持快判的配置后恢复原模式。'
        : '',
      singleModelNotice: SINGLE_MODEL_DAILY_NOTICE,
    };
    plan.paper = {
      strategy: 'single-model',
      available: true,
      callsPerQuestion: 1,
      allowReviewStage: false,
      allowCarbonStage: false,
      enabledStages: ['review'],
      primaryModel: modelId,
      reviewModel: null,
      carbonModel: null,
      label: '单模型判分',
      pendingLabel: '待教师确认',
      scoreSource: '模型自评',
      reason:
        '只有一个生成式视觉模型：每题主评 1 次，证据不足交教师确认，不做自动终审',
      compareHint:
        '需另配复核模型（当前每题只调用 1 次；可改用只看主评的试判）',
      singleTrialHint: '只运行本次主评（每题 1 次），不执行独立复核',
    };
    plan.canTrial = true;
    plan.badgeLines = [
      '逐空批阅　每页 1 次 · 可试判 · 看不清的空由你确认',
      '阅卷台　　每题 1 次 · 无独立复核或自动终审',
    ];
    return plan;
  }

  // Case D: 2+ distinct generative vision models without native Decisions.
  if (usableVision.length >= 2) {
    const primary =
      usableVision.find((m) => m.slots.includes('review')) || usableVision[0];
    const others = usableVision.filter((m) => m !== primary);
    const preferReviewOrder = (m) =>
      m.slots.includes('decision') ? 0 : m.slots.includes('carbon') ? 1 : 2;
    others.sort((a, b) => preferReviewOrder(a) - preferReviewOrder(b));
    const secondary = others[0] || null;
    const tertiary =
      others.find(
        (m) =>
          m !== secondary &&
          m.canonicalId !== primary.canonicalId &&
          m.canonicalId !== secondary?.canonicalId,
      ) || null;

    plan.capabilities.primaryVisionModel = primary.id;
    plan.capabilities.secondaryVisionModel = secondary?.id || null;
    plan.capabilities.tertiaryVisionModel = tertiary?.id || null;

    const fellBack = selectedMode !== 'detail';
    plan.daily = {
      visionStrategy: normalizeVisionStrategy(options.visionStrategy),
      selectedMode,
      requestedMode: selectedMode,
      effectiveMode: 'detail',
      route: 'fine',
      available: true,
      allowedModes: ['detail'],
      disabledModes: {
        detail: '',
        fast: '缺少原生 Gemini Decisions 模型，极速批阅不可用，本批按精细执行',
        smart:
          '缺少原生 Gemini Decisions 模型，跨卷智能复核不可用，本批按精细执行',
      },
      perPageDetailCalls: 1,
      perPageDecisionCalls: 0,
      crossPaperReview: false,
      transcription: true,
      autoLocate: true,
      canTrial: true,
      thresholdApplicable: false,
      conflictPolicyApplicable: false,
      reason:
        '多生成式视觉模型缺少原生 Decisions，首版逐空仍用精细并采用指定视觉主模型。',
      notice: fellBack
        ? `缺少原生 Gemini Decisions，本批使用精细批阅（主评模型 ${primary.id}，每页 1 次）。切回支持快判的配置后恢复原模式。`
        : '',
      thresholdNote: '精细批阅不套用快判概率阈值',
    };
    plan.paper = {
      strategy: 'multi-generative',
      available: true,
      callsPerQuestion: secondary ? null : 1,
      allowReviewStage: Boolean(secondary),
      allowCarbonStage: Boolean(tertiary),
      enabledStages: [
        'decision',
        ...(secondary ? ['review'] : []),
        ...(tertiary ? ['carbon'] : []),
      ],
      primaryModel: primary.id,
      reviewModel: secondary?.id || null,
      carbonModel: tertiary?.id || null,
      label: tertiary
        ? '多模型分阶段（主评 / 复核 / 终审模型均不同）'
        : secondary
          ? '双模型分阶段（无独立终审模型，分歧交人工）'
          : '单模型判分',
      reason: tertiary
        ? ''
        : '未配置第三个独立终审模型：两模型分歧不重复调用已有模型终审，直接交教师确认',
      compareHint: secondary
        ? '对照使用与主评不同的复核模型'
        : '需另配复核模型',
    };
    plan.canTrial = true;
    plan.badgeLines = [
      `逐空批阅　每页 1 次精细（主评 ${primary.id}）· 可试判 · 疑难交你确认`,
      `阅卷台　　按已配置的不同模型分阶段（${usableVision.length} 个不同模型）· ${tertiary ? '有独立终审' : '无独立终审，分歧交人工'}`,
    ];
    return plan;
  }

  dailyUnavailable('detail');
  return plan;
}
