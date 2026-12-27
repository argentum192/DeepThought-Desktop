import { verdict } from "../daily-rules.js";
import { createMaskPdf, validateMaskLayout } from "../print-mask.js";
import { applyRegistration, isPoint } from "./registration.js";

export const DAILY_CSV_FILENAME = "逐空成绩.csv";
const SIDE_NAMES = Object.freeze({ front: "正面", back: "背面" });

// A page can still match its IndexedDB key while its adjacent sheet changes.
// Compare the full scan relationship, including when the view shows one side.
export function dailyPairingReview(pages, records, confirmed = "") {
  const issues = [];
  const affected = new Set();
  let legacy = 0;
  for (const page of pages) {
    const now = page.pairing;
    const blanks = records.get(page.name);
    if (!now || !blanks?.length) continue;
    const old = blanks[0].pairing;
    let reason;
    if (!old) {
      if (now.single) continue;
      reason = "旧记录，配对未经验证";
      legacy++;
    } else if (old.single !== now.single) {
      reason = "单面与双面模式已切换";
    } else if (old.side !== now.side) {
      reason = "面次已变化";
    } else if (old.partner && old.partner !== now.partner) {
      reason = "原配对页为「" + old.partner + "」";
    } else if (old.partner && (old.partnerMtimeMs !== now.partnerMtimeMs ||
        old.partnerSize !== now.partnerSize)) {
      reason = "配对图片已更新";
    } else {
      // A trailing odd page may acquire its missing side as scanning continues.
      continue;
    }
    affected.add(page.paperNumber);
    const partner = now.single ? "单面" : "现配「" + (now.partner || "缺面") + "」";
    issues.push("第 " + page.paperNumber + " 份「" + page.name + "」：" + reason + "，" + partner);
  }
  const changed = issues.length - legacy;
  const summary = [
    changed && changed + " 页配对变化",
    legacy && legacy + " 页旧记录配对未经验证",
  ].filter(Boolean).join("，");
  // Never persist approval. A different list or another conflict invalidates it.
  const signature = issues.length ? JSON.stringify([
    pages.map((p) => [p.name, p.size, p.mtimeMs, p.pairing]), issues,
  ]) : "";
  return { affected, issues, summary, signature, blocked: Boolean(signature && signature !== confirmed) };
}

export function requireDailyPairing(pages, records, confirmed) {
  // Historical direct encoder callers can supply bare rows without scan metadata.
  // The controller always supplies a token (empty until explicitly confirmed).
  if (confirmed === undefined && !pages.some((p) => records.get(p.name)?.[0]?.pairing)) return;
  const review = dailyPairingReview(pages, records, confirmed);
  if (review.blocked) throw new Error(review.summary + "，请先在逐空批阅中核对配对。");
}

export { isPoint as isValidNormalizedPoint };

function hasValidCoordPair(b) {
  return (
    b !== null &&
    typeof b === "object" &&
    Number.isFinite(b.x) &&
    Number.isFinite(b.y) &&
    b.x >= 0 &&
    b.x <= 1 &&
    b.y >= 0 &&
    b.y <= 1
  );
}

/**
 * Apply fixed preset positions only to blanks the teacher has not manually moved.
 * Only own properties with valid [0,1] coordinates are applied; missing rules never shift.
 */
export function positionBlanks(blanks, sidePositions, { baseline = false } = {}) {
  const fixed = presetBlanks(blanks, sidePositions);
  return applyRegistration(fixed, blanks?.[0]?.pageRegistration, baseline);
}

function presetBlanks(blanks, sidePositions) {
  if (
    !sidePositions ||
    typeof sidePositions !== "object" ||
    Array.isArray(sidePositions) ||
    !Array.isArray(blanks)
  ) {
    return blanks;
  }
  return blanks.map((b) => {
    if (b.moved || !Object.hasOwn(sidePositions, b.id)) return b;
    const point = sidePositions[b.id];
    if (!isPoint(point)) return b;
    return { ...b, x: point[0], y: point[1] };
  });
}

/**
 * Build a preset positions map from visible positions of a saved page.
 * Requires every ruleId to appear once with valid coordinates in [0,1].
 */
export function buildPresetFromBlanks(blanks, ruleIds) {
  if (!Array.isArray(blanks) || !Array.isArray(ruleIds) || !ruleIds.length) {
    throw new Error("本页尚无完整落笔位置，无法复用");
  }
  const byId = new Map();
  for (const b of blanks) {
    if (b && typeof b.id === "string" && !byId.has(b.id)) byId.set(b.id, b);
  }
  if (byId.size !== ruleIds.length || byId.size !== blanks.length) {
    throw new Error("本页空号与评分表不一致或重复，无法复用位置");
  }
  const entries = ruleIds.map((id) => {
    const b = byId.get(id);
    if (!b || !hasValidCoordPair(b)) {
      throw new Error("空号 " + id + " 缺少有效落笔位置，无法复用");
    }
    return [id, [b.x, b.y]];
  });
  return Object.fromEntries(entries);
}

export function canReusePositionsForPage(blanks, ruleIds) {
  try {
    buildPresetFromBlanks(blanks, ruleIds);
    return true;
  } catch {
    return false;
  }
}

export function blanksNeedScoreReview(blanks) {
  return Array.isArray(blanks) && blanks.some((b) => b.score === null || b.score === undefined);
}

export function blanksNeedPositionReview(blanks) {
  return Array.isArray(blanks) && blanks.some((b) => !hasValidCoordPair(b));
}

export function needsReviewBlanks(blanks) {
  return blanksNeedScoreReview(blanks) || blanksNeedPositionReview(blanks);
}

export function pageNeedsScoreReview(page, records, positions) {
  if (!page || !records.has(page.name)) return false;
  return blanksNeedScoreReview(
    positionBlanks(records.get(page.name), positions?.[page.side]),
  );
}

export function pageNeedsPositionReview(page, records, positions) {
  if (!page || !records.has(page.name)) return false;
  return blanksNeedPositionReview(
    positionBlanks(records.get(page.name), positions?.[page.side]),
  );
}

export function pageNeedsReview(page, records, positions) {
  return needsReviewBlanks(
    positionBlanks(records.get(page.name), positions?.[page.side]),
  );
}

export function canExportFullBatch(pages, records, positions) {
  if (!pages.length || pages.length !== records.size) return false;
  return !pages.some((p) => pageNeedsReview(p, records, positions));
}

function escapeCsvCell(value) {
  let text = String(value ?? "");
  if (/^\s*[=+@-]/.test(text)) text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
}

function csvReason(b) {
  const reason = String(b.reason ?? "");
  if (b.audit?.reasonCode === "review_override")
    return "快判 " + b.audit.candidateScore + " 分，采用复核 " + b.audit.reviewScore + " 分。" + reason;
  if (b.audit && !b.audit.reviewModel && b.transcription === "" && !reason.includes("未转录")) {
    return reason ? reason + "（未转录）" : "未转录";
  }
  return reason;
}

/**
 * Build UTF-8 BOM CSV string (12 columns, order, BOM, escaping and formula guard unchanged).
 */
export function buildDailyCsvText(pages, records, confirmedPairing) {
  requireDailyPairing(pages, records, confirmedPairing);
  const rows = [
    [
      "试卷序号",
      "扫描页序",
      "文件名",
      "面次",
      pages[0]?.sideOnly ? "本面得分" : "整卷得分",
      "空号",
      "正误",
      "得分",
      "满分",
      "学生作答",
      "判分依据",
      "人工校正",
    ],
  ];
  for (const page of pages) {
    const count = page.singleSided || page.sideOnly ? 1 : 2;
    const pair = count === 1 ? [page] : pages.slice((page.paperNumber - 1) * 2, page.paperNumber * 2);
    const all = pair.flatMap((p) => records.get(p.name) || []);
    const complete =
      pair.length === count &&
      pair.every((p) => records.has(p.name)) &&
      all.every((b) => b.score !== null && b.score !== undefined);
    const total = complete
      ? Number(all.reduce((sum, b) => sum + b.score, 0).toFixed(6))
      : "未完成";
    const prefix = [
      page.paperNumber,
      page.pageNumber,
      page.name,
      SIDE_NAMES[page.side] || page.side,
      total,
    ];
    const blanks = records.get(page.name);
    if (!blanks) rows.push([...prefix, "", "未评"]);
    else
      for (const b of blanks)
        rows.push([
          ...prefix,
          b.id,
          verdict(b.score, b.max),
          b.score === null || b.score === undefined ? "" : b.score,
          b.max,
          b.transcription || "",
          csvReason(b),
          b.manual ? "是" : "",
        ]);
  }
  return (
    "\uFEFF" + rows.map((row) => row.map(escapeCsvCell).join(",")).join("\r\n")
  );
}

export function maskReadiness(selected, records, positions, allowPending = false) {
  let missing = 0, pending = 0, invalid = 0, blockedPages = 0;
  for (const p of selected) {
    const blanks = positionBlanks(records.get(p.name), positions?.[p.side]);
    let blocked = false;
    if (!blanks?.length) { missing++; blocked = true; }
    for (const b of blanks || []) {
      if (b.score === null) {
        pending++;
        if (allowPending) continue;
        blocked = true;
      }
      if (!hasValidCoordPair(b)) { invalid++; blocked = true; }
      if (b.score === undefined) blocked = true;
    }
    if (blocked) blockedPages++;
  }
  return { missing, pending, invalid, blockedPages };
}

export function defaultMaskOrder(scanMode) {
  return scanMode === "back" ? "reverse" : "forward";
}

// Keep scan identity intact. Reverse sheets, never the front/back order within a sheet.
export function planMaskBatch(pages, maskSide = "both", maskOrder) {
  const first = pages[0];
  // Side-only runs retain their original scan page numbers.
  let firstSide = first?.side;
  if (first?.singleSided) firstSide = "single";
  else if (first?.sideOnly && first.pageNumber === 2)
    firstSide = first.side === "front" ? "back" : "front";
  const reverse = (maskOrder ?? defaultMaskOrder(firstSide)) === "reverse";
  const selected = pages
    .filter((p) => maskSide === "both" || p.side === maskSide)
    .sort((a, b) =>
      (reverse ? b.paperNumber - a.paperNumber : a.paperNumber - b.paperNumber) ||
      Number(a.side === "back") - Number(b.side === "back"),
    );
  // An incomplete pair at the start would shift every subsequent duplex impression.
  const incomplete =
    maskSide === "both" &&
    first?.paperNumber &&
    !first.singleSided &&
    !first.sideOnly &&
    pages.length % 2 &&
    (reverse || firstSide === "back");
  return {
    selected,
    error: incomplete
      ? "末份缺一面，双面套印会错位。请补扫或选择只印一面。"
      : selected.length
        ? ""
        : "没有可打印的扫描页",
  };
}

function maskPages(selected, records, positions) {
  return selected.map((p) => ({
    ...p,
    blanks: positionBlanks(records.get(p.name), positions?.[p.side]),
  }));
}

export function maskLayoutError(selected, records, positions, dimensions, allowPending = false) {
  try {
    validateMaskLayout(maskPages(selected, records, positions), dimensions, { allowPending });
    return "";
  } catch (error) {
    return error.message;
  }
}

/**
 * Build vector-only mask PDF bytes via print-mask.js. Throws (refuses) on missing pages, missing blanks,
 * null scores, invalid coordinates, out-of-bounds marks or bad paper metrics.
 */
export function buildDailyMaskPdfBytes({
  all = true,
  pages,
  maskSide = "both",
  maskOrder,
  currentIndex = 0,
  records,
  positions,
  dimensions,
  allowPending = false,
  confirmedPairing,
}) {
  if (all) requireDailyPairing(pages, records, confirmedPairing);
  const { selected, error } = all
    ? planMaskBatch(pages, maskSide, maskOrder)
    : { selected: [pages[currentIndex]].filter(Boolean) };
  if (error) throw new Error(error);
  return createMaskPdf(maskPages(selected, records, positions), dimensions, { allowPending });
}

export function buildDailyMaskFilename(all, currentPage, maskSide = "both") {
  const batch = "整批" + (SIDE_NAMES[maskSide] || "");
  return (all ? batch : currentPage?.name || "") + "-套印蒙版.pdf";
}

/** Pure check whether current single-page calibration mask can be produced. */
export function canBuildCurrentPageMask(pages, currentIndex, records, positions, dimensions, allowPending = false) {
  const p = pages[currentIndex];
  if (!p || !records.has(p.name)) return false;
  return !maskLayoutError([p], records, positions, dimensions, allowPending);
}
