// D04 module-boundary guard.
// Coverage scope (explicitly stated per execution book): uses scripts/desktop-whitelist.mjs's
// extractRelativeImports regex extractor, which resolves static `import ... from`, side-effect `import`,
// static `export ... from` re-exports, and string-literal `import('...')` / `require('...')` calls.
// Non-literal computed dynamic imports are NOT statically resolvable and are outside this check's scope.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { extractRelativeImports } from "../../scripts/desktop-whitelist.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_DIR = path.resolve(__dirname, "..");
const PUBLIC_DIR = path.join(DESKTOP_DIR, "public");
const LIB_DIR = path.join(DESKTOP_DIR, "lib");
const ENGINE_DIR = path.join(DESKTOP_DIR, "engine");
const SERVER_MJS = path.join(DESKTOP_DIR, "server.mjs");

function walkFiles(dir, extRe, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walkFiles(full, extRe, out);
    else if (extRe.test(e.name)) out.push(full);
  }
  return out;
}

function toPosix(p) {
  return p.replaceAll("\\", "/");
}

function resolveImport(fromFile, spec) {
  const base = path.resolve(path.dirname(fromFile), spec);
  if (fs.existsSync(base) && fs.statSync(base).isFile()) return base;
  throw new Error(
    `Unresolved relative import/re-export "${spec}" from ${toPosix(fromFile)}`,
  );
}

test("D04 static relative import and re-export specs all resolve; public imports stay inside public/ with .js suffix", () => {
  const publicFiles = walkFiles(PUBLIC_DIR, /\.js$/);
  const backendFiles = [
    ...walkFiles(LIB_DIR, /\.mjs$/),
    ...walkFiles(ENGINE_DIR, /\.js$/),
    SERVER_MJS,
  ];
  assert.ok(
    publicFiles.length >= 50,
    `expected broad public module set, got ${publicFiles.length}`,
  );
  assert.ok(
    backendFiles.length >= 40,
    `expected broad backend module set, got ${backendFiles.length}`,
  );

  let edgeCount = 0;
  for (const file of [...publicFiles, ...backendFiles]) {
    const src = fs.readFileSync(file, "utf8");
    const rel = toPosix(path.relative(DESKTOP_DIR, file));
    // Also verify every `export { ... } from '...'` re-export explicitly (covered by extractRelativeImports too).
    const specs = extractRelativeImports(src);
    for (const spec of specs) {
      edgeCount++;
      assert.ok(
        spec.startsWith("./") || spec.startsWith("../"),
        `${rel}: non-relative spec ${spec}`,
      );
      const target = resolveImport(file, spec);
      if (file.startsWith(PUBLIC_DIR + path.sep)) {
        assert.ok(
          spec.endsWith(".js"),
          `${rel}: browser relative import ${spec} must keep .js suffix`,
        );
        assert.ok(
          target === PUBLIC_DIR || target.startsWith(PUBLIC_DIR + path.sep),
          `${rel}: browser import ${spec} must stay inside public/ (got ${target})`,
        );
        // Also forbid bare npm / node: specifiers in public modules.
      }
      if (spec.startsWith("node:")) {
        assert.ok(
          file.startsWith(LIB_DIR + path.sep) || file === SERVER_MJS,
          `${rel}: browser module cannot import ${spec}`,
        );
      }
    }
    if (file.startsWith(PUBLIC_DIR + path.sep)) {
      // Public modules must not import bare packages or node builtins anywhere.
      assert.doesNotMatch(
        src,
        /from\s+['"]node:/,
        `${rel} must not import node: builtins`,
      );
      assert.doesNotMatch(
        src,
        /import\s+['"]node:/,
        `${rel} must not side-effect import node: builtins`,
      );
    }
  }
  assert.ok(
    edgeCount > 150,
    `expected >150 relative import/re-export edges inspected, got ${edgeCount}`,
  );
});

test("D04 static dependency graph (imports + re-exports) is acyclic across public, lib and server.mjs", () => {
  const nodes = [
    ...walkFiles(PUBLIC_DIR, /\.js$/),
    ...walkFiles(LIB_DIR, /\.mjs$/),
    ...walkFiles(ENGINE_DIR, /\.js$/),
    SERVER_MJS,
  ];
  const nodeSet = new Set(nodes.map((n) => path.resolve(n)));
  const adj = new Map(nodes.map((n) => [path.resolve(n), []]));

  for (const file of nodes) {
    const src = fs.readFileSync(file, "utf8");
    for (const spec of extractRelativeImports(src)) {
      const target = path.resolve(resolveImport(file, spec));
      if (nodeSet.has(target)) adj.get(path.resolve(file)).push(target);
    }
  }

  // Iterative Tarjan strongly connected components (covers multi-node cycles and self-loops).
  let index = 0;
  const indices = new Map();
  const low = new Map();
  const stack = [];
  const onStack = new Set();
  const cycles = [];

  function strongconnect(v) {
    indices.set(v, index);
    low.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);

    for (const w of adj.get(v) || []) {
      if (!indices.has(w)) {
        strongconnect(w);
        low.set(v, Math.min(low.get(v), low.get(w)));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v), indices.get(w)));
      }
    }
    if (low.get(v) === indices.get(v)) {
      const comp = [];
      let w;
      do {
        w = stack.pop();
        onStack.delete(w);
        comp.push(w);
      } while (w !== v);
      if (comp.length > 1) cycles.push(comp);
      else if ((adj.get(v) || []).includes(v)) cycles.push(comp);
    }
  }

  for (const n of adj.keys()) if (!indices.has(n)) strongconnect(n);
  assert.deepEqual(
    cycles.map((c) => c.map((f) => toPosix(path.relative(DESKTOP_DIR, f)))),
    [],
    "no circular dependencies allowed in static import/re-export graph",
  );
});

test("D04 shared modules are pure (no DOM, storage side effects or Node-only modules); business modules never reverse-import entries", () => {
  const publicFiles = walkFiles(PUBLIC_DIR, /\.js$/);
  const sharedFiles = publicFiles.filter((f) =>
    toPosix(f).includes("/shared/"),
  );
  assert.ok(
    sharedFiles.length >= 3,
    `expected shared modules, got ${sharedFiles.length}`,
  );

  for (const file of sharedFiles) {
    const rel = toPosix(path.relative(PUBLIC_DIR, file));
    const src = fs.readFileSync(file, "utf8");
    assert.doesNotMatch(
      src,
      /\b(document|window)\b/,
      `${rel}: shared module must not reference DOM globals`,
    );
    assert.doesNotMatch(
      src,
      /\b(localStorage|indexedDB)\b/,
      `${rel}: shared module must not touch global storage directly`,
    );
    assert.doesNotMatch(
      src,
      /node:/,
      `${rel}: shared module must not import Node builtins`,
    );
    assert.doesNotMatch(
      src,
      /addEventListener\s*\(/,
      `${rel}: shared module must not register global listeners`,
    );
    for (const spec of extractRelativeImports(src)) {
      assert.ok(
        !spec.includes("app.js"),
        `${rel}: shared must not import entry app.js`,
      );
      assert.ok(
        spec.startsWith("./") || spec.startsWith("../"),
        `${rel}: shared cannot import bare package ${spec}`,
      );
    }
  }

  const allFiles = [
    ...publicFiles,
    ...walkFiles(LIB_DIR, /\.mjs$/),
    SERVER_MJS,
  ];
  for (const file of allFiles) {
    const resolvedFile = path.resolve(file);
    const rel = toPosix(path.relative(DESKTOP_DIR, file));
    const src = fs.readFileSync(file, "utf8");
    for (const spec of extractRelativeImports(src)) {
      const target = path.resolve(resolveImport(file, spec));
      if (resolvedFile !== path.resolve(PUBLIC_DIR, "app.js")) {
        assert.notEqual(
          target,
          path.resolve(PUBLIC_DIR, "app.js"),
          `${rel} must not reverse-import entry app.js`,
        );
      }
      if (resolvedFile !== path.resolve(SERVER_MJS)) {
        assert.notEqual(
          target,
          path.resolve(SERVER_MJS),
          `${rel} must not reverse-import server.mjs`,
        );
      }
      if (rel.startsWith("lib/store/")) {
        assert.notEqual(
          target,
          path.resolve(LIB_DIR, "store.mjs"),
          `${rel} store submodule must not import store.mjs`,
        );
      }
      if (rel.startsWith("lib/http/routes/")) {
        assert.notEqual(
          target,
          path.resolve(SERVER_MJS),
          `${rel} route module must not import server.mjs`,
        );
      }
    }
  }
});

test("D04 pure modules import directly in Node (no DOM/indexedDB side effects) and keep expected functions", async () => {
  const specs = [
    [
      "public/shared/paper-meta.js",
      ["normalizePaperCode", "clampCodeRegion", "sanitizeLayoutFingerprint"],
    ],
    ["public/shared/scores.js", ["effectiveScore", "round1"]],
    ["public/shared/http.js", ["apiJson", "apiBlob"]],
    [
      "public/daily/repository.js",
      ["createDailyRepository", "buildPageKey", "savePageRecord"],
    ],
    ["public/daily/batch.js", ["runDailyGrade", "selectGradeTargets"]],
    [
      "public/daily/output.js",
      ["positionBlanks", "buildDailyCsvText", "buildDailyMaskPdfBytes"],
    ],
    ["public/daily-rules.js", ["parseRules", "verdict"]],
    ["public/scan-order.js", ["scanOrder"]],
    ["public/print-mask.js", ["createMaskPdf"]],
    ["lib/export/report.mjs", ["buildMergedScoreReport", "normalizePageSide"]],
    ["lib/export/csv.mjs", ["exportReportToCsv"]],
    ["lib/export/xlsx.mjs", ["exportReportToXlsx"]],
    ["lib/store/normalize.mjs", ["sanitizeTemplate", "normalizeFolderKey"]],
    ["lib/store/json-file.mjs", ["readJsonSafe", "writeJsonAtomic"]],
    ["lib/grade-paper.mjs", ["gradePaper"]],
  ];
  assert.equal(
    typeof globalThis.indexedDB,
    "undefined",
    "Node environment has no IndexedDB (proves lazy/repository purity)",
  );
  for (const [rel, exports] of specs) {
    const mod = await import(
      pathToFileURL(path.join(DESKTOP_DIR, ...rel.split("/"))).href
    );
    for (const name of exports)
      assert.equal(typeof mod[name], "function", `${rel} exports ${name}()`);
  }
});

test("D04 legacy compatibility named exports retained and W02 removed symbols never reintroduced", async () => {
  const storeMod = await import("../lib/store.mjs");
  const expectedStoreExports = [
    "CONFIG_FILE",
    "TEMPLATES_FILE",
    "HISTORY_FILE",
    "SCAN_INDEX_FILE",
    "GRADE_RECORDS_FILE",
    "VALID_DETAIL_FILTERS",
    "VALID_ROTATIONS",
    "VALID_PAGE_SIDES",
    "VALID_AUTO_MATCH_MODES",
    "VALID_QUEUE_VIEWS",
    "createDefaultConfig",
    "createDefaultTemplates",
    "createStore",
    "readJsonSafe",
    "writeJsonAtomic",
    "sanitizeTemplate",
  ];
  for (const k of expectedStoreExports)
    assert.ok(k in storeMod, `store.mjs must keep exporting ${k}`);
  assert.equal("isWsl" in storeMod, false);
  assert.equal("toWindowsPath" in storeMod, false);

  const exportMod = await import("../lib/score-export.mjs");
  assert.deepEqual(Object.keys(exportMod).sort(), [
    "buildMergedScoreReport",
    "exportReportToCsv",
    "exportReportToXlsx",
    "formatSideLabel",
    "normalizePageSide",
  ]);

  const analyzerMod = await import("../public/paper-analyzer.js");
  for (const k of [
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
    "analyzePaperCanvas",
    "recognizePaperCodeFromGray",
    "matchTemplateByFingerprint",
  ]) {
    assert.ok(k in analyzerMod, `legacy paper-analyzer export ${k} retained`);
  }

  const pathsMod = await import("../lib/paths.mjs");
  assert.equal("isWsl" in pathsMod, false);
  assert.equal("toWindowsPath" in pathsMod, false);
});

test("D04 entry files stay pure composition/startup/forwarding (natural multi-line formatting, no line packing)", () => {
  const read = (rel) => fs.readFileSync(path.join(DESKTOP_DIR, rel), "utf8");
  const app = read("public/app.js");
  const server = read("server.mjs");
  const store = read("lib/store.mjs");
  const scoreExport = read("lib/score-export.mjs");

  assert.ok(
    app.split("\n").length <= 400,
    `app.js expected assembly-only size, got ${app.split("\n").length} lines`,
  );
  assert.match(app, /\bfunction init\(\)/);
  assert.match(app, /\bfunction dispose\(\)/);
  assert.equal((app.match(/createRecordWriter\(/g) || []).length, 1);
  assert.equal((app.match(/new BoxCanvasEditor\(/g) || []).length, 2);
  assert.doesNotMatch(app, /\bsetTimeout\s*\(/);
  assert.doesNotMatch(
    app,
    /createMaskPdf|exportReportToCsv|gradePaperQuestions/,
  );

  assert.ok(
    server.split("\n").length <= 180,
    `server.mjs expected assembly size, got ${server.split("\n").length}`,
  );
  assert.doesNotMatch(server, /handleApi|pathname\s*===\s*['"]\/api\//);

  assert.ok(
    store.split("\n").length <= 120,
    `store.mjs expected assembly size, got ${store.split("\n").length}`,
  );
  assert.doesNotMatch(
    store,
    /async\s+(loadConfig|saveConfig|upsertGradeRecord|appendHistory)\s*\(/,
  );

  assert.ok(scoreExport.split("\n").length <= 15);
  assert.doesNotMatch(scoreExport, /\bfunction\b|\bconst\b/);
});
