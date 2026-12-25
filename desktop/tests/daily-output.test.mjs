import test from "node:test";
import assert from "node:assert/strict";
import { dailyScanPages, scanOrder } from "../public/scan-order.js";
import { createMaskPdf, maskPreview, pageAccuracy } from "../public/print-mask.js";
import {
  positionBlanks,
  needsReviewBlanks,
  canExportFullBatch,
  buildDailyCsvText,
  planMaskBatch,
  buildDailyMaskPdfBytes,
  buildDailyMaskFilename,
} from "../public/daily/output.js";

const b1 = {
  id: "1",
  max: 2,
  score: 2,
  x: 0.5,
  y: 0.5,
  transcription: "A",
  reason: "对",
};
const b2 = {
  id: "2",
  max: 3,
  score: 1,
  x: 0.4,
  y: 0.4,
  transcription: "=SUM(A1)",
  reason: '含,引号"与\n换行',
  manual: true,
};

test("D02 positionBlanks: manual moved positions win over preset positions, preset applies to unmoved only", () => {
  const preset = { 1: [0.1, 0.2], 2: [0.9, 0.8] };
  const bMoved = { ...b1, id: "2", moved: true, x: 0.55, y: 0.66 };
  const out = positionBlanks([b1, bMoved], preset);
  assert.deepEqual([out[0].x, out[0].y], [0.1, 0.2]);
  assert.deepEqual([out[1].x, out[1].y], [0.55, 0.66]);
  assert.equal(positionBlanks(undefined, preset), undefined);
});

test("D02 print readiness gating rejects ungraded pages, unresolved scores, missing or out-of-bounds coordinates", () => {
  const pages = scanOrder([{ name: "a.jpg" }, { name: "b.jpg" }], "front");
  const complete = new Map(pages.map((p) => [p.name, [b1]]));
  const positions = { front: { 1: [0.4, 0.4] }, back: { 1: [0.45, 0.45] } };
  assert.equal(canExportFullBatch(pages, complete, positions), true);

  assert.equal(
    canExportFullBatch(pages, new Map([[pages[0].name, [b1]]]), positions),
    false,
    "ungraded page blocks export",
  );

  const unresolved = new Map(
    pages.map((p) => [p.name, [{ ...b1, score: null }]]),
  );
  assert.equal(canExportFullBatch(pages, unresolved, positions), false);
  assert.equal(needsReviewBlanks(unresolved.get(pages[0].name)), true);

  const missingCoord = new Map(
    pages.map((p) => [p.name, [{ ...b1, x: null, y: null }]]),
  );
  assert.throws(
    () =>
      buildDailyMaskPdfBytes({
        all: true,
        pages,
        records: missingCoord,
        positions: {},
        dimensions: { width: 210, height: 297 },
      }),
    /请先确认分数和落笔位置/,
  );
  const outOfBounds = new Map(
    pages.map((p) => [p.name, [{ ...b1, x: 0.99, y: 0.99 }]]),
  );
  assert.throws(
    () =>
      buildDailyMaskPdfBytes({
        all: true,
        pages,
        records: outOfBounds,
        positions: {},
        dimensions: { width: 210, height: 297, frontX: 30 },
      }),
    /标记超出纸边/,
  );
  assert.throws(
    () =>
      buildDailyMaskPdfBytes({
        all: true,
        pages,
        records: complete,
        positions,
        dimensions: { width: 10, height: 297 },
      }),
    /请核对纸张尺寸/,
  );
});

test("Mask and preview share the enlarged check, cross and partial-credit slash", () => {
  const blanks = [2, 0, 1].map((score, i) => ({
    ...b1,
    score,
    x: (i + 1) / 4,
  }));
  const pdf = new TextDecoder().decode(
    createMaskPdf([{ blanks }], { width: 254, height: 254 }),
  );
  const lines = pdf.split("\n").filter((line) => line.endsWith(" S"));
  assert.match(pdf, /2\.2 w 1 J 1 j/);
  assert.deepEqual(lines, [
    "170.000 360.000 m 176.000 352.000 l 190.000 368.000 l S",
    "351.500 368.500 m 368.500 351.500 l 351.500 351.500 m 368.500 368.500 l S",
    "530.000 360.000 m 536.000 352.000 l 550.000 368.000 l 538.500 364.000 m 547.500 356.000 l S",
  ]);
  const preview = maskPreview("partial", 254);
  assert.match(preview.svg, /M-10 0 L-4 8 L10 -8 M-1.5 -4 L7.5 4/);
  assert.equal(parseFloat(preview.width), (24 / 720) * 100);
});

test("Mask checks ink including round caps after calibration offsets", () => {
  const print = (score, frontX, frontY = 0) =>
    createMaskPdf(
      [{ name: "a.jpg", side: "front", blanks: [{ ...b1, score }] }],
      { width: 100, height: 100, frontX, frontY },
    );
  // At 3.7 mm from either edge the check's centerline fits but the cap clips.
  assert.throws(() => print(2, -46.3), /标记超出纸边/);
  assert.throws(() => print(1, 46.3), /标记超出纸边/);
  assert.doesNotThrow(() => print(0, 46.3));
  assert.throws(() => print(0, 0, -46.7), /标记超出纸边/);
  assert.doesNotThrow(() => print(1, 0, 46.7));
});

test("本面正确率按完全正确的空数计算，部分分和人工零分均不算对", () => {
  assert.equal(pageAccuracy([b1, b2, { ...b1, score: 0, manual: true }]), "33.3%");
  assert.equal(pageAccuracy([b1, b1, b2]), "66.7%");
  assert.equal(pageAccuracy([b2]), "0%");
  assert.equal(pageAccuracy([b1]), "100%");
  for (const score of [null, undefined, -1, NaN, 3]) {
    assert.equal(pageAccuracy([{ ...b1, score }]), null);
  }
  const pdf = Buffer.from(createMaskPdf(
    [{ side: "back", blanks: [b1, b2] }],
    { width: 210, height: 297, backX: -15, backY: 4 },
  )).toString();
  assert.match(pdf, /28\.346 799\.370 Td \(50%\) Tj/);
});

test("从末张背面开始扫描，按纸张倒序、每份正面在前，单面分两次输出", () => {
  const files = Array.from({ length: 6 }, (_, i) => ({ name: i + ".png" }));
  const pages = dailyScanPages(files, "back", "both");
  const records = new Map(pages.map((p, i) => [
    p.name, Array.from({ length: 5 }, (_, j) => ({ ...b1, score: j < i ? 2 : 0 })),
  ]));
  const rates = (opts) => {
    const pdf = Buffer.from(buildDailyMaskPdfBytes({
      pages, records, dimensions: { width: 210, height: 297 }, ...opts,
    })).toString();
    return [...pdf.matchAll(/\((\d+)%\) Tj/g)].map((m) => Number(m[1]));
  };
  const before = structuredClone(pages);
  assert.deepEqual(rates(), [100, 80, 60, 40, 20, 0]);
  assert.deepEqual(rates({ maskSide: "front" }), [100, 60, 20]);
  assert.deepEqual(rates({ maskSide: "back" }), [80, 40, 0]);
  assert.deepEqual(rates({ maskSide: "back", maskOrder: "forward" }), [0, 40, 80]);
  assert.deepEqual(rates({ maskOrder: "forward" }), [20, 0, 60, 40, 100, 80]);
  assert.deepEqual(rates({ all: false, currentIndex: 2, maskSide: "front" }), [40]);
  assert.deepEqual(rates({ pages: dailyScanPages(files, "back", "front") }), [100, 60, 20]);
  assert.deepEqual(pages, before);
  assert.equal(buildDailyMaskFilename(true, pages[0], "back"), "整批背面-套印蒙版.pdf");
  records.delete("0.png");
  assert.deepEqual(rates({ maskSide: "front" }), [100, 60, 20]);
  assert.throws(() => rates({ maskSide: "back" }), /尚未完成批阅/);
  assert.throws(() => rates({ pages: pages.slice(0, 5) }), /缺一面/);
  assert.deepEqual(rates({ pages: pages.slice(0, 5), maskSide: "front" }), [60, 20]);
  const fronts = dailyScanPages(files, "front", "both");
  assert.deepEqual(
    planMaskBatch(fronts, "both", "reverse").selected.map((p) => p.pageNumber),
    [5, 6, 3, 4, 1, 2],
  );
});

test("D02 CSV output: BOM, headers, pair totals, manual 0 and formula-injection guard and ungraded rows", () => {
  const pages = scanOrder(
    [{ name: "a.jpg" }, { name: "b.jpg" }, { name: "c.jpg" }],
    "front",
  );
  const records = new Map([
    [pages[0].name, [{ ...b1, score: 0, manual: true }]],
    [pages[1].name, [b2]],
  ]);
  const csv = buildDailyCsvText(pages, records);
  const lines = csv.split("\r\n");
  assert.equal(
    lines[0],
    '\uFEFF"试卷序号","扫描页序","文件名","面次","整卷得分","空号","正误","得分","满分","学生作答","判分依据","人工校正"',
  );
  // Pair 1 complete: page1 has score 0 (manual) + page2 score 1 -> 整卷得分 = 1; blank score 0 row has 人工校正 = 是.
  assert.equal(
    lines[1],
    '"1","1","a.jpg","正面","1","1","错误","0","2","A","对","是"',
  );
  assert.ok(
    lines[2].includes(`"'=SUM(A1)"`),
    "formula cell prefixed with apostrophe inside quotes",
  );
  assert.ok(
    lines[2].includes('"含,引号""与\n换行"'),
    "comma/quote/newline properly escaped",
  );
  assert.ok(
    lines.at(-1).includes('"未完成"') && lines.at(-1).endsWith(',"","未评"'),
    "ungraded page row: " + lines.at(-1),
  );
});

test("D02 vector mask PDF: 3 pages for 3 scans, no student image/filename, independent front/back offsets and valid xref", () => {
  const files = [{ name: "卷1.jpg" }, { name: "卷2.jpg" }, { name: "卷3.jpg" }];
  const pages = scanOrder(files, "front");
  const positions = { front: { 1: [0.5, 0.5] }, back: { 1: [0.5, 0.5] } };
  const records = new Map(pages.map((p) => [p.name, [b1]]));
  const pdf = new TextDecoder().decode(
    buildDailyMaskPdfBytes({
      all: true,
      pages,
      records,
      positions,
      dimensions: {
        width: 210,
        height: 297,
        frontX: 0,
        frontY: 0,
        backX: 20,
        backY: -10,
      },
    }),
  );
  assert.ok(pdf.startsWith("%PDF-1.4\n"));
  assert.equal((pdf.match(/\/Type \/Page\b/g) || []).length, 3);
  assert.doesNotMatch(pdf, /\/Image\b|卷1\.jpg|卷2\.jpg/);
  assert.equal(Number(pdf.match(/\/Count (\d+)/)[1]), 3);

  const streams = [...pdf.matchAll(/stream\n([\s\S]*?)endstream/g)].map(
    (m) => m[1],
  );
  assert.equal(streams.length, 3);
  const m0 = streams[0].match(/([\d.]+) ([\d.]+) m/);
  const m1 = streams[1].match(/([\d.]+) ([\d.]+) m/);
  const pt = (mm) => (mm * 72) / 25.4;
  assert.ok(
    Math.abs(Number(m0[1]) - (pt(105) - 10)) < 0.01,
    "front first stroke starts at center x minus 10pt",
  );
  assert.ok(
    Math.abs(Number(m1[1]) - Number(m0[1]) - pt(20)) < 0.02,
    "backX = +20mm shift independent of front",
  );
  assert.ok(
    Math.abs(Number(m1[2]) - Number(m0[2]) - pt(10)) < 0.02,
    "backY = -10mm shifts PDF y up by 10mm",
  );

  const xref = Number(pdf.match(/startxref\n(\d+)/)[1]);
  assert.equal(pdf.slice(xref, xref + 4), "xref");
  assert.equal(buildDailyMaskFilename(true, pages[0]), "整批-套印蒙版.pdf");
  assert.equal(
    buildDailyMaskFilename(false, pages[0]),
    pages[0].name + "-套印蒙版.pdf",
  );
});
