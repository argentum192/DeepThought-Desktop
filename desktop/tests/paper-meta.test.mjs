import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as meta from "../public/shared/paper-meta.js";
import * as legacyAnalyzer from "../public/paper-analyzer.js";
import { sanitizeTemplate } from "../lib/store/normalize.mjs";
import { gradePaper } from "../lib/grade-paper.mjs";

test("D03 paper-analyzer.js re-exports exact single-source bindings from shared/paper-meta.js (no duplicated constants)", () => {
  for (const name of [
    "DEFAULT_CODE_REGION",
    "FINGERPRINT_VERSION",
    "FP_WORK_W",
    "FP_WORK_H",
    "FP_GRID_W",
    "FP_GRID_H",
    "FP_COL_COUNT",
    "normalizePaperCode",
    "clampCodeRegion",
    "sanitizeLayoutFingerprint",
  ]) {
    assert.equal(
      legacyAnalyzer[name],
      meta[name],
      `${name} must be identical binding from shared/paper-meta.js`,
    );
  }
  assert.equal(
    legacyAnalyzer.DEFAULT_CODE_REGION,
    meta.DEFAULT_CODE_REGION,
    "frozen object reference identical",
  );
});

test("D03 backend paper-meta consumers decouple from pixel analyzer module while keeping identical outputs", async () => {
  const gpSrc = fs.readFileSync(
    new URL("../lib/grade-paper.mjs", import.meta.url),
    "utf8",
  );
  const normSrc = fs.readFileSync(
    new URL("../lib/store/normalize.mjs", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(gpSrc, /paper-analyzer\.js/);
  assert.doesNotMatch(normSrc, /paper-analyzer\.js/);
  assert.ok(gpSrc.includes("shared/paper-meta.js"));
  assert.ok(normSrc.includes("shared/paper-meta.js"));

  // Pure helper edge cases unchanged.
  assert.equal(meta.normalizePaperCode(" 第 12 号 "), "012");
  assert.equal(meta.normalizePaperCode("1234"), "");
  assert.equal(meta.normalizePaperCode("000"), "");
  const clamped = meta.clampCodeRegion({ x: 0.9, y: 0.9, w: 0.5, h: 0.5 });
  assert.equal(clamped.x, 0.85);
  assert.equal(clamped.y, 0.85);
  assert.ok(
    Math.abs(clamped.w - 0.15) < 1e-12 && Math.abs(clamped.h - 0.15) < 1e-12,
  );
  const goodFp = {
    v: 1,
    gw: 64,
    gh: 45,
    ph: 90,
    cols: 4,
    aspectRatio: 1.414,
    gridB64: "AA",
    edgeB64: "BB",
    profB64: "CC",
  };
  assert.deepEqual(meta.sanitizeLayoutFingerprint(goodFp), {
    ...goodFp,
    aspectRatio: 1.414,
  });
  assert.equal(meta.sanitizeLayoutFingerprint({ ...goodFp, gw: 63 }), null);

  // store/normalize sanitizeTemplate uses shared clampCodeRegion + fingerprint sanitizer.
  const tpl = sanitizeTemplate({
    name: "元数据模板",
    codeRegion: { x: -1, y: 0.2, w: 0.01, h: 0.3 },
    layoutFingerprint: goodFp,
    questions: [{ question: "1", maxScore: 2 }],
  });
  assert.deepEqual(
    tpl.codeRegion,
    meta.clampCodeRegion({ x: -1, y: 0.2, w: 0.01, h: 0.3 }),
  );
  assert.deepEqual(
    tpl.layoutFingerprint,
    meta.sanitizeLayoutFingerprint(goodFp),
  );

  // gradePaper uses shared normalizePaperCode for summary and persisted record.
  const written = [];
  const store = {
    appendHistory: async () => {},
    upsertGradeRecord: async (k, r) => written.push(r),
  };
  const out = await gradePaper({
    items: [
      {
        questionDef: {
          id: "q1",
          question: "1",
          maxScore: 2,
          box: { x: 0, y: 0, w: 1, h: 1 },
        },
        image: "data:image/png;base64,YQ==",
      },
    ],
    meta: { sourceFile: "p1.png", paperCode: "第7号", pageSide: "front" },
    config: { grading: {} },
    store,
    runQuestions: async () => [
      {
        id: "q1",
        question: "1",
        maxScore: 2,
        score: 2,
        scoreStep: 1,
        status: "full",
      },
    ],
  });
  assert.equal(out.summary.paperCode, "007");
  assert.equal(written[0].paperCode, "007");
});

test("D03 pixel analyzer legacy capabilities and compatibility endpoints remain available (not removed or reconnected to main flow)", async () => {
  assert.equal(typeof legacyAnalyzer.analyzePaperCanvas, "function");
  assert.equal(typeof legacyAnalyzer.recognizePaperCodeFromGray, "function");
  assert.equal(typeof legacyAnalyzer.matchTemplateByFingerprint, "function");
  // Backend server entry and HTTP routes no longer import paper-analyzer.js (pixel recognition stays out of HTTP startup path).
  const serverSrc = fs.readFileSync(
    new URL("../server.mjs", import.meta.url),
    "utf8",
  );
  const sideSrc = fs.readFileSync(
    new URL("../lib/side-classifier.mjs", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(serverSrc, /paper-analyzer/);
  assert.doesNotMatch(sideSrc, /paper-analyzer/);
  assert.ok(
    sideSrc.includes("classifyPaperSideWithModel"),
    "AI side fallback retained",
  );

  // Store pure module imports cleanly in Node with zero DOM dependency.
  const { normalizeFolderKey } = await import("../lib/store/normalize.mjs");
  assert.equal(normalizeFolderKey("C:\\Foo\\Bar\\"), "c:/foo/bar");
});
