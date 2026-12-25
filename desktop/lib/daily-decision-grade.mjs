import {
  DEFAULT_DECISION_THRESHOLD,
  DECISION_ONLY_MODES,
  LAYOUT_QUESTION_KEY,
  badRequest,
  createDecisionQuestionPlan,
  mergeReviewDecision,
  validateDecisionThreshold,
} from "../public/daily/decision-rules.js";
import {
  isDecisionsModel,
  validateGoogleModels,
} from "../engine/adapters/models/gemini/config.js";
import {
  buildDailyDecisionsRequest,
  parseDailyImageDataUrl,
  postDailyDecisions,
  upstreamStageError,
  validateDailyDecisionsResponse,
} from "./daily-decisions.mjs";
import { gradeDailyPage } from "./daily-grade.mjs";

export function validateDecisionProviderConfig(providerConfig, mode) {
  if (!DECISION_ONLY_MODES.includes(mode)) {
    throw badRequest("mode 仅支持 fast 或 smart");
  }
  if (providerConfig?.active !== "google") {
    throw Object.assign(
      new Error("当前供应商不是 Google，极速/智能批阅请切换至 Google 供应商或改用精细模式"),
      { statusCode: 409 },
    );
  }
  const apiKey = String(providerConfig?.googleApiKey || "").trim();
  if (!apiKey) {
    throw Object.assign(new Error("请先在设置中配置 Google AI Studio API Key"), { statusCode: 409 });
  }
  let models;
  try {
    models = validateGoogleModels(providerConfig.googleModels);
  } catch {
    throw Object.assign(new Error("Google 模型配置无效，请在设置中核对模型 ID"), { statusCode: 409 });
  }
  if (!isDecisionsModel(models.decision)) {
    throw Object.assign(
      new Error("决策模型槽须配置原生 Decisions 模型（gemini-decision-1 或 gemini-decision-2）"),
      { statusCode: 409 },
    );
  }
  if (mode === "smart" && (!models.review || isDecisionsModel(models.review))) {
    throw Object.assign(
      new Error("智能模式复核模型槽须为生成式视觉模型，不能填入 Decisions 模型"),
      { statusCode: 409 },
    );
  }
  return { apiKey, decisionModel: models.decision, reviewModel: models.review };
}

/**
 * Pure per-blank routing after response validation and layout gate.
 * Never uses truthiness on scores: 0 is a valid score and candidate.
 */
export function routeDecisionBlanks(questionMap, validatedMap, { mode, threshold }) {
  if (!DECISION_ONLY_MODES.includes(mode)) throw badRequest("mode 仅支持 fast 或 smart");
  validateDecisionThreshold(threshold);
  const entries = [...questionMap.values()].sort((a, b) => a.index - b.index);
  return entries.map((entry) => {
    const ans = validatedMap.get(entry.key);
    const choice = ans.choice;
    const confidence = ans.confidence;
    const mapped = entry.scoreByChoice.get(choice);
    const candidateScore = mapped === undefined ? null : mapped;
    const isNumericChoice = candidateScore !== null;
    if (isNumericChoice && confidence >= threshold) {
      return {
        key: entry.key,
        entry,
        choice,
        confidence,
        candidateScore,
        disposition: "decision",
        score: candidateScore,
        reasonCode: "accepted",
      };
    }
    if (mode === "fast") {
      const reasonCode = !isNumericChoice ? choice : "low_confidence";
      return {
        key: entry.key,
        entry,
        choice,
        confidence,
        candidateScore: isNumericChoice ? candidateScore : null,
        disposition: "human",
        score: null,
        reasonCode,
      };
    }
    return {
      key: entry.key,
      entry,
      choice,
      confidence,
      candidateScore: isNumericChoice ? candidateScore : null,
      disposition: "review",
      score: null,
      reasonCode: null,
    };
  });
}

export { mergeReviewDecision };

const SUBSET_REVIEW_HINT = [
  "本次为快判后的子集合并复核。只返回给定子集评分表中的原始空号，按原始题号查找，逐空独立判分，不得改写或合并题号 id。",
  "若某行答案带【分档=0,…】标记，必须严格只给该分档列出的分值，不得给分档外的中间分；未声明分档的行按教师细则允许合法部分分。",
  "无法辨认、涂改不清或证据不足时分数给 -1（不要猜 0 分）。只依据扫描图片与给定的子集规则独立判断。",
].join("");

function formatCriticalNumber(n) {
  return String(Number(Number(n).toFixed(6)));
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw Object.assign(new Error("请求已中止，本页未保存"), {
      statusCode: 502,
      name: "AbortError",
    });
  }
}

function neutralFastReason(reasonCode, r, threshold) {
  switch (reasonCode) {
    case "accepted":
      return `快判采用 ${r.score} 分档，未转录`;
    case "partial":
      return "快判判断为部分得分，需教师核分，未转录";
    case "unknown":
      return "快判无法确定作答，需教师核分，未转录";
    case "low_confidence":
      return `快判置信度 ${formatCriticalNumber(r.confidence)} 低于阈值 ${formatCriticalNumber(threshold)}，未转录`;
    default:
      return "快判结果需教师确认，未转录";
  }
}

export async function gradeDailyDecisionPage({
  image,
  side,
  rulesText,
  mode,
  threshold,
  deferReview = false,
  conflictPolicy = "review",
  providerConfig,
  fetcher = fetch,
  signal,
}) {
  if (!DECISION_ONLY_MODES.includes(mode)) throw badRequest("mode 仅支持 fast 或 smart");
  if (side !== "front" && side !== "back") throw badRequest("面次 side 须为 front 或 back");
  validateDecisionThreshold(threshold);
  if (!["review", "human"].includes(conflictPolicy)) throw badRequest("冲突处理方式无效");
  if (typeof deferReview !== "boolean" || (deferReview && mode !== "smart")) {
    throw badRequest("只有智能连批可延后复核");
  }
  parseDailyImageDataUrl(image);
  // Parse & validate rules (incl. explicit grids and 1..150) before any provider config/upstream work.
  const { questionMap } = createDecisionQuestionPlan(rulesText);
  const { apiKey, decisionModel, reviewModel } = validateDecisionProviderConfig(providerConfig, mode);

  throwIfAborted(signal);
  const { body } = buildDailyDecisionsRequest({
    image,
    side,
    rulesText,
    model: decisionModel,
  });
  const rawDecision = await postDailyDecisions({ body, apiKey, fetcher, signal });
  const validated = validateDailyDecisionsResponse(rawDecision, questionMap);

  const layout = validated.get(LAYOUT_QUESTION_KEY);
  if (layout.choice !== "match" || layout.confidence < threshold) {
    const detail =
      layout.choice !== "match"
        ? `版面检查结果为 ${layout.choice}（置信度 ${formatCriticalNumber(layout.confidence)}）`
        : `版面匹配置信度 ${formatCriticalNumber(layout.confidence)} 低于阈值 ${formatCriticalNumber(threshold)}`;
    throw Object.assign(
      new Error(`版面核对未通过：${detail}，本页未保存。请核对扫描顺序、面次或空号是否相符，或主动改用精细批阅。`),
      { statusCode: 422 },
    );
  }

  const routed = routeDecisionBlanks(questionMap, validated, { mode, threshold });
  const reviewItems = routed.filter((r) => r.disposition === "review");
  const reviewMap = new Map();
  let reviewCalls = 0;

  if (reviewItems.length > 0 && !deferReview) {
    throwIfAborted(signal);
    const subsetRulesText = reviewItems.map((r) => r.entry.line).join("\n");
    let reviewedBlanks;
    try {
      reviewedBlanks = await gradeDailyPage({
        image,
        rulesText: subsetRulesText,
        fixedPositions: true,
        providerConfig,
        fetcher,
        signal,
        reviewHint: SUBSET_REVIEW_HINT,
      });
    } catch (err) {
      throw upstreamStageError(err, "复核", signal);
    }
    reviewCalls = 1;
    if (!Array.isArray(reviewedBlanks) || reviewedBlanks.length !== reviewItems.length) {
      throw Object.assign(new Error("复核返回空数与子集不符，本页未保存"), { statusCode: 502 });
    }
    for (const rb of reviewedBlanks) reviewMap.set(rb.id, rb);
    if (reviewMap.size !== reviewItems.length || reviewItems.some((r) => !reviewMap.has(r.entry.id))) {
      throw Object.assign(new Error("复核返回空号重复或缺失，本页未保存"), { statusCode: 502 });
    }
  }

  const blanks = routed.map((r) => {
    const reviewed = r.disposition === "review" && !deferReview;
    let merged;
    let transcription;
    let reason;
    let reviewScore = null;
    if (reviewed) {
      const rb = reviewMap.get(r.entry.id);
      merged = mergeReviewDecision(r, rb, conflictPolicy);
      transcription = rb.transcription;
      reason = rb.reason;
      reviewScore = rb.score;
    } else if (r.disposition === "review") {
      merged = { score: null, route: "pending", reasonCode: "queued" };
      transcription = "";
      reason = "等待跨卷复核";
    } else {
      merged = { score: r.score, route: r.disposition, reasonCode: r.reasonCode };
      transcription = "";
      reason = neutralFastReason(r.reasonCode, r, threshold);
    }
    return {
      id: r.entry.id,
      max: r.entry.max,
      answer: r.entry.answer,
      score: merged.score,
      transcription,
      reason,
      x: null,
      y: null,
      audit: {
        v: 1,
        mode,
        threshold,
        decisionModel,
        choice: r.choice,
        candidateScore: r.candidateScore,
        confidence: r.confidence,
        reviewModel: reviewed ? reviewModel : null,
        reviewScore,
        route: merged.route,
        reasonCode: merged.reasonCode,
      },
    };
  });

  const summary = {
    decisionCalls: 1,
    reviewCalls,
    reviewRequested: deferReview ? 0 : reviewItems.length,
    ...(deferReview ? { queued: reviewItems.length } : {}),
    decisionAccepted: blanks.filter((b) => b.audit.route === "decision").length,
    reviewAccepted: blanks.filter((b) => b.audit.route === "review").length,
    human: blanks.filter((b) => b.audit.route === "human").length,
    layoutConfidence: layout.confidence,
  };
  return { blanks, summary };
}

export { DEFAULT_DECISION_THRESHOLD, LAYOUT_QUESTION_KEY, createDecisionQuestionPlan };
