// Reuses the existing src/ grading modules directly (providers, routing policy, point comparison,
// diagnostics, and env parser) to grade every cropped question on a scanned paper concurrently.

import {
  createGeminiProviders,
  createGeminiStageProvider,
  createReviewProvider,
} from '../engine/adapters/models/gemini/providers.js';
import {
  DEFAULT_MODEL_IDS,
  MODELS,
  validateGoogleModels,
} from '../engine/adapters/models/gemini/config.js';
import {
  checkConnections,
  keyFingerprints,
} from '../engine/adapters/models/gemini/diagnostics.js';
import {
  STAGES,
  createChatStageProvider,
  listModels,
  checkChatModels,
  validateProfile,
} from '../engine/adapters/models/chat-compatible.js';
import {
  buildExecutionPlan,
  computeExecutionConfigVersion,
} from '../public/shared/execution-plan.js';
import { createRoutingPolicy } from '../engine/policy/routing.js';
import { comparePoints } from '../engine/domain/point-comparison.js';
import { parseEnv } from '../engine/persistence/env.js';
import { buildTaskForQuestion } from './task-factory.mjs';
import { allowsPoints } from '../engine/domain/task-spec.js';

/**
 * Parse DECISIONS_API_KEY from an uploaded .env text.
 * Uses src/persistence/env.js first; falls back to safe single-key extraction if a multi-key .env is supplied.
 */
export function parseDecisionsEnv(text) {
  try {
    return { ...parseEnv(text), multiKeyFallback: false };
  } catch (err) {
    if (typeof text !== 'string' || text.length > 65536) throw err;
    for (const raw of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const m = /^(?:export\s+)?DECISIONS_API_KEY\s*=\s*(.*)$/.exec(line);
      if (!m) continue;
      let val = m[1];
      if (/^["']/.test(val)) {
        const q = val[0];
        const end = val.indexOf(q, 1);
        if (end < 0) continue;
        val = val.slice(1, end);
      } else {
        val = val.replace(/\s+#.*$/, '').trim();
      }
      if (val && !/\s|\$|`/.test(val)) {
        return { DECISIONS_API_KEY: val, multiKeyFallback: true };
      }
    }
    throw err;
  }
}

function makeGenerativePrimary({ task, isGoogle, base, modelId, fetcher }) {
  if (isGoogle) {
    return createReviewProvider({
      task,
      profile: {
        id: modelId,
        label: modelId,
        timeoutMs: MODELS.review.timeoutMs,
        primary: true,
      },
      fetcher,
    });
  }
  return createChatStageProvider({
    task,
    stage: 'decision',
    base,
    model: modelId,
    fetcher,
  });
}

function makeStageChatOrGemini({
  task,
  stage,
  isGoogle,
  base,
  modelId,
  fetcher,
}) {
  if (!modelId) return null;
  if (isGoogle) {
    return createGeminiStageProvider({ task, stage, modelId, fetcher });
  }
  return createChatStageProvider({
    task,
    stage,
    base,
    model: modelId,
    fetcher,
  });
}

export function resolveBackendForTask(task, providerConfig, fetcher = fetch) {
  const plan = buildExecutionPlan(providerConfig);
  const active = providerConfig?.active || 'google';
  const strategy = plan.paper?.strategy || 'native-routing';

  if (active === 'google') {
    const apiKey = providerConfig?.googleApiKey?.trim() || '';
    if (!apiKey)
      throw new Error(
        '请先在设置中配置 Google AI Studio API Key（或导入 .env）',
      );
    const rawGm = providerConfig?.googleModels || DEFAULT_MODEL_IDS;
    const googleModels = validateGoogleModels({
      decision:
        rawGm.decision || plan.paper.primaryModel || DEFAULT_MODEL_IDS.decision,
      review:
        rawGm.review || plan.paper.primaryModel || DEFAULT_MODEL_IDS.review,
      carbon:
        rawGm.carbon || plan.paper.primaryModel || DEFAULT_MODEL_IDS.carbon,
    });
    const labels = Object.fromEntries(
      STAGES.map((stage) => [
        stage,
        googleModels[stage] === DEFAULT_MODEL_IDS[stage]
          ? MODELS[stage].label
          : googleModels[stage],
      ]),
    );

    if (strategy === 'native-routing') {
      return {
        providerId: 'ai_studio',
        modelIds: googleModels,
        labels,
        apiKey,
        providers: createGeminiProviders({
          task,
          fetcher,
          models: googleModels,
        }),
        policy: createRoutingPolicy(task, labels),
        plan,
        strategy,
      };
    }
    if (strategy === 'decisions-only') {
      const decisionProviders = createGeminiProviders({
        task,
        fetcher,
        models: googleModels,
      });
      return {
        providerId: 'ai_studio',
        modelIds: googleModels,
        labels,
        apiKey,
        providers: decisionProviders,
        primary: decisionProviders.decision,
        policy: createRoutingPolicy(task, labels),
        plan,
        strategy,
      };
    }
    // Google without native Decisions (single or multi generative vision model).
    const primaryModel = plan.paper.primaryModel || googleModels.review;
    const reviewModel = plan.paper.reviewModel || null;
    const carbonModel = plan.paper.carbonModel || null;
    const primary = makeGenerativePrimary({
      task,
      isGoogle: true,
      modelId: primaryModel,
      fetcher,
    });
    const modelIds = {
      decision: primaryModel,
      review: reviewModel || '',
      carbon: carbonModel || '',
    };
    const stageLabels = {
      decision: primaryModel,
      review: reviewModel || '',
      carbon: carbonModel || '',
    };
    return {
      providerId: 'ai_studio',
      modelIds,
      labels: stageLabels,
      apiKey,
      primary,
      providers: {
        decision: primary,
        review: makeStageChatOrGemini({
          task,
          stage: 'review',
          isGoogle: true,
          modelId: reviewModel,
          fetcher,
        }),
        carbon: makeStageChatOrGemini({
          task,
          stage: 'carbon',
          isGoogle: true,
          modelId: carbonModel,
          fetcher,
        }),
      },
      policy: createRoutingPolicy(task, {
        decision: primaryModel,
        review: reviewModel || '复核',
        carbon: carbonModel || '终审',
      }),
      plan,
      strategy,
    };
  }

  const profile = (providerConfig?.customProfiles || []).find(
    (p) => p.base === active,
  );
  if (!profile && plan.profileMissing)
    throw new Error('当前选中的自定义供应商配置不存在，请在设置中重新保存');
  const validated = validateProfile(
    profile || { name: plan.providerLabel, base: active, models: plan.models },
  );
  const apiKey = providerConfig?.customKeys?.[validated.base]?.trim() || '';
  if (!apiKey) throw new Error(`请在设置中为 ${validated.name} 填写 API Key`);

  const primaryModel = plan.paper.primaryModel || validated.models.review;
  const reviewModel =
    strategy === 'multi-generative' ? plan.paper.reviewModel : null;
  const carbonModel =
    strategy === 'multi-generative' ? plan.paper.carbonModel : null;
  const primary = makeGenerativePrimary({
    task,
    isGoogle: false,
    base: validated.base,
    modelId: primaryModel,
    fetcher,
  });
  const labels = {
    decision: primaryModel,
    review: reviewModel || '',
    carbon: carbonModel || '',
  };
  const providers = {
    decision: primary,
    review: reviewModel
      ? createChatStageProvider({
          task,
          stage: 'review',
          base: validated.base,
          model: reviewModel,
          fetcher,
        })
      : null,
    carbon: carbonModel
      ? createChatStageProvider({
          task,
          stage: 'carbon',
          base: validated.base,
          model: carbonModel,
          fetcher,
        })
      : null,
  };
  return {
    providerId: validated.base,
    modelIds: {
      decision: primaryModel,
      review: reviewModel || '',
      carbon: carbonModel || '',
    },
    labels,
    apiKey,
    primary,
    providers,
    policy: createRoutingPolicy(task, {
      decision: primaryModel,
      review: reviewModel || '复核',
      carbon: carbonModel || '终审',
    }),
    plan,
    strategy:
      strategy === 'native-routing'
        ? primaryModel && !reviewModel
          ? 'single-model'
          : 'multi-generative'
        : strategy,
  };
}

/**
 * Build a unified per-point breakdown across all stages that produced pointMarks/pointNotes,
 * so the desktop detailed view can render scoring points even on fast-pass or carbon-arbitrated items.
 */
export function buildPointBreakdown({
  scoringPoints = [],
  decision = null,
  review = null,
  carbon = null,
  pointComparison = null,
  route = '',
} = {}) {
  if (!Array.isArray(scoringPoints) || !scoringPoints.length) return [];
  const hasAnyMarks = Boolean(
    decision?.pointMarks || review?.pointMarks || carbon?.pointMarks,
  );
  const hasAnyNotes = Boolean(
    (decision?.pointNotes && Object.keys(decision.pointNotes).length) ||
      (review?.pointNotes && Object.keys(review.pointNotes).length) ||
      (carbon?.pointNotes && Object.keys(carbon.pointNotes).length),
  );
  if (!hasAnyMarks && !hasAnyNotes) return [];

  const cmpById = new Map(
    (pointComparison?.rows || []).map((row) => [row.id, row]),
  );

  return scoringPoints.map(({ id, label, instruction }) => {
    const decisionMark = decision?.pointMarks?.[id] || null;
    const reviewMark = review?.pointMarks?.[id] || null;
    const carbonMark = carbon?.pointMarks?.[id] || null;
    const decisionNote = decision?.pointNotes?.[id] || '';
    const reviewNote = review?.pointNotes?.[id] || '';
    const carbonNote = carbon?.pointNotes?.[id] || '';
    const note = carbonNote || reviewNote || decisionNote || '';

    let status = 'unknown';
    if (route === 'carbon' && carbonMark && carbonMark !== 'unknown') {
      status = carbonMark;
    } else if (cmpById.has(id)) {
      status = cmpById.get(id).status;
    } else if (carbonMark) {
      status = carbonMark;
    } else if (reviewMark) {
      status = reviewMark;
    } else if (decisionMark) {
      status = decisionMark;
    }

    return {
      id,
      label,
      instruction: instruction || '',
      status,
      decisionMark,
      reviewMark,
      carbonMark,
      decisionNote,
      reviewNote,
      carbonNote,
      note,
    };
  });
}

/**
 * Distill a crisp deduction tag (<= 24 chars) for the on-paper score stamp
 * so teachers can glance at the paper and immediately see why points were deducted.
 */
export function summarizeDeduction({
  task,
  maxScore,
  decision,
  review,
  carbon,
  outcome,
}) {
  const finalScore = outcome?.score;
  if (Number.isFinite(finalScore) && finalScore >= maxScore) {
    return '';
  }

  const detailModel =
    carbon || review || (decision?.confidenceKind === 'self' ? decision : null);

  // Uncertain / needs teacher check
  if (!Number.isFinite(finalScore)) {
    if (
      Number.isFinite(decision?.score) &&
      Number.isFinite(review?.score) &&
      decision.score !== review.score
    ) {
      return `分歧 ${decision.score} vs ${review.score} 分`;
    }
    if (detailModel?.cropAffectsScore) return '边缘裁切，请核对';
    if (detailModel && detailModel.legible === false) return '字迹模糊，请核对';
    return '需人工核对';
  }

  // Blank paper
  if (finalScore === 0 && detailModel?.zeroBasis === 'blank') {
    return '未作答/白卷';
  }

  // Prefer missed scoring points if available and concise
  const marks = detailModel?.pointMarks || decision?.pointMarks;
  if (marks && task.scoringPoints?.length) {
    const missedLabels = task.scoringPoints
      .filter((p) => marks[p.id] === 'missed')
      .map((p) => p.label);
    if (missedLabels.length > 0) {
      const tag = `扣：${missedLabels.join('、')}`;
      if (tag.length <= 24) return tag;
      return tag.slice(0, 23) + '…';
    }
  }

  // Extract concise clause from AI reason (avoid leaking fast-pass routing boilerplate as a deduction reason)
  const outcomeReason = String(outcome?.reason || '').trim();
  const isRoutingBoilerplate = /^(?:分档置信度|快判自评|达到自动判分阈值)/.test(
    outcomeReason,
  );
  const rawReason = String(
    detailModel?.reason || (isRoutingBoilerplate ? '' : outcomeReason) || '',
  ).trim();
  if (rawReason) {
    const cleaned = rawReason
      .replace(
        /^(?:根据评分细则[，,：:]?|本题|学生作答|该生作答|答卷|最终判[定分]?[为：:]?)/g,
        '',
      )
      .replace(/\s+/g, ' ')
      .trim();
    // Prefer a clause mentioning error/deduction/missing/wrong
    const clauses = cleaned
      .split(/[。；;！!\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const deductionClause =
      clauses.find((c) => /错|漏|缺|未|扣|不|误|零|0分|无/.test(c)) ||
      clauses[0] ||
      cleaned;
    if (deductionClause.length <= 24) return deductionClause;
    return deductionClause.slice(0, 23) + '…';
  }

  return finalScore === 0
    ? '不得分'
    : `扣 ${Math.round((maxScore - finalScore) * 10) / 10} 分`;
}

/**
 * Grade a single cropped question PNG using the exact Decisions -> Hydrogen -> Carbon routing policy.
 */
export async function gradeSingleQuestion({
  questionDef,
  image,
  config,
  fetcher = fetch,
  signal,
  forceReview = false,
  expectedConfigVersion = '',
  onStage = () => {},
}) {
  const started = performance.now();
  const plan = buildExecutionPlan(config.provider);
  const configVersion = computeExecutionConfigVersion(config.provider);
  if (expectedConfigVersion && expectedConfigVersion !== configVersion) {
    throw Object.assign(
      new Error('模型配置已变更，本批已暂停，未向新供应商或新模型发送试卷'),
      { statusCode: 409, code: 'CONFIG_CHANGED' },
    );
  }
  const strategy = plan.paper?.strategy || 'native-routing';
  if (!plan.paper?.available || strategy === 'unavailable') {
    throw Object.assign(
      new Error(
        (plan.paper?.reason || '当前模型配置缺少阅卷台所需能力') +
          '（未发送试卷）',
      ),
      { statusCode: 409, code: 'CAPABILITY_MISSING' },
    );
  }

  const effectiveRubric =
    questionDef.rubric?.trim() ||
    config.grading?.defaultRubricForAuto ||
    '按标准答案与评分细则客观评分，白卷判 0 分，看不清选 review。';
  const normalizedDef = { ...questionDef, rubric: effectiveRubric };
  const task = buildTaskForQuestion(normalizedDef);
  const backend = resolveBackendForTask(task, config.provider, fetcher);
  const { providers, policy, apiKey, providerId, modelIds, labels } = backend;

  const settings = {
    question: task.question,
    rubric: effectiveRubric,
    mode: config.grading?.mode || 'AUTO',
    threshold: Number(config.grading?.threshold ?? 0.8),
    reviewThreshold: Number(config.grading?.reviewThreshold ?? 0.8),
    pointComparisonEnabled: config.grading?.pointComparisonEnabled !== false,
    reportCropped: false,
  };

  const maxScore = Number(questionDef.maxScore);
  const finalizeResult = ({
    decision,
    review = null,
    carbon = null,
    outcome,
    routing,
    reviewError = '',
    carbonError = '',
    compareForced = false,
    compareRequested = compareForced,
    executionStrategy = strategy,
    resultLabel,
    scoreSource,
    candidateScore,
    singlePrimary = false,
  }) => {
    const pointComparison =
      !singlePrimary &&
      settings.pointComparisonEnabled &&
      task.scoringPoints.length &&
      decision &&
      review
        ? comparePoints(task.scoringPoints, decision, review)
        : null;

    const pointBreakdown = settings.pointComparisonEnabled
      ? buildPointBreakdown({
          scoringPoints: task.scoringPoints,
          decision,
          review,
          carbon,
          pointComparison,
          route: outcome.route,
        })
      : [];

    const score = Number.isFinite(outcome.score) ? outcome.score : null;
    const status =
      score === null
        ? 'needs_review'
        : score >= maxScore
          ? 'full'
          : score === 0
            ? 'zero'
            : 'partial';

    const shortReason = summarizeDeduction({
      task,
      maxScore,
      decision: singlePrimary ? { ...decision, score } : decision,
      review,
      carbon,
      outcome:
        singlePrimary && score === null ? { ...outcome, reason: '' } : outcome,
    });
    const detailModel =
      carbon ||
      review ||
      (singlePrimary || decision?.confidenceKind === 'self' ? decision : null);
    const cand =
      candidateScore !== undefined
        ? candidateScore
        : Number.isFinite(decision?.rawScore)
          ? decision.rawScore
          : Number.isFinite(decision?.score)
            ? decision.score
            : null;

    const fullReason = singlePrimary
      ? score !== null
        ? `模型自评：${decision.reason || outcome.reason || '判分证据一致'}`
        : `${outcome.reason || '待教师确认'}${decision.reason ? `；模型评语：${decision.reason}` : ''}${Number.isFinite(cand) ? `；候选分 ${cand} 分（未采纳为正式分）` : ''}`
      : detailModel?.reason || outcome.reason || '';

    return {
      id: questionDef.id,
      question: questionDef.question,
      title: questionDef.title || '',
      maxScore,
      scoreStep: Number(questionDef.scoreStep || 1),
      score,
      candidateScore: cand,
      status,
      resultLabel:
        resultLabel ||
        (singlePrimary
          ? score !== null
            ? '单模型判分'
            : '待教师确认'
          : score !== null
            ? '模型判分'
            : '待教师确认'),
      scoreSource: scoreSource || (singlePrimary ? '模型自评' : ''),
      executionStrategy,
      shortReason,
      fullReason,
      transcription:
        detailModel?.transcription || decision?.transcription || '',
      route: outcome.route,
      routingReason: routing.reason,
      resolution: outcome.reason,
      compareForced,
      compareRequested,
      rubric: effectiveRubric,
      scoringPoints: task.scoringPoints.map(
        ({ id, label, instruction, requires }) => ({
          id,
          label,
          instruction: instruction || '',
          ...(requires ? { requires } : {}),
        }),
      ),
      providerId,
      modelIds,
      modelLabels: labels,
      policyVersion: plan.policyVersion,
      configVersion,
      decision: {
        score: singlePrimary && Number.isFinite(cand) ? cand : decision.score,
        rawScore: Number.isFinite(decision.rawScore)
          ? decision.rawScore
          : undefined,
        confidence: decision.confidence,
        confidenceKind: decision.confidenceKind || 'prob',
        probabilities: decision.probabilities || null,
        reason: decision.reason || '',
        transcription: decision.transcription || '',
        legible: decision.legible ?? null,
        answerAreaComplete: decision.answerAreaComplete ?? null,
        cropAffectsScore: decision.cropAffectsScore ?? null,
        cropReason: decision.cropReason || '',
        zeroBasis: decision.zeroBasis || '',
        pointMarks: decision.pointMarks || null,
        pointNotes: decision.pointNotes || null,
        elapsedMs: decision.elapsedMs || 0,
      },
      review: review
        ? {
            score: review.score,
            confidence: review.confidence,
            reason: review.reason,
            transcription: review.transcription,
            legible: review.legible,
            answerAreaComplete: review.answerAreaComplete ?? null,
            cropAffectsScore: review.cropAffectsScore ?? null,
            cropReason: review.cropReason || '',
            zeroBasis: review.zeroBasis || '',
            pointMarks: review.pointMarks || null,
            pointNotes: review.pointNotes || null,
            elapsedMs: review.elapsedMs || 0,
          }
        : null,
      carbon: carbon
        ? {
            score: carbon.score,
            confidence: carbon.confidence,
            reason: carbon.reason,
            transcription: carbon.transcription,
            legible: carbon.legible,
            answerAreaComplete: carbon.answerAreaComplete ?? null,
            cropAffectsScore: carbon.cropAffectsScore ?? null,
            cropReason: carbon.cropReason || '',
            zeroBasis: carbon.zeroBasis || '',
            problemType: carbon.problemType || 'none',
            problemConfidence: carbon.problemConfidence ?? null,
            problemEvidence: carbon.problemEvidence || '',
            pointMarks: carbon.pointMarks || null,
            pointNotes: carbon.pointNotes || null,
            elapsedMs: carbon.elapsedMs || 0,
          }
        : null,
      pointComparison,
      pointBreakdown,
      reviewError,
      carbonError,
      elapsedMs: Math.round(performance.now() - started),
    };
  };

  // Strategy 1: Single generative vision model -> strictly ONE primary call per question.
  // Overrides AUTO mode, forceReview and compareAll switches; never calls review or carbon.
  if (strategy === 'single-model') {
    onStage({ stage: 'decision', message: '单模型主评中…' });
    const primary = await (backend.primary || providers.decision).grade(
      image,
      settings,
      apiKey,
      signal,
    );
    signal?.throwIfAborted?.();
    const outcome = policy.singleModelOutcome(primary, settings);
    const routing = {
      required: false,
      code: 'single_model',
      reason: '单模型配置：每题只主评 1 次，无独立复核或自动终审',
    };
    return finalizeResult({
      decision: primary,
      outcome,
      routing,
      compareForced: false,
      compareRequested:
        forceReview === true || config.grading?.compareAll === true,
      executionStrategy: 'single-model',
      scoreSource: '模型自评',
      singlePrimary: true,
      resultLabel: Number.isFinite(outcome.score) ? '单模型判分' : '待教师确认',
    });
  }

  // Strategy 4: Only native Decisions -> only fast-decidable tasks auto-scored, rest human.
  if (strategy === 'decisions-only') {
    onStage({ stage: 'decision', message: '快判中（仅原生快判配置）…' });
    const decision = await providers.decision.grade(
      image,
      settings,
      apiKey,
      signal,
    );
    signal?.throwIfAborted?.();
    const fastRoute = policy.reviewRoute(
      decision,
      { ...settings, mode: 'FAST' },
      { compare: false },
    );
    const accepted =
      !fastRoute.required &&
      !fastRoute.fastHuman &&
      allowsPoints(task, decision.score);
    const outcome = accepted
      ? {
          automatic: true,
          score: decision.score,
          route: 'decision',
          reason: '仅原生快判配置：' + fastRoute.reason,
        }
      : {
          automatic: false,
          score: null,
          route: 'human',
          reason:
            '仅有原生 Decisions 模型（无转录、复核与终审能力），无法判定或把握不足，交教师确认',
        };
    return finalizeResult({
      decision,
      outcome,
      routing: {
        required: false,
        code: 'decisions_only',
        reason: '仅快判，不做复核',
      },
      executionStrategy: 'decisions-only',
      resultLabel: accepted ? '快判判分' : '待教师确认',
    });
  }

  // Strategy 2: Multiple distinct generative vision models without native Decisions ->
  // use only configured distinct models; never reuse primary or review as carbon.
  if (strategy === 'multi-generative') {
    onStage({
      stage: 'decision',
      message: `主评中（${plan.paper.primaryModel}）…`,
    });
    const primaryRes = await (backend.primary || providers.decision).grade(
      image,
      settings,
      apiKey,
      signal,
    );
    signal?.throwIfAborted?.();
    let review = null;
    let reviewError = '';
    const compare = forceReview === true || config.grading?.compareAll === true;
    const routing = policy.reviewRoute(primaryRes, settings, { compare });
    if (routing.required && plan.paper.allowReviewStage && providers.review) {
      onStage({
        stage: 'review',
        message: `独立复核中（${plan.paper.reviewModel}）…`,
        routing,
      });
      try {
        review = await providers.review.grade(image, settings, apiKey, signal);
      } catch (e) {
        if (signal?.aborted) throw e;
        reviewError = e.message;
      }
      signal?.throwIfAborted?.();
    } else if (routing.required && !plan.paper.allowReviewStage) {
      routing.reason =
        routing.reason + '；未配置与主评不同的独立复核模型，直接交教师';
    }

    let outcome = policy.reconcile(primaryRes, review, settings, { compare });
    if (reviewError)
      outcome = {
        automatic: false,
        score: null,
        route: 'human',
        reason: reviewError,
      };
    if (routing.required && !plan.paper.allowReviewStage && !reviewError) {
      outcome = {
        automatic: false,
        score: null,
        route: 'human',
        reason: `${outcome.reason}；无独立复核模型，未重复调用主评模型`,
      };
    }

    let carbon = null;
    let carbonError = '';
    if (!outcome.automatic && settings.mode === 'AUTO') {
      if (plan.paper.allowCarbonStage && providers.carbon) {
        onStage({
          stage: 'carbon',
          message: `独立终审中（${plan.paper.carbonModel}）…`,
          routing,
        });
        try {
          carbon = await providers.carbon.grade(
            image,
            settings,
            apiKey,
            signal,
            [],
          );
        } catch (e) {
          if (signal?.aborted) throw e;
          carbonError = e.message;
        }
        signal?.throwIfAborted?.();
        outcome = policy.resolveFinal(
          carbon,
          settings,
          { captureComplete: true },
          { error: carbonError },
        );
      } else {
        outcome = {
          automatic: false,
          score: null,
          route: 'human',
          reason: `${outcome.reason}；未配置第三个独立终审模型，不用主评或复核模型重复终审，交教师确认`,
        };
      }
    }
    return finalizeResult({
      decision: primaryRes,
      review,
      carbon,
      outcome,
      routing,
      reviewError,
      carbonError,
      executionStrategy: 'multi-generative',
      compareForced: false,
      compareRequested:
        forceReview === true || config.grading?.compareAll === true,
    });
  }

  // Strategy 3: Native Gemini Decisions + generative vision -> legacy routing with
  // independent-model guards (same-model review/carbon never fakes independence).
  const compare = forceReview === true || config.grading?.compareAll === true;

  onStage({ stage: 'decision', message: '快判中…' });
  const decision = await providers.decision.grade(
    image,
    settings,
    apiKey,
    signal,
  );
  signal?.throwIfAborted?.();

  let review = null;
  let reviewError = '';
  const routing = policy.reviewRoute(decision, settings, { compare });

  if (routing.required && plan.paper.allowReviewStage) {
    onStage({ stage: 'review', message: '复核中…', decision, routing });
    try {
      review = await providers.review.grade(image, settings, apiKey, signal);
    } catch (e) {
      if (signal?.aborted) throw e;
      reviewError = e.message;
    }
    signal?.throwIfAborted?.();
  }

  let outcome = policy.reconcile(decision, review, settings, { compare });
  if (reviewError) {
    outcome = {
      automatic: false,
      score: null,
      route: 'human',
      reason: reviewError,
    };
  } else if (routing.required && !plan.paper.allowReviewStage) {
    outcome = {
      automatic: false,
      score: null,
      route: 'human',
      reason:
        '复核模型与快判模型相同或未配置独立复核，不重复调用同一模型，交教师确认',
    };
  }

  let carbon = null;
  let carbonError = '';
  if (!outcome.automatic && settings.mode === 'AUTO') {
    if (plan.paper.allowCarbonStage && providers.carbon) {
      onStage({
        stage: 'carbon',
        message: '终审中…',
        decision,
        review,
        routing,
      });
      try {
        carbon = await providers.carbon.grade(
          image,
          settings,
          apiKey,
          signal,
          [],
        );
      } catch (e) {
        if (signal?.aborted) throw e;
        carbonError = e.message;
      }
      signal?.throwIfAborted?.();
      outcome = policy.resolveFinal(
        carbon,
        settings,
        { captureComplete: true },
        { error: carbonError },
      );
    } else {
      outcome = {
        automatic: false,
        score: null,
        route: 'human',
        reason:
          '未配独立终审模型（终审与快判或复核模型重复/未填），分歧交教师确认',
      };
    }
  }

  return finalizeResult({
    decision,
    review,
    carbon,
    outcome,
    routing,
    reviewError,
    carbonError,
    compareForced: compare,
    compareRequested: compare,
    executionStrategy: 'native-routing',
  });
}

/**
 * Grade all cropped questions on a paper with bounded concurrency, invoking `onProgress` as each starts/updates/finishes.
 */
export async function gradePaperQuestions({
  items,
  config,
  fetcher = fetch,
  signal,
  expectedConfigVersion = '',
  onProgress = () => {},
}) {
  const plan = buildExecutionPlan(config.provider);
  if (!plan.paper?.available) {
    throw Object.assign(
      new Error(
        (plan.paper?.reason || '当前模型配置不能用于阅卷台') + '（未发送试卷）',
      ),
      { statusCode: 409, code: 'CAPABILITY_MISSING' },
    );
  }
  if (
    expectedConfigVersion &&
    expectedConfigVersion !== computeExecutionConfigVersion(config.provider)
  ) {
    throw Object.assign(
      new Error('模型配置已变更，已暂停本批阅卷台任务，未向新端点发送试卷'),
      { statusCode: 409, code: 'CONFIG_CHANGED' },
    );
  }
  const concurrency = Math.max(
    1,
    Math.min(6, Number(config.grading?.concurrency) || 3),
  );
  const results = new Array(items.length);
  let nextIdx = 0;

  async function worker() {
    while (nextIdx < items.length) {
      if (signal?.aborted) return;
      const idx = nextIdx++;
      const { questionDef, image } = items[idx];
      onProgress({
        type: 'question_start',
        index: idx,
        id: questionDef.id,
        question: questionDef.question,
      });
      try {
        const res = await gradeSingleQuestion({
          questionDef,
          image,
          config,
          fetcher,
          signal,
          onStage: (stageInfo) =>
            onProgress({
              type: 'question_stage',
              index: idx,
              id: questionDef.id,
              question: questionDef.question,
              ...stageInfo,
            }),
        });
        if (signal?.aborted) return;
        results[idx] = res;
        onProgress({ type: 'question_done', index: idx, result: res });
      } catch (err) {
        if (signal?.aborted) return;
        const failed = {
          id: questionDef.id,
          question: questionDef.question,
          title: questionDef.title || '',
          maxScore: Number(questionDef.maxScore),
          scoreStep: Number(questionDef.scoreStep || 1),
          score: null,
          status: 'error',
          shortReason: err.message.slice(0, 24),
          fullReason: err.message,
          transcription: '',
          route: 'error',
          resolution: err.message,
          elapsedMs: 0,
        };
        results[idx] = failed;
        onProgress({ type: 'question_done', index: idx, result: failed });
      }
    }
  }

  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    () => worker(),
  );
  await Promise.all(workers);
  return results;
}

export async function testProviderConnections(providerConfig, fetcher = fetch) {
  const active = providerConfig?.active || 'google';
  if (active === 'google') {
    const key = providerConfig?.googleApiKey?.trim() || '';
    if (!key) throw new Error('尚未配置 Google AI Studio API Key');
    const keys = { DECISIONS_API_KEY: key };
    const models = validateGoogleModels(
      providerConfig?.googleModels || DEFAULT_MODEL_IDS,
    );
    return [
      ...(await keyFingerprints(keys)),
      ...(await checkConnections(keys, fetcher, models)),
    ];
  }
  const profile = (providerConfig?.customProfiles || []).find(
    (p) => p.base === active,
  );
  if (!profile) throw new Error('未找到对应的自定义供应商');
  const key = providerConfig?.customKeys?.[profile.base]?.trim() || '';
  if (!key) throw new Error('尚未填写该供应商的 API Key');
  return checkChatModels(validateProfile(profile), key, fetcher);
}

export async function fetchCustomProviderModels(base, apiKey, fetcher = fetch) {
  return listModels(base, apiKey, fetcher);
}
