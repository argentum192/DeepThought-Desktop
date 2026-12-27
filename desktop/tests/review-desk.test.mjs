import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { FakeElement } from "./helpers/fake-daily-dom.mjs";
import { createAppSelectors } from "../public/app/selectors.js";
import { createRecordWriter } from "../public/grading/record-writer.js";
import { createGradingSession } from "../public/grading/session.js";
import { buildRestorePlan } from "../public/grading/record-codec.js";
import { dailyScanPages } from "../public/scan-order.js";
import { bindReviewDesk } from "../public/app/review-desk.js";
import { filterReviewRows, nextReviewIndex } from "../public/app/review-rows.js";
import { openReviewTarget, reviewSnapshot } from "../public/app/review-target.js";
import { paperInkBlanks } from "../public/grading/paper-ink.js";

function fixture() {
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const els = new Map([...html.matchAll(/<(\w+)\b[^>]*\bid="([^"]+)"/g)]
    .map(([, tag, id]) => [id, new FakeElement(tag, id)]));
  const $ = (id) => els.get(id);
  $("reviewDeskDialog").ownerDocument = { createElement: (tag) => new FakeElement(tag) };
  $("activeTemplateSelect").value = "__ai_auto__";
  const files = ["scan2.jpg", "scan10.jpg", "scan1.jpg", "scan3.jpg"].map((name, i) =>
    ({ name, mtimeMs: i + 1, size: 30 }));
  const state = {
    view: "grade", stageMode: "preview", config: { scanner: {} },
    folder: { configured: true, files, displayPath: "Test A" },
    templates: [], gradedCache: new Map(), gradeRecords: {},
  };
  const selectors = createAppSelectors({ state, getElement: $ });
  const pages = selectors.getActiveQueueFiles();
  const gradingSession = createGradingSession();
  const recordWriter = createRecordWriter({ post: async () => assert.fail("复核列表不能写分") });
  const calls = [];
  const server = new Map();
  function save(i, questions) {
    const { name, mtimeMs, side } = pages[i];
    const rec = { fileName: name, mtimeMs, pageSide: side, templateId: "tpl", recordVersion: "v1",
      questions: questions.map((q, n) => ({ id: "q" + n, question: String(n + 1),
        score: null, manualScore: null, maxScore: 3, ...q })) };
    state.gradeRecords[name] = rec;
    server.set(name, { version: rec.recordVersion, record: structuredClone(rec) });
    return rec;
  }
  const overlay = {
    get items() { return gradingSession.getRows(); },
    questionTone: (row) => gradingSession.effectiveScore(row) === null ? "warn" : "full",
    setFilter(filter, opts) {
      assert.equal(filter, "unresolved");
      assert.deepEqual(opts, { persist: false, notify: false });
    },
    selectQuestion(id, { scrollCard }) { calls.push(["select", id, scrollCard]); },
  };
  const queue = {
    makePageToken: () => ({ folderEpoch: 1, fileKey: state.activeFileKey }),
    async open(page, options) {
      calls.push(["open", page.name, options]);
      const cache = selectors.getCachedEntryForQueueItem(page);
      state.activeFileKey = page.key;
      state.activeFileMtime = page.mtimeMs;
      state.stageMode = "graded";
      recordWriter.bindSavedVersion(selectors.getActiveFolderKey(), page.name, cache.record?.recordVersion);
      gradingSession.restore(buildRestorePlan(cache));
      return true;
    },
  };
  const deps = {
    ...selectors, state, recordWriter, gradingSession, getElement: $, getQueueController: () => queue,
    scoreOverlay: overlay, cancelAutoNext() {}, syncDetailPaneUi() {}, setStatus() {},
    async apiJson(path, options) {
      assert.equal(options, undefined);
      const url = new URL(path, "http://local.invalid");
      assert.equal(url.pathname, "/api/folder/records");
      assert.equal(url.searchParams.get("folderKey"), "Test A");
      const name = url.searchParams.get("fileName");
      calls.push(["read", name]);
      return server.get(name);
    },
  };
  return { deps, state, calls, server, pages, $, save };
}

test("阅卷台按完整队列取待核，兼容内存及持久化，忽略人工零、未评和失配题", () => {
  const { deps, state, pages, save, $ } = fixture();
  save(0, [{ score: 0 }, { manualScore: 0 }, { status: "pending" },
    { shortReason: "辨认不清", transcription: "H2O", pointSummary: "缺少单位" }]);
  const rec = save(1, [{ manualScore: 0 }, { status: "error", fullReason: "读取失败" }]);
  state.gradedCache.set(deps.buildCacheKey("folder", rec.fileName, rec.mtimeMs), {
    ...buildRestorePlan(deps.getCachedEntryForQueueItem(pages[1])), name: rec.fileName,
    mtimeMs: rec.mtimeMs,
    templateId: rec.templateId, totals: { unresolved: 1 },
  });
  save(2, [{}]).mtimeMs += 2;
  save(3, [{}]).pageSide = "front";
  state.queueFilter = "ungraded";
  const { rows } = reviewSnapshot(deps, "grade");
  assert.deepEqual(rows.map((r) => [r.name, r.id, r.side]), [
    ["scan1.jpg", "q3", "front"], ["scan2.jpg", "q1", "back"]]);
  assert.match(rows[0].basis, /辨认不清.*缺少单位.*H2O/);
  assert.equal(filterReviewRows(rows, { search: "scan1 h2o 第4题" }).length, 1);
  assert.equal(filterReviewRows(rows, { side: "back", reason: "error" })[0].id, "q1");
  $("activeTemplateSelect").value = "other";
  assert.deepEqual(reviewSnapshot(deps, "grade").rows, []);
});

test("核对版本后定位同页指定题，沿用写入保护，不自动判卷", async () => {
  const { deps, calls, save } = fixture();
  save(1, [{ manualScore: 0 }, {}, {}]);
  const snapshot = reviewSnapshot(deps, "grade");
  await openReviewTarget(deps, snapshot, snapshot.rows[1], () => calls.push(["close"]));
  assert.deepEqual(calls, [["read", "scan2.jpg"], ["open", "scan2.jpg", { autoGrade: false }],
    ["close"], ["select", "q2", true]]);
  assert.equal(deps.recordWriter.savedVersion("Test A", "scan2.jpg"), "v1");
  assert.equal(deps.gradingSession.getRows()[0].manualScore, 0);
  assert.equal(deps.recordWriter.hasPending(), false);
});

test("内存中刚批完的试卷可跨页定位，切图和作答不会被复制到跳转参数", async () => {
  const { deps, state, pages, save, calls } = fixture();
  const rec = save(1, [{ manualScore: 0 }, { transcription: "答题内容" }]);
  const plan = buildRestorePlan(deps.getCachedEntryForQueueItem(pages[1]));
  plan.items[1].image = "data:image/png;base64,fake";
  state.gradedCache.set(deps.buildCacheKey("folder", rec.fileName, rec.mtimeMs), {
    ...plan, name: rec.fileName, mtimeMs: rec.mtimeMs,
    templateId: rec.templateId, totals: { unresolved: 1 },
  });
  deps.recordWriter.bindSavedVersion("Test A", rec.fileName, rec.recordVersion);
  const snapshot = reviewSnapshot(deps, "grade");
  assert.doesNotMatch(JSON.stringify(snapshot), /data:image/);
  await openReviewTarget(deps, snapshot, snapshot.rows[0], () => {});
  assert.deepEqual(calls.at(-1), ["select", "q1", true]);
  assert.doesNotMatch(JSON.stringify(calls), /答题内容|data:image/);
});

test("读取原图过程中切换工作区或改动配对时，不聚焦旧题", async () => {
  for (const changed of [
    (state) => { state.view = "daily"; },
    (state) => { state.folder.files.find((p) => p.name === "scan2.jpg").mtimeMs++; },
  ]) {
    const { deps, state, save, calls } = fixture();
    save(0, [{}]);
    const snapshot = reviewSnapshot(deps, "grade");
    const queue = deps.getQueueController();
    const readPage = queue.open;
    queue.open = async (...args) => {
      await readPage(...args);
      changed(state);
      return true;
    };
    await assert.rejects(openReviewTarget(deps, snapshot, snapshot.rows[0], () => {}), /变化/);
    assert.ok(!calls.some(([op]) => op === "select"));
  }
});

test("其他窗口已定分、写入冲突、目录变化、换面、未保存、繁忙时都不能定位旧记录", async () => {
  for (const mutate of [
    ({ server }) => { server.get("scan1.jpg").version = "v2"; },
    ({ server }) => { server.get("scan1.jpg").record.questions[1].manualScore = 0; },
    ({ deps }) => { deps.recordWriter.hasConflict = () => true; },
    ({ state }) => { state.folder.displayPath = "Test B"; },
    ({ state }) => { state.config.scanner.firstSide = "back"; },
    ({ state }) => { state.dailyBusy = true; },
    ({ state }) => { state.gradingBusy = true; },
    ({ deps }) => { deps.questionBusy = true; },
    ({ deps }) => { deps.recordWriter.flush = async () => false; },
    ({ deps, state, server }) => {
      deps.apiJson = async () => {
        state.folder.displayPath = "Test B";
        return server.get("scan1.jpg");
      };
    },
  ]) {
    const f = fixture();
    f.save(0, [{}, {}]);
    const snapshot = reviewSnapshot(f.deps, "grade");
    mutate(f);
    await assert.rejects(openReviewTarget(f.deps, snapshot, snapshot.rows[0], () => {}),
      /变化|不一致|正在批阅|尚未保存/);
    assert.ok(f.calls.every(([op]) => op === "read"));
  }
});

test("满分题的两个笔迹分歧独立跳转，不触发评分。跨窗口改写转写时拒绝跳转", async () => {
  const { deps, state, pages, save, calls, server } = fixture();
  const page = pages[0];
  save(0, [{ maxScore: 4, score: 4, status: "scored", transcription: "①漂白 ②还原",
    box: { x: .1, y: .1, w: .8, h: .1 } }]);
  const hints = new Map(paperInkBlanks(page, deps.getCachedEntryForQueueItem(page)).map(b =>
    [b.id, { ...b, base: b.transcription, ssm: "氧化", pph: "氧化", exact: true, rect: [.2, .12, .28, .19] }]));
  deps.paperInk = { hints: p => p.name === page.name ? hints : undefined };
  deps.scoreOverlay.setFilter = (value, opts) => {
    assert.equal(value, "all");
    assert.deepEqual(opts, { persist: false, notify: false });
  };
  const before = structuredClone(state.gradeRecords);
  const snapshot = reviewSnapshot(deps, "grade");
  assert.deepEqual(snapshot.rows.map(r => r.part), [0, 1]);
  assert.equal(nextReviewIndex(snapshot.rows, snapshot.rows[0]), 1);
  assert.equal(snapshot.rows[0].points, "4 / 4 分");
  await openReviewTarget(deps, snapshot, snapshot.rows[0], () => {});
  assert.deepEqual(calls.at(-1), ["select", "q0", true]);
  assert.deepEqual(state.gradeRecords, before);
  server.get(page.name).record.questions[0].transcription = "①褪色 ②还原";
  await assert.rejects(openReviewTarget(deps, snapshot, snapshot.rows[1], () => {}), /不一致/);
  state.gradeRecords[page.name].questions[0].manualScore = 4;
  assert.deepEqual(reviewSnapshot(deps, "grade").rows, []);
});

test("逐空只显示目标面，冲突、等待复核、缺位置可分别筛选，同一空只占一行", async () => {
  const { deps, state, calls } = fixture();
  const pages = dailyScanPages(state.folder.files, "front", "back");
  state.view = "daily";
  const daily = {
    pages, folder: "Test A", revision: 5, records: new Map([
      ["scan1.jpg", [{ id: "不可见", score: null }]],
      ["scan2.jpg", [
        { id: "17(1)", score: null, max: 3, reason: "分值不同",
          audit: { reasonCode: "conflict", candidateScore: 2, reviewScore: 1 } },
        { id: "17(2)", score: 0, max: 3, x: 0, y: 0, scoreEdited: true },
        { id: "17(3)", score: null, max: 3, x: 0.5, y: 0.6, audit: { route: "pending" } },
      ]],
      ["scan10.jpg", [{ id: "18", score: 0, scoreEdited: true, max: 3 }]],
    ]),
  };
  deps.navigation = {
    getDailyReviewState: () => daily,
    openDailyReviewItem(name, id, rev, close) { close(); calls.push([name, id, rev]); },
  };
  const snapshot = reviewSnapshot(deps, "daily");
  const { rows } = snapshot;
  assert.deepEqual(rows.map((r) => [r.id, r.pageNumber]), [["17(1)", 2], ["17(3)", 2], ["18", 4]]);
  assert.equal(filterReviewRows(rows, { reason: "position" }).length, 2);
  assert.equal(filterReviewRows(rows, { reason: "conflict", search: "分值不同" }).length, 1);
  assert.equal(filterReviewRows(rows, { reason: "queued" }).length, 1);
  assert.equal(filterReviewRows(rows, { reason: "score" }).length, 1);
  assert.equal(rows[2].points, "0 / 3 分");
  await openReviewTarget(deps, snapshot, rows[0], () => calls.push(["close"]));
  daily.revision++;
  await assert.rejects(openReviewTarget(deps, snapshot, rows[0], () => {}), /变化/);
  assert.deepEqual(calls, [["close"], ["scan2.jpg", "17(1)", 5]]);
});

test("原卷手动定为 0 后回到复核台，保留筛选并继续下一处，切目录清空筛选", async () => {
  const { deps, state, calls, save, $ } = fixture();
  save(0, [{}]);
  save(1, [{ shortReason: "待辨认" }, { shortReason: "待辨认" }]);
  save(3, [{ shortReason: "待辨认" }]);
  const dispose = bindReviewDesk(deps);
  const open = () => $("btnReviewDesk").dispatch("click");
  const list = $("reviewDeskList");
  const search = $("reviewDeskSearch");
  open();
  assert.equal(list.children.length, 4);
  search.value = "待辨认";
  search.dispatch("input");
  assert.equal(list.children.length, 3);
  list.dispatch("click", { target: { closest: () => list.children[0] } });
  await new Promise(setImmediate);
  assert.equal($("reviewDeskDialog").open, false);
  assert.deepEqual(calls.at(-1), ["select", "q0", true]);
  deps.gradingSession.setManualScore("q0", 0);
  save(1, [{ manualScore: 0 }, { shortReason: "待辨认" }]);
  open();
  assert.equal(search.disabled, false);
  assert.equal(search.value, "待辨认");
  assert.equal(list.children.length, 2);
  $("reviewDeskContinue").dispatch("click");
  await new Promise(setImmediate);
  assert.deepEqual(calls.at(-1), ["select", "q1", true]);
  state.folder.displayPath = "Test B";
  open();
  assert.equal(search.value, "");
  dispose();
});

test("集中复核超过一屏分页，按物理位置回绕，空列表禁止继续", () => {
  const { deps, save, $ } = fixture();
  const rec = save(0, Array.from({ length: 41 }, () => ({})));
  const dispose = bindReviewDesk(deps);
  $("btnReviewDesk").dispatch("click");
  assert.equal($("reviewDeskList").children.length, 40);
  $("reviewDeskNext").dispatch("click");
  assert.equal($("reviewDeskList").children.length, 1);
  const rows = reviewSnapshot(deps, "grade").rows;
  assert.equal(nextReviewIndex(rows, rows.at(-1)), 0);
  $("reviewDeskClose").dispatch("click");
  for (const q of rec.questions) q.manualScore = 0;
  $("btnReviewDesk").dispatch("click");
  assert.equal($("reviewDeskContinue").disabled, true);
  assert.equal($("reviewDeskList").children.length, 0);
  dispose();
});
