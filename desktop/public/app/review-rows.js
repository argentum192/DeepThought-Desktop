import { isQueued } from "../daily/cross-review.js";
import { blankAuditText } from "../daily/decision-view.js";
import { isValidNormalizedPoint } from "../daily/output.js";
import { needsTeacher } from "../daily/workspace.js";
import { inkSummary } from "../daily/ink-rules.js";
import { activeInkHints } from "../daily/ink-plan.js";
import { paperInkBlanks } from "../grading/paper-ink.js";
import { buildRestorePlan } from "../grading/record-codec.js";
import { formatSideTag } from "../queue/selectors.js";
import { effectiveScore, hasModelFailure } from "../shared/scores.js";

export const reasonLabels = {
  score: "待教师定分",
  error: "评分失败",
  conflict: "判分冲突",
  queued: "等待跨卷复核",
  position: "缺落笔位置",
  ink: "笔迹分歧",
};

const join = (...parts) => [...new Set(parts.filter(Boolean))].join(" · ");

function rowFor(page, index, id, reasons, question, max, score, basis, answer) {
  const location = join("第 " + page.paperNumber + " 份", "第 " + page.pageNumber + " 页",
    formatSideTag(page.side), page.name);
  return {
    pageNumber: page.pageNumber, side: page.side, name: page.name, index, id,
    // Bind the row to its original scan, including the other side of a duplex sheet.
    scan: JSON.stringify([page.key, page.mtimeMs, page.size, page.pairing]),
    location, reasons, reason: join(...reasons.map((key) => reasonLabels[key])),
    question, points: (score ?? "待定") + " / " + max + " 分",
    basis: join(basis, answer && "作答：" + answer) || "暂无判分依据，请查看原卷。",
  };
}

// Same question IDs and legacy matching as the grading pane. No bitmap is passed,
// so opening the list neither crops pages nor retains images on these rows.
export function paperReviewRows(page, cached, templates, inkHints) {
  if (!cached || (!cached.totals?.unresolved && !inkHints?.size)) return [];
  const record = cached.record || cached;
  const side = record.pairing?.side || record.pageSide;
  if ((record.fileName || cached.name) !== page.name ||
      (record.mtimeMs ?? cached.mtimeMs) !== page.mtimeMs ||
      (["front", "back"].includes(side) && side !== page.side)) return [];
  const { questions, resultsById, manualScoresById } = buildRestorePlan(cached, { templates });
  const hints = inkHints?.size
    ? [...activeInkHints(paperInkBlanks(page, cached, templates), [...inkHints.values()]).values()] : [];
  const rows = [];
  for (const [index, q] of questions.entries()) {
    const result = resultsById[q.id];
    const stored = record.questions?.[index];
    if (!result || stored?.done === false || ["queued", "grading", "pending"].includes(result.status)) continue;
    const score = effectiveScore({ score: result.score, manualScore: manualScoresById[q.id] });
    if (score != null) {
      for (const hint of hints.filter(h => h.questionId === q.id)) {
        rows.push({
          ...rowFor(page, index, q.id, ["ink"],
            join("第 " + (q.question || index + 1) + " 题", q.title,
              hint.count > 1 && "第 " + (hint.part + 1) + " 空"), q.maxScore, score,
            join("保留原分", inkSummary(hint))),
          inkId: hint.id, part: hint.part, rect: hint.rect,
        });
      }
      continue;
    }
    const reasons = hasModelFailure(result) ? ["score", "error"] : ["score"];
    rows.push(rowFor(page, index, q.id, reasons,
      join("第 " + (q.question || index + 1) + " 题", q.title), q.maxScore, null,
      join(result.shortReason, result.fullReason || (!cached.fromPersistedRecord && result.resolution),
        result.pointComparison?.summary || stored?.pointSummary), result.transcription));
  }
  return rows;
}

export function dailyReviewRows(page, blanks = [], inkHints) {
  const rows = [];
  for (const [index, b] of blanks.entries()) {
    const reasons = [];
    if (needsTeacher(b)) {
      reasons.push("score");
      if (b.audit?.reasonCode === "conflict") reasons.push("conflict");
    } else if (isQueued(b)) reasons.push("queued");
    if (!isValidNormalizedPoint([b.x, b.y])) reasons.push("position");
    const hint = inkHints?.get(b.id);
    if (hint) reasons.push("ink");
    if (reasons.length) rows.push(rowFor(page, index, b.id, reasons,
      "第 " + b.id + " 空", b.max, b.score,
      join(hint && "保留原分 · " + inkSummary(hint), blankAuditText(b), b.reason), hint ? "" : b.transcription));
  }
  return rows;
}

export function filterReviewRows(rows, { side, reason, search = "" }) {
  const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return rows.filter((row) => {
    if (side && row.side !== side) return false;
    if (reason && !row.reasons.includes(reason)) return false;
    if (!words.length) return true;
    const text = join(row.location, row.question, row.reason, row.basis).toLowerCase().replace(/\s+/g, "");
    return words.every((word) => text.includes(word));
  });
}

// A resolved row disappears. Remember its physical position, not its filtered index.
export function nextReviewIndex(rows, cursor) {
  if (!rows.length) return -1;
  if (!cursor) return 0;
  const next = rows.findIndex((row) => row.pageNumber > cursor.pageNumber ||
    (row.pageNumber === cursor.pageNumber && (row.index > cursor.index ||
      (row.index === cursor.index && row.part > cursor.part))));
  return next < 0 ? 0 : next;
}
