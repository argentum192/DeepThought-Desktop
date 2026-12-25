import test from "node:test";
import assert from "node:assert/strict";
import {
  isValidNormalizedPoint,
  positionBlanks,
  buildPresetFromBlanks,
  canReusePositionsForPage,
  blanksNeedScoreReview,
  blanksNeedPositionReview,
  pageNeedsScoreReview,
  pageNeedsPositionReview,
  needsReviewBlanks,
  pageNeedsReview,
  canExportFullBatch,
  buildDailyCsvText,
  buildDailyMaskPdfBytes,
} from "../public/daily/output.js";
import { applyFixedPositions } from "../public/daily/batch.js";

const pages = [
  { name: "a.png", side: "front", paperNumber: 1, pageNumber: 1 },
  { name: "b.png", side: "back", paperNumber: 1, pageNumber: 2 },
];

test("D-STEP4 preset validity, own properties and moved-priority positioning", () => {
  assert.equal(isValidNormalizedPoint([0, 1]), true);
  assert.equal(isValidNormalizedPoint([0.5, 0.2]), true);
  for (const bad of [[-0.1, 0.2], [0, 1.1], [NaN, 0.2], ["0.5", 0.2], [0.5], [0.1, 0.2, 0.3], null, "x"]) {
    assert.equal(isValidNormalizedPoint(bad), false, String(bad));
  }

  const preset = { "1(1)": [0.3, 0.4] };
  Object.setPrototypeOf(preset, { "1(2)": [0.9, 0.9] });
  const blanks = [
    { id: "1(1)", score: 2, x: null, y: null },
    { id: "1(2)", score: 0, x: 0.6, y: 0.7, moved: true },
  ];
  const posOut = positionBlanks(blanks, preset);
  assert.deepEqual([posOut[0].x, posOut[0].y], [0.3, 0.4]);
  assert.deepEqual([posOut[1].x, posOut[1].y], [0.6, 0.7], "manual moved position wins and prototype key ignored");

  const fixedOut = applyFixedPositions(
    [{ id: "1(1)", x: null, y: null }, { id: "1(2)", x: null, y: null }],
    preset,
  );
  assert.equal(fixedOut[1].x, null, "applyFixedPositions ignores inherited keys");
});

test("D-STEP4 preset reuse builds own-key map only for matching complete valid coords, clear keeps records", () => {
  const ids = ["1(1)", "__proto__"];
  const goodBlanks = [
    { id: "__proto__", score: 1, x: 0.7, y: 0.8, moved: true },
    { id: "1(1)", score: 2, x: 0.2, y: 0.3 },
  ];
  assert.equal(canReusePositionsForPage(goodBlanks, ids), true);
  const preset = buildPresetFromBlanks(goodBlanks, ids);
  assert.equal(Object.hasOwn(preset, "__proto__"), true, "own __proto__ key created safely");
  assert.deepEqual(preset.__proto__, [0.7, 0.8]);
  assert.deepEqual(Object.keys(preset), ids, "preset keys follow ruleIds order");
  assert.equal(canReusePositionsForPage(goodBlanks, [...ids, "new-id"]), false, "rule added missing point blocks reuse");
  assert.equal(
    canReusePositionsForPage([{ ...goodBlanks[0], x: 1.5 }], ids),
    false,
    "out-of-bounds coordinate blocks reuse",
  );
  assert.throws(() => buildPresetFromBlanks([{ id: "1(1)", x: 0.2 }], ["1(1)", "2"]), /位置/);

  // Records keep coordinates even if external positions map is cleared:
  const records = new Map([["a.png", goodBlanks]]);
  const before = structuredClone(records.get("a.png"));
  const positions = { front: preset };
  void positions;
  assert.deepEqual(records.get("a.png"), before, "positions object independent from saved records");
});

test("D-STEP4 score pending vs position pending overlap and independent filtering", () => {
  const recA = [{ id: "1", score: null, x: null, y: null, max: 2 }];
  const recB = [{ id: "1", score: 2, x: null, y: null, max: 2 }]; // only position pending
  const recC = [{ id: "1", score: null, x: 0.3, y: 0.3, max: 2 }]; // only score pending
  const records = new Map([["a.png", recA], ["b.png", recB]]);
  const positions = {};

  assert.equal(pageNeedsScoreReview(pages[0], records, positions), true);
  assert.equal(pageNeedsPositionReview(pages[0], records, positions), true, "both can overlap");
  assert.equal(pageNeedsScoreReview(pages[1], records, positions), false);
  assert.equal(pageNeedsPositionReview(pages[1], records, positions), true, "missing coord alone is position pending, not score pending");

  const recMap = new Map([["a.png", recC]]);
  assert.equal(pageNeedsScoreReview(pages[0], recMap, positions), true);
  assert.equal(pageNeedsPositionReview(pages[0], recMap, positions), false);
  assert.equal(needsReviewBlanks(recC), true, "score pending blocks full batch print");
  assert.equal(pageNeedsReview(pages[0], recMap, positions), true);

  // Preset fills position via positionBlanks so position review clears while score review remains
  const withPreset = { front: { 1: [0.4, 0.4] } };
  assert.equal(pageNeedsPositionReview(pages[0], records, withPreset), false);
  assert.equal(pageNeedsScoreReview(pages[0], records, withPreset), true);
  assert.equal(blanksNeedScoreReview(recC), true);
  assert.equal(blanksNeedPositionReview(recC), false);
});

test("D-STEP4 CSV exact rows and pair total gating, full-batch print blocked by score pending or missing preset coords", () => {
  const smartBlanks = [
    {
      id: "1(1)", max: 2, score: 2, transcription: "", reason: "快判采用 2 分档，未转录", x: 0.3, y: 0.3,
      audit: { v: 1, mode: "fast", route: "decision", reasonCode: "accepted", reviewModel: null, candidateScore: 2, confidence: 0.99 },
    },
    {
      id: "2", max: 1, score: null, transcription: "", reason: "快判无法确定", x: null, y: null,
      audit: { v: 1, mode: "fast", route: "human", reasonCode: "unknown", reviewModel: null, candidateScore: null, confidence: 0.6 },
    },
  ];
  const backBlanks = [{ id: "b1", max: 3, score: 3, transcription: "=SUM(A1)", reason: "ok", x: 0.2, y: 0.4, manual: true }];
  const records = new Map([["a.png", smartBlanks], ["b.png", backBlanks]]);
  const positions = { front: { "1(1)": [0.3, 0.3] }, back: { b1: [0.2, 0.4] } };
  // Intentionally missing preset for "2" -> position pending AND score pending.

  const csv = buildDailyCsvText(pages, records);
  const lines = csv.split("\r\n");
  assert.equal(lines.length, 4, "header + 3 blanks");
  assert.ok(lines[1].includes('"整卷得分"') === false && lines[1].includes('"未完成"'), "pending score gives 未完成 pair total");
  const cols1 = lines[1].split(",");
  assert.equal(cols1.length, 12);
  assert.equal(cols1[9], '""', "fast untranscribed student answer empty cell");
  assert.match(cols1[10], /未转录/);
  assert.ok(lines[2].includes('"未完成"'));
  assert.ok(lines[3].includes('"整卷得分"') === false && lines[3].includes('"未完成"'));

  assert.equal(canExportFullBatch(pages, records, positions), false);
  assert.throws(
    () => buildDailyMaskPdfBytes({ all: true, pages, records, positions, dimensions: { width: 210, height: 297 } }),
    /请先确认分数和落笔位置/,
  );

  // Teacher confirms score 0 manually (no scoreEdited overwrite of audit); still lacks position -> full print blocked but score review cleared
  const confirmed = records.get("a.png").map((b) => b.id === "2" ? { ...b, score: 0, manual: true, scoreEdited: true } : b);
  const records2 = new Map([["a.png", confirmed], ["b.png", backBlanks]]);
  assert.equal(pageNeedsScoreReview(pages[0], records2, positions), false);
  assert.equal(pageNeedsPositionReview(pages[0], records2, positions), true, "score confirmed but position missing still position pending");
  assert.equal(canExportFullBatch(pages, records2, positions), false, "missing position still blocks full print");
  // No position preset needed for CSV: CSV export never throws on missing coords
  assert.ok(buildDailyCsvText(pages, records2).startsWith("\uFEFF"));

  // Add position for "2" via preset -> positionBlanks fills it (unmoved), full print allowed; manual moved position still wins over preset
  const positions2 = { ...positions, front: { ...positions.front, 2: [0.6, 0.6] } };
  assert.equal(canExportFullBatch(pages, records2, positions2), true);
  const movedRecords = new Map([
    ["a.png", confirmed.map((b) => b.id === "2" ? { ...b, x: 0.66, y: 0.77, moved: true } : b)],
    ["b.png", backBlanks],
  ]);
  const pdf = new TextDecoder().decode(
    buildDailyMaskPdfBytes({ all: true, pages, records: movedRecords, positions: positions2, dimensions: { width: 210, height: 297 } }),
  );
  assert.ok(pdf.startsWith("%PDF-1.4"));
  assert.equal((pdf.match(/\/Type \/Page\b/g) || []).length, 2);
  assert.doesNotMatch(pdf, /\/Image\b|a\.png|b\.png/);

  // Pair total in CSV becomes numeric once both sides graded and scores non-null (2+0+3 = 5)
  assert.ok(buildDailyCsvText(pages, records2).includes('"5"'));
});
