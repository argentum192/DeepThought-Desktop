import { mountDaily } from "./helpers/mount-daily.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
  FakeElement,
  installDailyDomEnvironment,
  waitForCondition,
  collectInputs,
} from "./helpers/fake-daily-dom.mjs";
import {
  buildPageKey,
  createDailyRepository,
  buildPrefsKey,
} from "../public/daily/repository.js";
import {
  createBrandEasterEgg,
  createSeasonalEffects,
  detectFestival,
} from "../public/ui/seasonal.js";
import { handleShellKeydown } from "../public/shell.js";

const read = (file) =>
  readFileSync(new URL("../public/" + file, import.meta.url), "utf8");

test("统一入口的彩蛋、设置分组与逐空面板齐全，所有 id 唯一", () => {
  for (const file of ["index.html"]) {
    const html = read(file);
    const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
    assert.equal(ids.length, new Set(ids).size);
    for (const id of [
      "brandEasterEgg",
      "brandEggBubble",
      "seasonalCanvas",
      "seasonalToggle",
      "festivalNote",
    ])
      assert.ok(ids.includes(id));
    for (const url of html.matchAll(/(?:href|src)="(ui\/[^"]+)"/g))
      assert.ok(read(url[1]).length);
  }
  const index = read("index.html");
  for (const key of ["provider", "policy", "scanner"]) {
    assert.ok(index.includes('data-settings="' + key + '"'));
    assert.ok(index.includes('id="settings-' + key + '"'));
  }
  for (const key of ["mode", "scan", "print", "rules"])
    assert.ok(index.includes('data-settings="' + key + '"'));
  for (const targetTag of ["BUTTON", "SUMMARY"])
    assert.equal(
      handleShellKeydown({ code: "Space" }, { view: "grade", targetTag }),
      false,
    );
});

test("五次点击与雪景开关，跨页面保留偏好、减少动态及节日提示", async () => {
  const controls = new Map(
    [
      "brandEasterEgg",
      "brandEggBubble",
      "seasonalCanvas",
      "seasonalToggle",
      "festivalNote",
    ].map((id) => [id, new FakeElement("div", id)]),
  );
  const $ = (id) => controls.get(id);
  const document = { getElementById: $ };
  const window = { matchMedia: () => ({ matches: true }) };
  const data = {};
  const storage = {
    get: async () => data,
    set: async (patch) => Object.assign(data, patch),
  };
  const brand = createBrandEasterEgg({ document });
  brand.hide();
  for (let n = 0; n < 4; n++) $("brandEasterEgg").onclick();
  assert.ok($("brandEggBubble").hidden);
  $("brandEasterEgg").onclick();
  assert.match($("brandEggBubble").textContent, /42/);
  assert.equal($("brandEggBubble").hidden, false);
  $("brandEggBubble").onclick();
  assert.ok($("brandEggBubble").hidden);
  brand.destroy();
  const opts = { document, window, storage, now: () => new Date(2026, 11, 24) };
  const snow = createSeasonalEffects(opts);
  await snow.init();
  assert.equal($("seasonalToggle")["aria-pressed"], "true");
  await $("seasonalToggle").onclick();
  snow.destroy();
  const other = createSeasonalEffects(opts);
  await other.init();
  assert.ok($("seasonalCanvas").hidden);
  await other.toggle();
  assert.equal(other.getState().mode, "auto");
  other.destroy();
  assert.equal(detectFestival(new Date(2027, 1, 8)).label, "新春快乐");
  assert.equal(detectFestival(new Date(2027, 8, 10)).label, "教师节快乐");
});

test("逐空设置分组、改分、定位和待核筛选只用本地记录，不触发批阅", async (t) => {
  const folder = "D:\\校验";
  const files = [1, 2].map((i) => ({
    name: i + ".png",
    size: 100,
    mtimeMs: 10,
  }));
  const back = "17 | 3 | A\n18 | 3 | B\n19 | 3 | C";
  const prefs = {
    back,
    scanMode: "single-back",
    decisionPrefs: { mode: "smart", threshold: 0.7 },
  };
  const env = installDailyDomEnvironment({
    htmlText: read("index.html"),
    baseUrl: "",
    downloads: { items: [] },
    idbBacking: new Map(),
    localStorageMap: new Map([[buildPrefsKey(folder), JSON.stringify(prefs)]]),
  });
  t.after(() => env.restore());
  const $ = (id) => env.elements.get(id);
  const api = {
    "/api/config": { scanner: { firstSide: "front" }, provider: {} },
    "/api/templates": { templates: [] },
    "/api/folder/files?sort=name-asc": { displayPath: folder, files },
  };
  let calls = 0;
  globalThis.fetch = async (path) => {
    calls++;
    assert.ok(path in api, path);
    return Response.json(api[path]);
  };
  const repo = createDailyRepository();
  const key = (i) => buildPageKey(folder, { ...files[i], side: "back" }, back);
  const blank = (id, score, route) => ({
    id,
    max: 3,
    score,
    x: null,
    y: null,
    reason: "理由",
    answer: "答案",
    audit: { route },
  });
  await repo.saveRecord(key(0), [
    blank("17", null, "human"),
    blank("18", 3, "decision"),
    blank("19", null, "pending"),
  ]);
  await repo.saveRecord(key(1), [
    blank("17", null, "human"),
    blank("18", 3, "decision"),
    blank("19", null, "human"),
  ]);
  const mounted = await mountDaily();
  await waitForCondition(
    () => $("path").value && !$("setup").disabled,
    "启动",
    1500,
  );
  const click = async (id) => {
    $(id).dispatch("click");
    await new Promise((resolve) => setImmediate(resolve));
  };
  assert.match($("scoreReview").textContent, /3 空/);
  assert.match($("scanLabel").textContent, /单面 · 背面/);
  assert.match($("modeLabel").textContent, /智能 0.70/);
  for (const [button, panel] of [
    ["showMode", "modePanel"],
    ["tabScan", "scanPanel"],
    ["tabRules", "rulesPanel"],
    ["tabPrint", "printing"],
  ]) {
    await click(button);
    assert.equal($("batchSettings").hidden, false, $("notice").textContent);
    assert.equal($("viewSettings").hidden, false);
    assert.equal($("viewDaily").hidden, true);
    assert.deepEqual(
      ["scanPanel", "rulesPanel", "modePanel", "printing"].filter(
        (id) => !$(id).hidden,
      ),
      [panel],
    );
  }
  await click("finishSettings");
  assert.equal($("viewSettings").hidden, true);
  assert.equal($("viewDaily").hidden, false);
  await click("pendingOnly");
  assert.deepEqual(
    $("results")
      .children.filter((row) => !row.hidden)
      .map((row) => row.dataset.id),
    ["17"],
  );
  await click("scoreReview");
  assert.equal($("pages").value, "1");
  const input = collectInputs($("results"))[0];
  input.value = "0";
  await input.onchange();
  assert.equal((await repo.loadRecord(key(1)))[0].score, 0);
  assert.match($("scoreReview").textContent, /2 空/);
  await click("markMode");
  assert.equal($("positionTools").hidden, false);
  await click("markMode");
  assert.equal($("positionTools").hidden, true);
  await click("navTemplates");
  assert.equal($("viewTemplates").hidden, false);
  await click("navGrade");
  assert.equal($("viewGrade").hidden, false);
  await click("navSettings");
  await click("modelSettings");
  assert.equal($("settings-provider").hidden, false);
  assert.equal($("batchSettings").hidden, true);
  await click("navDaily");
  assert.equal($("pages").value, "1");
  assert.equal(collectInputs($("results"))[0].value, 0);
  mounted.state.templates = [
    { id: "B", name: "新增背面模板", pageSide: "back", questions: [] },
  ];
  mounted.state.listing = {
    ...mounted.state.listing,
    files: [{ name: "0.png", mtimeMs: 200, size: 10 }, ...files],
  };
  await mounted.syncDaily();
  assert.equal($("pages").value, "2", "插入新扫描图后仍定位原文件");
  assert.equal(collectInputs($("results"))[0].value, 0);
  assert.ok($("backTemplate").children.some((opt) => opt.value === "B"));
  mounted.state.listing = { displayPath: "D:\\新目录", files };
  await mounted.syncDaily();
  assert.equal($("back").value, "");
  assert.equal(collectInputs($("results")).length, 0);
  assert.equal($("pages").value, "0");
  assert.equal(calls, 3);
  mounted.dispose();
});
