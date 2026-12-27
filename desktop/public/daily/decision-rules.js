import { parseRules } from "../daily-rules.js";

export const DECISION_MODES = Object.freeze(["detail", "fast", "smart"]);
export const DECISION_ONLY_MODES = Object.freeze(["fast", "smart"]);
export const DEFAULT_DECISION_THRESHOLD = 0.98;
export const MIN_DECISION_THRESHOLD = 0.5;
export const MAX_DECISION_THRESHOLD = 0.99;
export const DEFAULT_DECISION_PREFS = Object.freeze({
  mode: "detail",
  threshold: DEFAULT_DECISION_THRESHOLD,
});
export const LAYOUT_QUESTION_KEY = "layout";
export const LAYOUT_CHOICES = Object.freeze(["match", "mismatch", "unknown"]);
export const MIN_DAILY_BLANKS = 1;
export const MAX_DAILY_BLANKS = 150;
export const MAX_GRID_OPTIONS = 20;
export const REVIEW_BATCH_SIZE = 10;

// Whole-page and cross-paper review must resolve disagreements identically.
export function mergeReviewDecision({ entry, candidateScore }, reviewBlank, policy = "review") {
  const score = reviewBlank?.score;
  if (score == null) return { score: null, route: "human", reasonCode: "review_unknown" };
  if (entry.scale && !entry.scale.includes(score)) {
    return { score: null, route: "human", reasonCode: "off_grid" };
  }
  if (candidateScore !== null && candidateScore !== score) {
    if (policy === "review") return { score, route: "review", reasonCode: "review_override" };
    return { score: null, route: "human", reasonCode: "conflict" };
  }
  return { score, route: "review", reasonCode: "reviewed" };
}

export function badRequest(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

export function isValidDecisionThreshold(value) {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= MIN_DECISION_THRESHOLD &&
    value <= MAX_DECISION_THRESHOLD
  );
}

export function validateDecisionThreshold(value) {
  if (!isValidDecisionThreshold(value)) {
    throw badRequest("快判阈值须为 0.50 至 0.99 之间的数值");
  }
  return value;
}

export function normalizeDecisionPrefs(prefs) {
  const source = prefs && typeof prefs === "object" ? prefs : {};
  const mode = DECISION_MODES.includes(source.mode) ? source.mode : "detail";
  const threshold = isValidDecisionThreshold(source.threshold)
    ? source.threshold
    : DEFAULT_DECISION_THRESHOLD;
  return { mode, threshold };
}

function parseGridMarker(answer, rowNumber, max) {
  const fail = (detail) => {
    throw badRequest(`评分表第 ${rowNumber} 行分档格式有误：${detail}`);
  };
  const m = /^【分档=([^】]*)】([\s\S]*)$/.exec(answer);
  if (!m) fail("应写成【分档=0,…,满分】正文，使用英文逗号并闭合括号");
  const rawItems = m[1].split(",");
  if (m[1].trim() === "" || rawItems.some((s) => s.trim() === "")) {
    fail("分档不得为空项");
  }
  if (rawItems.length < 2 || rawItems.length > MAX_GRID_OPTIONS) {
    fail(`分档分值须为 2 至 ${MAX_GRID_OPTIONS} 个`);
  }
  const numbers = rawItems.map((s) => {
    const token = s.trim();
    if (!/^\d+(?:\.\d+)?$/.test(token)) {
      fail(`无效十进制分值「${token}」（不支持科学计数法、负数或特殊字符）`);
    }
    const n = Number(token);
    if (!Number.isFinite(n) || n < 0 || n > max) fail(`分值越界：${token}`);
    return n;
  });
  if (numbers[0] !== 0) fail("第一项分值必须为 0");
  for (let i = 1; i < numbers.length; i++) {
    if (!(numbers[i] > numbers[i - 1])) fail("分档分值必须严格递增且不得重复");
  }
  if (numbers[numbers.length - 1] !== max) {
    fail(`最后一项分值（${numbers[numbers.length - 1]}）必须等于满分（${max}）`);
  }
  const criteriaText = m[2].trim();
  if (!criteriaText) fail("分档标记后缺少判分正文");
  return { scale: numbers, criteriaText };
}

export function parseDecisionRules(rulesText, { allowMalformedGrid = false } = {}) {
  if (typeof rulesText !== "string") throw badRequest("评分表须为多行文本字符串");
  let parsed;
  try {
    parsed = parseRules(rulesText);
  } catch (err) {
    if (allowMalformedGrid) throw err; // preserve the legacy detail endpoint's base-rule errors
    throw badRequest(err?.message || "评分表格式有误");
  }
  const rawLines = String(rulesText || "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  return parsed.map((r, i) => {
    const line = rawLines[i] || `${r.id} | ${r.max} | ${r.answer}`;
    if (r.answer.startsWith("【分档")) {
      try {
        const { scale, criteriaText } = parseGridMarker(r.answer, i + 1, r.max);
        return { id: r.id, max: r.max, answer: r.answer, line, criteriaText, scale };
      } catch (error) {
        // Older detail clients treated malformed tags as part of the answer.
        // Limit compatibility to that row so every other scale stays enforced.
        if (!allowMalformedGrid || error.statusCode !== 400) throw error;
      }
    }
    return {
      id: r.id,
      max: r.max,
      answer: r.answer,
      line,
      criteriaText: r.answer,
      scale: null,
    };
  });
}

export function choicesForDecisionRule(item) {
  if (item.scale) {
    return [...item.scale.map((_, idx) => `s${idx}`), "unknown"];
  }
  return ["s0", "s1", "partial", "unknown"];
}

export function scoreMapForDecisionRule(item) {
  const pairs = [];
  if (item.scale) {
    item.scale.forEach((score, idx) => pairs.push([`s${idx}`, score]));
    pairs.push(["unknown", null]);
  } else {
    pairs.push(["s0", 0], ["s1", item.max], ["partial", null], ["unknown", null]);
  }
  return new Map(pairs);
}

export function criteriaForDecisionRule(item) {
  const out = {};
  if (item.scale) {
    item.scale.forEach((score, idx) => {
      const key = `s${idx}`;
      if (score === 0) {
        out[key] = `按教师判据「${item.criteriaText}」清楚留空或明确不得分，得 0 分`;
      } else if (idx === item.scale.length - 1) {
        out[key] = `满足教师判据「${item.criteriaText}」的满分条件，得 ${score} 分`;
      } else {
        out[key] = `满足教师判据「${item.criteriaText}」中对应 ${score} 分的部分条件，得 ${score} 分`;
      }
    });
    out.unknown = "判据不足以区分档次、找不到对应空或作答证据不足，选此项（不是 0 分）";
    return out;
  }
  return {
    s0: "清楚留空或按要求明确不得分（0 分）",
    s1: `满足教师要求，得 ${item.max} 分`,
    partial: "按教师规则只能得部分分，需另行核分",
    unknown: "作答位置或判分证据不足",
  };
}

export function instructionsForDecisionRule(item) {
  const subText = Number.isInteger(item.subIndex)
    ? `，本空为该题第 ${item.subIndex} 空`
    : "";
  const common = `找不到对应空、字迹不清、无法按要求判断选 unknown。`;
  if (item.scale) {
    return (
      `只看 ${item.id}${subText}，满分 ${item.max}。本空完整判据：${item.criteriaText}。` +
      `本空只允许按教师给定的分档分值判分，不要自创中间分值；判据不足以区分档次时选 unknown。${common}`
    );
  }
  return `只看 ${item.id}${subText}，满分 ${item.max}。教师要求为${item.criteriaText}。${common}`;
}

export function createDecisionQuestionPlan(rulesText) {
  const rules = parseDecisionRules(rulesText);
  if (rules.length < MIN_DAILY_BLANKS || rules.length > MAX_DAILY_BLANKS) {
    throw badRequest(`每面请设置 ${MIN_DAILY_BLANKS} 至 ${MAX_DAILY_BLANKS} 个答题空`);
  }
  const questionMap = new Map();
  rules.forEach((rule, index) => {
    const key = `b${String(index + 1).padStart(3, "0")}`;
    const entry = {
      key,
      index,
      id: rule.id,
      max: rule.max,
      answer: rule.answer,
      line: rule.line,
      rule,
      scale: rule.scale,
      choices: choicesForDecisionRule(rule),
      scoreByChoice: scoreMapForDecisionRule(rule),
      criteria: criteriaForDecisionRule(rule),
      instructions: instructionsForDecisionRule(rule),
    };
    questionMap.set(key, entry);
  });
  return { rules, questionMap };
}
