import {mountDaily} from "./helpers/mount-daily.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dailyScanPages, scanOrder } from "../public/scan-order.js";
import { buildPageKey } from "../public/daily/repository.js";
import {
  buildDailyCsvText,
  buildDailyMaskPdfBytes,
} from "../public/daily/output.js";
import {
  buildQueueFiles,
  deriveQueueViewModel,
  sequenceMeta,
} from "../public/queue/selectors.js";
import {
  buildMergedScoreReport,
  exportReportToCsv,
  exportReportToXlsx,
} from "../lib/score-export.mjs";
import { createDefaultConfig, mergeConfig } from "../lib/store/config.mjs";
import { prepareDailyRules } from "../lib/daily-grade.mjs";
import {
  installDailyDomEnvironment,
  waitForCondition,
} from "./helpers/fake-daily-dom.mjs";

const scans = (n) =>
  Array.from({ length: n }, (_, i) => ({
    name: "卷" + (n - i) + ".png",
    mtimeMs: i + 10,
    size: 3,
  }));
const question = (score) => ({
  id: "17",
  question: "17",
  max: 3,
  maxScore: 3,
  score,
  x: 0.5,
  y: 0.5,
});
const rules = "17 | 3 | 酸性";
for (const [mode, side] of [
  ["single", "front"],
  ["single-back", "back"],
]) {
  test(
    mode + "：单面按文件编号，筛选不重排，整卷 CSV/XLSX 无缺面警告或另一面题列",
    () => {
      const scanner = mergeConfig({
        scanner: { firstSide: mode, frontTemplateId: "F", backTemplateId: "B" },
      }).scanner;
      assert.equal(scanner.firstSide, mode);
      const files = scans(5);
      const queue = buildQueueFiles({
        folder: { configured: true, files },
        firstSide: mode,
      });
      assert.deepEqual(
        queue.map((p) => p.paperNumber),
        [1, 2, 3, 4, 5],
      );
      assert.ok(
        queue.every(
          (p) =>
            p.side === side &&
            sequenceMeta(p, scanner).matchedTemplateId ===
              (side === "front" ? "F" : "B"),
        ),
      );
      const model = deriveQueueViewModel({
        queue,
        filter: "ungraded",
        getCached: (p) =>
          p.paperNumber === 2
            ? { totals: { earned: 0, max: 3, unresolved: 0 } }
            : null,
      });
      assert.equal(model.paperCount, 5);
      assert.deepEqual(
        model.groups.map((g) => g.code),
        [1, 3, 4, 5],
      );
      assert.ok(
        model.groups.every(
          (g) =>
            g.statusText === "单面" &&
            g.statusComplete &&
            g.members.length === 1,
        ),
      );
      const report = buildMergedScoreReport({
        ...scanner,
        files,
        templates: [
          { id: "F", questions: [question(3)] },
          { id: "B", questions: [{ question: "18", maxScore: 3 }] },
        ],
        gradeRecords: Object.fromEntries(
          queue.map((p, i) => [
            p.name,
            {
              questions: [
                {
                  ...question(3),
                  question: side === "front" ? "17" : "18",
                  manualScore: i === 0 ? 0 : 3,
                },
              ],
            },
          ]),
        ),
      });
      assert.equal(report.hasFrontBackSplit, false);
      assert.equal(report.stats.completePapers, 5);
      assert.equal(report.stats.fullGradedPapers, 5);
      assert.equal(report.stats.avgTotal, 2.4);
      assert.equal(report.columns.length, 1);
      assert.deepEqual(
        report.papers.map((p) => p.totalScore),
        [0, 3, 3, 3, 3],
      );
      assert.equal(report.papers[4].paperCode, "005");
      const csv = exportReportToCsv(report);
      assert.match(csv, /001,单面,已完成,0/);
      assert.match(csv, /卷5.png/);
      assert.doesNotMatch(csv, /缺背|缺正|正面得分|背面得分/);
      assert.ok(exportReportToXlsx(report).length > 500);
    },
  );
  test(mode + "：逐空导出逐份独立求和，待核分不当零，单面打印保留末页", () => {
    const pages = dailyScanPages(scans(5), mode, "both");
    const records = new Map(
      pages.map((p, i) => [p.name, [question(i === 0 ? 0 : 3)]]),
    );
    const csv = buildDailyCsvText(pages, records);
    const rows = csv
      .trim()
      .split("\r\n")
      .slice(1)
      .map((row) => row.split(","));
    assert.deepEqual(
      rows.map((row) => JSON.parse(row[4])),
      ["0", "3", "3", "3", "3"],
    );
    const pdf = buildDailyMaskPdfBytes({
      pages,
      records,
      positions: {},
      dimensions: {
        width: 210,
        height: 297,
        frontX: 0,
        frontY: 0,
        backX: 0,
        backY: 0,
      },
    });
    assert.match(Buffer.from(pdf).toString("latin1"), /\/Count 5\b/);
    records.set(pages[2].name, [question(null)]);
    assert.equal(buildDailyCsvText(pages, records).split("未完成").length, 2);
  });
  test(mode + "：一张扫描图加一个参考答案即可制表", async () => {
    let calls = 0;
    const res = await prepareDailyRules({
      singleSide: side,
      [side]: "data:image/jpeg;base64,YQ==",
      reference: {
        name: "k.pdf",
        dataUrl: "data:application/pdf;base64,JVBERi0=",
      },
      providerConfig: { active: "google", googleApiKey: "TEST_ONLY" },
      fetcher: async (url, init) => {
        calls++;
        const body = JSON.parse(init.body);
        assert.deepEqual(body.generationConfig.responseSchema.required, [side]);
        assert.equal(body.contents[0].parts.length, 3);
        return Response.json({
          candidates: [
            {
              finishReason: "STOP",
              content: { parts: [{ text: JSON.stringify({ [side]: rules }) }] },
            },
          ],
        });
      },
    });
    assert.equal(calls, 1);
    assert.deepEqual(res, { [side]: rules });
  });
}

test("双面 184 页只批背面，保留学生号、扫描页号和存储键，奇数缺面不串卷", () => {
  for (const mode of ["front", "back"]) {
    const files = scans(184);
    const all = scanOrder(files, mode);
    const backs = dailyScanPages(files, mode, "back");
    assert.equal(backs.length, 92);
    backs.forEach((p, i) => {
      assert.equal(p.paperNumber, i + 1);
      assert.equal(p.pageNumber, i * 2 + (mode === "front" ? 2 : 1));
      assert.deepEqual(
        buildPageKey("A", p, rules),
        buildPageKey("A", all[p.pageNumber - 1], rules),
      );
    });
    const csv = buildDailyCsvText(
      backs,
      new Map(backs.map((p) => [p.name, [question(3)]])),
    );
    assert.match(csv, /本面得分/);
    assert.doesNotMatch(csv, /整卷得分|未完成/);
    assert.equal(
      dailyScanPages(scans(183), mode, "back").length,
      mode === "front" ? 91 : 92,
    );
  }
});

test("真实逐空入口模拟：只批背面不读正面，单面可只导入一栏，切换时只补未评，不改既有成绩", async (t) => {
  const config = createDefaultConfig();
  config.provider = {
    active: "google",
    hasGoogleApiKey: true,
    googleModels: {
      decision: "gemini-decision-2",
      review: "gemini-4-hydrogen",
    },
  };
  config.scanner.firstSide = "front";
  const fake = {
    htmlText: readFileSync(
      new URL("../public/index.html", import.meta.url),
      "utf8",
    ),
    baseUrl: "",
    idbBacking: new Map(),
    localStorageMap: new Map(),
    downloads: { items: [] },
  };
  let env;
  t.after(() => env.restore());
  const calls = [],
    filesRead = [],
    reviews = [];
  const $ = (id) => env.elements.get(id);
  async function start(i) {
    env = installDailyDomEnvironment(fake);
    globalThis.fetch = async (path, init) => {
      const payload = init?.body ? JSON.parse(init.body) : {};
      if (path === "/api/daily/capabilities") return Response.json({ crossReview: 1, singleSide: true });
      if (path === "/api/config") {
        if (payload.scanner)
          config.scanner.firstSide = payload.scanner.firstSide;
        return Response.json(config);
      }
      if (path.startsWith("/api/folder/files"))
        return Response.json({ displayPath: "D:\\QA", files: scans(5) });
      if (path === "/api/templates")
        return Response.json({
          templates: [
            {
              id: "B",
              pageSide: "back",
              name: "背",
              questions: [
                { id: "q", question: "17", box: { x: 0, y: 0, w: 1, h: 0.2 } },
              ],
            },
          ],
        });
      if (path.startsWith("/api/folder/image")) {
        filesRead.push(
          new URL(path, "http://example.test").searchParams.get("name"),
        );
        return new Response("img");
      }
      if (path === "/api/daily/decide") {
        calls.push(payload.side);
        return Response.json({
          blanks: [
            {
              ...question(null),
              audit: {
                v: 1,
                mode: "smart",
                route: "pending",
                reasonCode: "queued",
                candidateScore: null,
                confidence: 0.4,
              },
            },
          ],
        });
      }
      if (path === "/api/daily/review-crops") {
        reviews.push(payload.items.length);
        return Response.json({
          reviewModel: "test",
          results: payload.items.map((item) => ({
            id: item.id,
            score: 3,
            transcription: "酸性",
            reason: "正确",
          })),
        });
      }
      throw Error(path);
    };
    await mountDaily();
    await waitForCondition(
      () => $("path").value && !$("setup").disabled,
      "初始加载",
      1500,
    );
  }
  async function dispatch(id, type = "change") {
    $(id).dispatch(type);
    await new Promise((resolve) => setImmediate(resolve));
    await waitForCondition(
      () => !$("setup").disabled,
      () => $("notice").textContent,
      1500,
    );
    assert.equal(
      $("notice").classList.contains("error"),
      false,
      $("notice").textContent,
    );
  }
  await start(1);
  $("batchSide").value = "back";
  await dispatch("batchSide");
  assert.equal($("frontRulesGroup").hidden, true);
  assert.equal($("pages").children.length, 2);
  $("import").files = [
    { text: async () => JSON.stringify({ back: rules, firstSide: "back" }) },
  ];
  await dispatch("import");
  assert.equal(config.scanner.firstSide, "front");
  $("decisionMode").value = "smart";
  await dispatch("decisionMode");
  $("backTemplate").value = "B";
  $("backTemplate").onchange();
  await dispatch("batch", "click");
  assert.deepEqual(calls, ["back", "back"]);
  assert.deepEqual(reviews, [2]);
  assert.deepEqual([...new Set(filesRead)], ["卷2.png", "卷4.png"]);
  assert.equal($("pages").value, "1");
  env.restore();
  await start(2);
  assert.equal($("batchSide").value, "back");
  assert.equal($("batch").disabled, true);
  $("batchSide").value = "both";
  await dispatch("batchSide");
  assert.match($("progress").textContent, /已评 2 \/ 5 页 · 3 份/);
  assert.equal($("maskSide").value, "both");
  assert.equal($("download").disabled, true);
  $("maskSide").value = "back";
  await dispatch("maskSide");
  assert.equal($("download").disabled, false);
  assert.equal($("print").disabled, false);
  assert.equal($("batchSide").value, "both");
  assert.match($("maskSummary").textContent, /卷2.png.*卷4.png/);
  $("maskOrder").value = "reverse";
  await dispatch("maskOrder");
  assert.match($("maskSummary").textContent, /卷4.png.*卷2.png/);
  await dispatch("download", "click");
  assert.equal(fake.downloads.items.at(-1).name, "整批背面-套印蒙版.pdf");
  assert.match(await fake.downloads.items.at(-1).blob.text(), /\/Count 2\b/);
  assert.deepEqual(calls, ["back", "back"]);
  $("first").value = "single-back";
  await dispatch("first");
  assert.match($("progress").textContent, /已评 2 \/ 5 页 · 5 份/);
  assert.equal($("scopeGroup").hidden, true);
  await dispatch("batch", "click");
  assert.deepEqual(reviews, [2, 3]);
  assert.deepEqual(calls, Array(5).fill("back"));
  assert.match($("progress").textContent, /已评 5 \/ 5 页 · 5 份/);
  env.restore();
  config.scanner.firstSide = "front"; // 模板页改变全局扫描方式
  await start(3);
  assert.equal($("first").value, "single-back");
  assert.match($("progress").textContent, /已评 5 \/ 5 页 · 5 份/);
  assert.equal($("batch").disabled, true);
  $("first").value = "back";
  await dispatch("first");
  env.restore();
  config.scanner.firstSide = "single-back";
  await start(4);
  assert.equal($("first").value, "back");
  assert.match($("progress").textContent, /已评 3 \/ 5 页 · 3 份/);
});
