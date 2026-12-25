import { allowsPoints } from '../domain/task-spec.js';

export const PROBLEM_THRESHOLD = 0.98;
export const AUTO_TRUST_REVIEW_THRESHOLD = 0.9;

// No DOM, storage, network or active-task imports. All decisions use the supplied task.
export function createRoutingPolicy(
  task,
  labels = { decision: 'Decisions', review: 'Hydrogen', carbon: 'Carbon' },
) {
  function evidenceSufficient(review) {
    if (!review || review.cropAffectsScore === true) return false;
    if (review.answerAreaComplete === true) return true;
    return (
      review.answerAreaComplete === false &&
      review.cropAffectsScore === false &&
      typeof review.cropReason === 'string' &&
      review.cropReason.trim().length > 0
    );
  }
  function reviewFailure(review, settings) {
    if (!review) return '无有效模型结果';
    const reasons = [];
    if (!allowsPoints(task, review.score)) reasons.push('未给出确定分数');
    if (review.pointMarksConflict)
      reasons.push(review.pointMarksConflictReason || '得分点明细与总分矛盾');
    if (!review.legible) reasons.push('可见证据不足以可靠判读');
    if (!evidenceSufficient(review))
      reasons.push(
        review.cropAffectsScore === true
          ? '裁切仍可能改变得分'
          : '未确认裁切不影响得分或缺少依据',
      );
    if (review.confidence < settings.reviewThreshold)
      reasons.push(
        `自评 ${(review.confidence * 100).toFixed(1)}% 低于门槛 ${(settings.reviewThreshold * 100).toFixed(1)}%`,
      );
    return reasons.join('；');
  }
  function carbonOutcome(review, settings) {
    const reliable =
      review &&
      allowsPoints(task, review.score) &&
      !review.pointMarksConflict &&
      review.legible &&
      evidenceSufficient(review) &&
      review.confidence >= settings.reviewThreshold;
    return {
      automatic: !!reliable,
      score: reliable ? review.score : null,
      route: reliable ? 'carbon' : 'unresolved',
      reason: reliable
        ? review.answerAreaComplete
          ? `${labels.carbon} 独立终审通过`
          : `${labels.carbon} 独立终审通过：裁切不影响确定得分；${review.cropReason}`
        : `${labels.carbon} 终审未通过：${reviewFailure(review, settings)}；已停止，未提交`,
    };
  }

  function reviewRoute(decision, settings, { compare = false } = {}) {
    const pct = (n) => `${(n * 100).toFixed(1)}%`;
    const confidenceLabel =
      decision.confidenceKind === 'self' ? '快判自评' : '分档置信度';
    if (compare)
      return {
        required: true,
        code: 'comparison',
        reason: '本次为强制双模型对照试判（不提交）',
      };
    if (settings.mode === 'FAST') {
      if (!allowsPoints(task, decision.score)) {
        if (decision.evidenceRejected === true) {
          return {
            required: false,
            fastHuman: true,
            code: 'evidence_insufficient',
            reason: `${labels.decision} 证据未通过核验（${decision.evidenceRejectionReason || '证据不足'}）`,
          };
        }
        return {
          required: false,
          fastHuman: true,
          code: 'undecidable',
          reason: `${labels.decision} 选择无法确定分数`,
        };
      }
      if (decision.pointMarksConflict)
        return {
          required: false,
          fastHuman: true,
          code: 'point_conflict',
          reason: `${labels.decision} 得分点与总分矛盾（${decision.pointMarksConflictReason || '明细不一致'}）`,
        };
      if (decision.confidence < settings.threshold)
        return {
          required: false,
          fastHuman: true,
          code: 'low_confidence',
          reason: `${confidenceLabel} ${pct(decision.confidence)} 低于阈值 ${pct(settings.threshold)}`,
        };
      return {
        required: false,
        code: 'high_confidence',
        reason: `${confidenceLabel} ${pct(decision.confidence)} ≥ ${pct(settings.threshold)}，FAST 模式直接采用快判`,
      };
    }
    if (!allowsPoints(task, decision.score)) {
      if (decision.evidenceRejected === true) {
        return {
          required: true,
          code: 'evidence_insufficient',
          reason: `${labels.decision} 证据未通过核验（${decision.evidenceRejectionReason || '证据不足'}）`,
        };
      }
      return {
        required: true,
        code: 'undecidable',
        reason: `${labels.decision} 选择无法确定分数`,
      };
    }
    if (decision.pointMarksConflict)
      return {
        required: true,
        code: 'point_conflict',
        reason: `${labels.decision} 得分点与总分矛盾（${decision.pointMarksConflictReason || '明细不一致'}）`,
      };
    if (decision.confidence < settings.threshold)
      return {
        required: true,
        code: 'low_confidence',
        reason: `${confidenceLabel} ${pct(decision.confidence)} 低于阈值 ${pct(settings.threshold)}`,
      };
    if (
      decision.confidenceKind === 'self' &&
      settings.requireReviewForNonDecision === true
    )
      return {
        required: true,
        code: 'self_confidence_review',
        reason: `${labels.decision} 为非决策模型，按安全策略调用 ${labels.review} 独立复核`,
      };
    return {
      required: false,
      code: 'high_confidence',
      reason: `${confidenceLabel} ${pct(decision.confidence)} ≥ ${pct(settings.threshold)}，跳过 ${labels.review}`,
    };
  }

  function reconcile(decision, review, settings, { compare = false } = {}) {
    const route = reviewRoute(decision, settings, { compare });
    if (route.fastHuman && !review)
      return {
        automatic: false,
        score: null,
        route: 'human',
        reason: 'FAST 模式仅使用快判，无法自动判断，请人工定分',
      };
    if (!route.required && !review)
      return {
        automatic: true,
        score: decision.score,
        route: 'decision',
        reason: route.reason,
      };
    if (!review)
      return {
        automatic: false,
        score: null,
        route: 'human',
        reason: '等待独立复核',
      };
    const reliable =
      !review.pointMarksConflict &&
      review.legible &&
      evidenceSufficient(review) &&
      review.confidence >= settings.reviewThreshold;
    if (decision.score !== null && decision.score === review.score && reliable)
      return {
        automatic: true,
        score: decision.score,
        route: 'agreement',
        reason: review.answerAreaComplete
          ? `${labels.decision} 与 ${labels.review} 分数一致`
          : `${labels.decision} 与 ${labels.review} 分数一致，裁切不影响确定得分；${review.cropReason}`,
      };
    const zeroReason = task.zeroException(review);
    const blockedBySelfEvidence =
      decision.confidenceKind === 'self' &&
      (decision.cropAffectsScore === true ||
        (Number.isFinite(decision.rawScore) && decision.rawScore > 0));
    if (
      decision.score === null &&
      review.score === 0 &&
      reliable &&
      zeroReason &&
      !blockedBySelfEvidence
    )
      return {
        automatic: true,
        score: 0,
        route: 'review_zero',
        reason: `${labels.review} 确认${zeroReason}，按细则自动判0分`,
      };
    const highReviewThreshold = Math.max(
      settings.reviewThreshold,
      AUTO_TRUST_REVIEW_THRESHOLD,
    );
    if (
      settings.mode === 'AUTO' &&
      settings.autoTrustHighReview === true &&
      decision.score !== null &&
      allowsPoints(task, review.score) &&
      decision.score !== review.score &&
      reliable &&
      Number.isFinite(review.confidence) &&
      review.confidence >= highReviewThreshold
    ) {
      const pctText = `${(review.confidence * 100).toFixed(1)}%`;
      const barText = `${Math.round(highReviewThreshold * 100)}%`;
      return {
        automatic: true,
        score: review.score,
        route: 'review_override',
        reason: review.answerAreaComplete
          ? `${labels.decision} 与 ${labels.review} 分数不一致，但 ${labels.review} 把握 ${pctText} ≥ ${barText}，跳过 ${labels.carbon} 直接采用复核分`
          : `${labels.decision} 与 ${labels.review} 分数不一致，但 ${labels.review} 把握 ${pctText} ≥ ${barText}，裁切不影响确定得分（${review.cropReason}），跳过 ${labels.carbon} 直接采用复核分`,
      };
    }
    return {
      automatic: false,
      score: null,
      route: 'human',
      reason:
        decision.score === null
          ? decision.evidenceRejected
            ? `${labels.decision} 证据未通过核验（${decision.evidenceRejectionReason || '证据不足'}）`
            : `${labels.decision} 未给出确定分档`
          : decision.score !== review.score
            ? '两个模型分数不一致'
            : `${labels.review} 复核未通过：${reviewFailure(review, settings)}`,
    };
  }

  function problemOutcome(carbon, settings, item) {
    const eligible =
      settings.mode === 'AUTO' &&
      settings.reportCropped === true &&
      item?.captureComplete === true &&
      carbon?.score === null &&
      carbon.answerAreaComplete === false &&
      carbon.cropAffectsScore === true &&
      carbon.problemType === 'card_crop' &&
      Number.isFinite(carbon.problemConfidence) &&
      carbon.problemConfidence >= PROBLEM_THRESHOLD &&
      carbon.problemConfidence <= 1 &&
      typeof carbon.problemEvidence === 'string' &&
      carbon.problemEvidence.trim().length > 0 &&
      typeof carbon.cropReason === 'string' &&
      carbon.cropReason.trim().length > 0;
    return eligible
      ? {
          automatic: false,
          reportProblem: true,
          score: null,
          route: 'problem',
          reason: `${labels.carbon}确认答题卡裁缺且无法判分，把握${Math.floor(carbon.problemConfidence * 10000) / 100}%（门槛98%），上报原因：图像不完整。${carbon.problemEvidence}`,
        }
      : null;
  }

  function resolveFinal(carbon, settings, item, { error = '' } = {}) {
    let outcome = carbonOutcome(carbon, settings);
    if (!outcome.automatic) {
      outcome = problemOutcome(carbon, settings, item) || outcome;
      if (!outcome.reportProblem && carbon?.problemType === 'card_crop') {
        const pct = Number.isFinite(carbon.problemConfidence)
          ? `${Math.floor(carbon.problemConfidence * 10000) / 100}%`
          : '未知';
        outcome.reason += `；裁缺上报把握 ${pct}，未满足固定98%及证据条件，不自动上报`;
      }
    }
    if (error) outcome.reason = `${error}；AUTO 已停止，未提交`;
    return outcome;
  }
  function resolvePrecedent(carbon, settings, references, error) {
    if (
      carbon?.precedent?.id &&
      references.some((p) => p.id === carbon.precedent.id)
    ) {
      const final = carbonOutcome(carbon, settings);
      if (final.automatic)
        return {
          ...final,
          reason: `${final.reason}（沿用判例 ${carbon.precedent.id}）`,
        };
    }
    const failure = reviewFailure(carbon, settings);
    const cause =
      error ||
      (carbon && !carbon.precedent?.id
        ? failure
          ? `没有可沿用的判例（${failure}）`
          : '没有可沿用的判例'
        : failure || '没有可沿用的判例');
    return {
      automatic: false,
      score: null,
      route: 'human',
      reason: cause + '，请人工定分',
    };
  }
  /**
   * Single generative vision model path: adopt only when clearly legible, crop does
   * not affect score, score is in valid scale and pointMarks do not conflict, AND
   * generative self-assessment passes the reviewThreshold gate. Never called twice
   * to imitate review or carbon; uncertain items keep candidateScore but score=null.
   */
  function singleModelOutcome(assessment, settings) {
    const rawCandidate = assessment?.rawScore;
    const candidateScore = Number.isFinite(rawCandidate)
      ? rawCandidate
      : Number.isFinite(assessment?.score)
        ? assessment.score
        : null;
    const asScored = { ...(assessment || {}), score: candidateScore };
    const reliable =
      allowsPoints(task, candidateScore) &&
      !assessment?.pointMarksConflict &&
      assessment?.legible === true &&
      evidenceSufficient(assessment) &&
      Number.isFinite(assessment?.confidence) &&
      assessment.confidence >= settings.reviewThreshold;
    if (reliable) {
      return {
        automatic: true,
        score: candidateScore,
        candidateScore,
        route: 'single_model',
        scoreSource: '模型自评',
        reason:
          assessment.answerAreaComplete !== false
            ? `模型自评通过（自评 ${(assessment.confidence * 100).toFixed(1)}%）：可辨、裁切与分档核对一致`
            : `模型自评通过（自评 ${(assessment.confidence * 100).toFixed(1)}%）：裁切不影响确定得分（${assessment.cropReason}）`,
      };
    }
    const why =
      reviewFailure(asScored, settings) ||
      assessment?.evidenceRejectionReason ||
      '证据不足';
    return {
      automatic: false,
      score: null,
      candidateScore,
      route: 'human',
      scoreSource: '模型自评',
      reason: `待教师确认（模型自评未达放行条件）：${why}`,
    };
  }

  return Object.freeze({
    evidenceSufficient,
    carbonOutcome,
    reviewRoute,
    reconcile,
    problemOutcome,
    resolveFinal,
    resolvePrecedent,
    singleModelOutcome,
  });
}
