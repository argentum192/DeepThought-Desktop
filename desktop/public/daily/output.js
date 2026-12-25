import { verdict } from "../daily-rules.js";
import { createMaskPdf } from "../print-mask.js";

export const DAILY_CSV_FILENAME = "逐空成绩.csv";
const SIDE_NAMES = Object.freeze({ front: "正面", back: "背面" });

export function isValidNormalizedPoint(point) {
  return (
    Array.isArray(point) &&
    point.length === 2 &&
    point.every(
      (v) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1,
    )
  );
}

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
export function positionBlanks(blanks, sidePositions) {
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
    if (!isValidNormalizedPoint(point)) return b;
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
export function buildDailyCsvText(pages, records) {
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
}) {
  const { selected, error } = all
    ? planMaskBatch(pages, maskSide, maskOrder)
    : { selected: [pages[currentIndex]].filter(Boolean) };
  if (error) throw new Error(error);
  const maskPages = selected.map((p) => ({
    ...p,
    blanks: positionBlanks(records.get(p.name), positions?.[p.side]),
  }));
  return createMaskPdf(maskPages, dimensions, { allowPending });
}

export function buildDailyMaskFilename(all, currentPage, maskSide = "both") {
  const batch = "整批" + (SIDE_NAMES[maskSide] || "");
  return (all ? batch : currentPage?.name || "") + "-套印蒙版.pdf";
}

/** Pure check whether current single-page calibration mask can be produced. */
export function canBuildCurrentPageMask(pages, currentIndex, records, positions, dimensions, allowPending = false) {
  const p = pages[currentIndex];
  if (!p || !records.has(p.name)) return false;
  try {
    buildDailyMaskPdfBytes({
      all: false,
      pages,
      currentIndex,
      records,
      positions,
      dimensions,
      allowPending,
    });
    return true;
  } catch {
    return false;
  }
}
