import { makeRequest, interpretResponse, callDecision } from './decisions.js';
import { makeReviewRequest, interpretReview } from './review.js';
import {
  MODELS,
  MODELS_BASE,
  isDecisionsModel,
  normalizeGoogleModelId,
  supportsThinkingBudget,
  supportsThinkingLevel,
  validateGoogleModels,
} from './config.js';
import { postJson } from './transport.js';
import { apiError } from './errors.js';
import { assessmentTask } from '../../../domain/point-comparison.js';

export function createDecisionProvider({ task, fetcher = fetch, modelId = MODELS.decision.id }) {
  return Object.freeze({
    id: modelId,
    makeRequest: (image, settings) => makeRequest(task, image, settings, modelId),
    interpretResponse: (data, threshold) => interpretResponse(task, data, threshold),
    grade: (image, settings, apiKey, signal) =>
      callDecision(task, image, settings, apiKey, fetcher, signal, modelId),
  });
}

export function createReviewProvider({ task, profile = MODELS.review, fetcher = fetch }) {
  return Object.freeze({
    id: profile.id,
    async grade(image, settings, apiKey, signal, precedents = []) {
      if (!apiKey?.trim()) throw new Error('请上传含 DECISIONS_API_KEY 的 AI Studio .env');
      const started = performance.now();
      const stagePrecedents = profile.problemReview === true ? precedents : [];
      const body = makeReviewRequest(task, image, settings, {
        problemReview: profile.problemReview === true,
        precedents: stagePrecedents,
        primary: profile.primary === true,
      });
      body.generationConfig.maxOutputTokens = 8192;
      if (supportsThinkingLevel(profile.id)) {
        // 保留 thinkingConfig: { thinkingLevel: 'LOW' }
      } else if (profile.primary === true && supportsThinkingBudget(profile.id)) {
        body.generationConfig.thinkingConfig = { thinkingBudget: 512 };
      } else {
        delete body.generationConfig.thinkingConfig;
      }
      const response = await postJson({
        url: MODELS_BASE + encodeURIComponent(profile.id) + ':generateContent',
        body,
        apiKey,
        timeoutMs: profile.timeoutMs,
        signal,
        fetcher,
      });
      if (!response.ok) throw await apiError(response, profile.label, [apiKey]);
      const result = interpretReview(
        assessmentTask(task, settings),
        await response.json(),
        profile.label,
        Boolean(profile.problemReview),
        stagePrecedents,
      );
      if (profile.primary) return primaryAssessment(result, started);
      return {
        ...result,
        elapsedMs: Math.round(performance.now() - started),
      };
    },
  });
}

export function primaryAssessment(result, started) {
  const rejectionReasons = [];
  if (!result.legible) rejectionReasons.push('可见证据不足以可靠判读');
  if (result.cropAffectsScore === true) {
    rejectionReasons.push('裁切仍可能改变得分');
  } else if (result.answerAreaComplete === false && !result.cropReason.trim()) {
    rejectionReasons.push('未确认裁切不影响得分或缺少依据');
  }
  const sufficient = rejectionReasons.length === 0;
  return {
    ...result,
    score: sufficient ? result.score : null,
    ...(rejectionReasons.length > 0 && {
      evidenceRejected: true,
      evidenceRejectionReason: rejectionReasons.join('；'),
      rawScore: result.score,
    }),
    confidenceKind: 'self',
    elapsedMs: Math.round(performance.now() - started),
  };
}
export function createGeminiStageProvider({ task, stage, modelId, fetcher = fetch }) {
  if (!Object.hasOwn(MODELS, stage)) throw new Error(`未知模型阶段：${stage}`);
  const id = normalizeGoogleModelId(modelId ?? MODELS[stage].id);
  if (!id || !/^[\w.-]{1,200}$/.test(id)) throw new Error('请填写有效的 Google 模型 ID');
  if (stage === 'decision' && isDecisionsModel(id))
    return createDecisionProvider({ task, fetcher, modelId: id });
  if (stage !== 'decision' && isDecisionsModel(id))
    return Object.freeze({
      id,
      async grade() {
        throw new Error(
          `Decisions 分类模型（${id}）仅支持快判分档，不能用于独立复核或终审，请改选生成式视觉模型`,
        );
      },
    });
  const customModel = id !== MODELS[stage].id;
  const profile = {
    ...MODELS[stage],
    id,
    customModel,
    timeoutMs:
      stage === 'decision' && customModel ? MODELS.review.timeoutMs : MODELS[stage].timeoutMs,
    primary: stage === 'decision',
    label: customModel ? id : MODELS[stage].label,
  };
  return createReviewProvider({ task, profile, fetcher });
}

export function createGeminiProviders({ task, fetcher = fetch, models }) {
  const ids = validateGoogleModels(models);
  return Object.freeze(
    Object.fromEntries(
      Object.entries(ids).map(([stage, id]) => [
        stage,
        createGeminiStageProvider({ task, stage, modelId: id, fetcher }),
      ]),
    ),
  );
}
