import {mountDaily} from "./helpers/mount-daily.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { Readable, PassThrough } from "node:stream";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createDeferred } from "./helpers/deferred.mjs";
import {
  installDailyDomEnvironment,
  collectInputs,
  waitForCondition,
} from "./helpers/fake-daily-dom.mjs";
import { createDailyRepository } from "../public/daily/repository.js";
import { createDesktopServer } from "../server.mjs";
import { createDefaultConfig } from "../lib/store/config.mjs";
import { runDailyGrade } from "../public/daily/batch.js";
import { pendingCount, applyReview, markPending } from "../public/daily/cross-review.js";
import { buildReviewLog } from "../public/daily/review-log.js";
import { mapQuestions } from "../public/daily/crop-settings.js";
import { buildPageKey } from "../public/daily/repository.js";
import {
  canExportFullBatch,
  buildDailyCsvText,
} from "../public/daily/output.js";

const image = "data:image/png;base64,aW1n";
const rule = "17 | 3 | 【分档=0,1,3】酸性";
const box = { x: 0.1, y: 0.4, w: 0.5, h: 0.2 };
const cropPlan = { boxes: new Map([["17", box]]), padding: 0.015 };
const candidate = (id = "17", score = null) => ({
  id,
  max: 3,
  answer: "酸性",
  score: null,
  x: null,
  y: null,
  transcription: "",
  reason: "待复核",
  audit: {
    v: 1,
    mode: "smart",
    route: "pending",
    reasonCode: "queued",
    candidateScore: score,
    confidence: 0.62,
  },
});
const result = (id, score = 3) => ({
  id,
  score,
  transcription: "手写",
  reason: "判分",
});

test("同页多题按空号聚合，大图自动拆批，不重复快判或覆盖同页其他空", async () => {
  const { options, records, decisions, reviews } = setup(10);
  options.rulesBySide.front = rule + "\n18 | 3 | B\n19 | 3 | C";
  options.crossReview.plans.front = {
    boxes: new Map(["17", "18", "19"].map((k) => [k, box])),
  };
  const large = "X".repeat(4 * 1024 * 1024);
  options.crossReview.loadCrop = async () => large;
  options.requestDecide = async (payload) => {
    decisions.push(payload);
    return {
      blanks: [
        candidate(),
        candidate("18"),
        {
          ...candidate("19"),
          score: 0,
          audit: { v: 1, route: "decision", reasonCode: "accepted" },
        },
      ],
    };
  };
  await runDailyGrade(options);
  assert.equal(decisions.length, 10);
  assert.equal(reviews.length, 4);
  for (const id of ["17", "18"]) {
    assert.deepEqual(
      reviews.filter((r) => r.rule.startsWith(id)).map((r) => r.items.length),
      [9, 1],
    );
  }
  for (const bs of records.values())
    assert.deepEqual(
      bs.map((b) => b.score),
      [3, 3, 0],
    );
});

test("逐空界面：选择模板并本地预览，正面合并、背面照旧，手动改零，刷新恢复", async (t) => {
  const folder = "D:\\synthetic";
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
  const counts = { review: 0, decide: 0 };
  let outdated = true;
  const config = createDefaultConfig();
  config.provider.active = "google";
  config.provider.hasGoogleApiKey = true;
  config.scanner.firstSide = "front";
  const folderFiles = [1, 2, 3, 4].map((i) => ({
    name: i + ".png",
    size: 3,
    mtimeMs: i,
  }));
  let env;
  t.after(() => env.restore());
  async function session(i) {
    env = installDailyDomEnvironment(fake);
    const $ = (id) => env.elements.get(id);
    globalThis.fetch = async (path, init) => {
      if (path === "/api/config") return Response.json(config);
      if (path === "/api/daily/capabilities") return outdated
        ? Response.json({ error: "未知接口路径" }, { status: 404 })
        : Response.json({ crossReview: 1, singleSide: true });
      if (path.startsWith("/api/folder/files"))
        return Response.json({ displayPath: folder, files: folderFiles });
      if (path === "/api/templates")
        return Response.json({
          templates: [
            {
              id: "tpl",
              pageSide: "front",
              name: "正",
              questions: [{ question: "17", id: "q", box }],
            },
          ],
        });
      if (path.startsWith("/api/folder/image")) return new Response("img");
      const payload = JSON.parse(init.body);
      if (path === "/api/daily/decide") {
        counts.decide++;
        if (payload.side === "front") {
          assert.equal(payload.deferReview, true);
          return Response.json({ blanks: [candidate()] });
        }
        assert.equal(payload.deferReview, undefined);
        return Response.json({
          blanks: [
            {
              ...candidate(),
              score: 1,
              audit: { v: 1, route: "decision", reasonCode: "accepted" },
            },
          ],
        });
      }
      assert.equal(path, "/api/daily/review-crops");
      assert.equal(payload.items.length, 2);
      counts.review++;
      $("navSettings").dispatch("click");
      assert.equal($("viewSettings").hidden, false);
      $("navDaily").dispatch("click");
      assert.equal($("viewDaily").hidden, false);
      assert.equal($("setup").disabled, true);
      return Response.json({
        reviewModel: "test",
        results: payload.items.map((item) => result(item.id)),
      });
    };
    await mountDaily();
    await waitForCondition(
      () => $("path").value === folder && !$("setup").disabled,
      "初始化",
      1500,
    );
    return $;
  }
  let $ = await session(1);
  $("front").value = rule;
  $("back").value = rule;
  $("decisionMode").value = "smart";
  $("decisionMode").dispatch("change");
  await waitForCondition(() => !$("cropPanel").hidden, "显示跨卷设置", 1000);
  $("frontTemplate").value = "tpl";
  $("frontTemplate").onchange();
  const details = $("frontMapping").children[0];
  assert.match(details.children[0].textContent, /1 \/ 1/);
  await details.children[1].children[2].onclick();
  assert.equal($("cropDialog").open, true, $("notice").textContent);
  assert.equal(counts.decide, 0);
  $("cropDialog").close();
  $("batch").dispatch("click");
  await waitForCondition(() => $("notice").textContent.includes("旧版") && !$("setup").disabled, "旧后台预检", 1000);
  assert.deepEqual(counts, { review: 0, decide: 0 });
  outdated = false;
  $("batch").dispatch("click");
  await waitForCondition(
    () => $("progress").textContent.includes("已评 4") && !$("setup").disabled,
    () => $("notice").textContent,
    1500,
  );
  assert.deepEqual(counts, { review: 1, decide: 4 });
  $("pages").value = "0";
  $("pages").dispatch("change");
  await waitForCondition(
    () => collectInputs($("results"))[0]?.value === 3,
    "复核写回",
    1000,
  );
  const input = collectInputs($("results"))[0];
  input.value = "0";
  await input.onchange();
  assert.equal(collectInputs($("results"))[0].value, 0);
  env.restore();
  $ = await session(2);
  assert.equal($("frontTemplate").value, "tpl");
  assert.equal($("reviewLog").hidden, false);
  assert.equal($("dailyPairingStatus").hidden, true, "复核与手动改零后重开仍保留配对信息");
  assert.equal(collectInputs($("results"))[0].value, 0);
  assert.equal($("batch").disabled, true);
  const repo = createDailyRepository();
  const keys = [["a"], ["b"]];
  for (const key of keys) await repo.saveRecord(key, 0);
  await assert.rejects(
    repo.updateRecords([
      { key: keys[0], update: () => 1 },
      {
        key: keys[1],
        update: () => {
          throw Error("abort");
        },
      },
    ]),
  );
  assert.equal(await repo.loadRecord(keys[0]), 0);
});
function setup(count) {
  const saved = new Map();
  const reviews = [];
  const decisions = [];
  const pages = Array.from({ length: count }, (_, i) => ({
    name: "p" + i + ".png",
    size: 1000 + i,
    mtimeMs: i,
    side: "front",
    pageNumber: i + 1,
  }));
  const records = new Map();
  const options = {
    batch: true,
    folderKey: "D:\\考试",
    pages,
    records,
    decisionPrefs: { mode: "smart", threshold: 0.7 },
    rulesBySide: { front: rule, back: rule },
    positions: { front: { 17: [0.1, 0.2] } },
    loadImage: async (p) => p.name,
    requestDecide: async (payload) => {
      decisions.push(payload);
      assert.equal(payload.deferReview, true);
      return { blanks: [candidate()] };
    },
    repository: {
      async saveRecord(key, b) {
        saved.set(JSON.stringify(key), structuredClone(b));
      },
      async updateRecords(changes) {
        const values = changes.map((c) =>
          c.update(saved.get(JSON.stringify(c.key))),
        );
        changes.forEach((c, i) => saved.set(JSON.stringify(c.key), values[i]));
        return values;
      },
    },
    crossReview: {
      plans: { front: cropPlan, back: cropPlan },
      loadCrop: async (p, c) => {
        assert.deepEqual(c.box, box);
        return p.name;
      },
      requestReview: async (payload) => {
        reviews.push(payload);
        return {
          reviewModel: "test",
          results: payload.items
            .map((t) => result(t.id, t.image === "p0.png" ? 0 : 3))
            .reverse(),
        };
      },
    },
  };
  return { saved, options, pages, records, reviews, decisions };
}

test("三份背面八空分六批，响应倒序仍可按裁片追溯，旧结果不推测批次", async () => {
  const { options, pages, records } = setup(3);
  const pending = [[17, 19, 20], [17, 18, 25], [24, 25]];
  const ids = Array.from({ length: 13 }, (_, i) => String(i + 13));
  pages.forEach((p, i) => Object.assign(p, { paperNumber: i + 1, side: "back", singleSided: true }));
  options.rulesBySide.back = ids.map(id => id + " | 3 | 酸性").join("\n");
  options.crossReview.plans.back = { boxes: new Map(ids.map(id => [id, box])) };
  let next = 0;
  options.requestDecide = async () => {
    const selected = pending[next++];
    return { blanks: ids.map(id => selected.includes(Number(id))
      ? candidate(id, ["17", "20"].includes(id) ? 0 : null)
      : { ...candidate(id), score: 3, audit: { v: 1, route: "decision", reasonCode: "accepted" } }) };
  };
  // Distinguish the papers even when the same question was sent together.
  options.crossReview.loadCrop = async p =>
    "data:image/png;base64," + Buffer.from(String(p.paperNumber)).toString("base64");
  const api = localApi(async (_, init) => {
    const parts = JSON.parse(init.body).contents[0].parts;
    const blanks = [];
    for (let i = 1; i < parts.length; i += 2) {
      const score = Number(Buffer.from(parts[i + 1].inlineData.data, "base64").toString());
      blanks.push(result(parts[i].text.split(" = ")[1], score));
    }
    return Response.json({
      usageMetadata: { promptTokenCount: 40, totalTokenCount: 60, secret: "private" },
      candidates: [{ finishReason: "STOP", content: {
        parts: [{ text: JSON.stringify({ blanks: blanks.reverse() }) }],
      } }],
    });
  });
  options.crossReview.requestReview = body => api("review-crops", body);
  const { usage } = await runDailyGrade(options);
  assert.equal(usage.reviewCalls, 6);
  const log = buildReviewLog(pages, records);
  assert.equal(log.batches.length, 6);
  assert.equal(log.withoutReceipt.length, 0);
  assert.deepEqual(log.batches.map(b => b.imageCount).sort(), [1, 1, 1, 1, 2, 2]);
  assert.equal(log.batches.flatMap(b => b.saved).filter(s => s.currentScore === null).length, 0);
  assert.equal(log.batches.flatMap(b => b.saved).filter(s => s.reasonCode === "review_override").length, 3);
  for (const b of log.batches) {
    assert.deepEqual(b.requestIds, b.saved.map(s => s.cropId));
    assert.deepEqual(b.responseIds, b.requestIds.toReversed());
    assert.equal(b.totalTokens, 60);
    assert.equal(b.inputTokens, 40);
    assert.equal(b.outputTokens, null);
    for (const s of b.saved) assert.equal(s.reviewScore, s.paperNumber);
  }
  assert.doesNotMatch(JSON.stringify(log), /private|手写|判分|酸性|\.png|考试|SYNTHETIC_KEY|base64/);
  const old = records.get(pages[0].name).find(b => b.id === "17");
  delete old.audit.receipt;
  assert.equal(buildReviewLog(pages, records).withoutReceipt.length, 1);
});

test("50 份各 3 个疑难空：集中在 3 题时发 15 组，轮转分散到 13 题时发 26 组", async () => {
  for (const distributed of [false, true]) {
    const { options, records, decisions, reviews } = setup(50);
    const ids = Array.from({ length: 13 }, (_, i) => String(i + 13));
    options.rulesBySide.front = ids.map((id) => id + " | 3 | 酸性").join("\n");
    options.crossReview.plans.front = {
      boxes: new Map(ids.map((k) => [k, box])),
    };
    options.requestDecide = async (payload) => {
      const index = decisions.length;
      decisions.push(payload);
      return {
        blanks: ids.map((id, i) =>
          (i + (distributed ? index * 3 : 0)) % 13 < 3
            ? candidate(id)
            : {
                ...candidate(id),
                score: 3,
                audit: { v: 1, route: "decision", reasonCode: "accepted" },
              },
        ),
      };
    };
    const { usage } = await runDailyGrade(options);
    assert.equal(usage.decisionCalls, 50);
    assert.equal(usage.reviewRequested, 150);
    assert.equal(usage.reviewCalls, distributed ? 26 : 15);
    assert.equal(
      new Set(reviews.flatMap((b) => b.items.map((t) => t.id))).size,
      150,
    );
    assert.equal(pendingCount(records), 0);
  }
});

test("同题满十即发，正反隔离，尾批清空，乱序按编号回填，人工零分保留", async () => {
  const { options, reviews, decisions, pages, records } = setup(26);
  pages.forEach((p, i) => (p.side = i % 2 ? "back" : "front"));
  records.set("p25.png", [{ ...candidate(), score: 0, scoreEdited: true }]);
  const r = await runDailyGrade(options);
  assert.equal(decisions.length, 25);
  assert.deepEqual(
    reviews.map((b) => b.items.length).sort((a, b) => a - b),
    [2, 3, 10, 10],
  );
  assert.deepEqual(r.usage, {
    pages: 25,
    decisionCalls: 25,
    detailCalls: 0,
    reviewRequested: 25,
    reviewCalls: 4,
  });
  for (const batch of reviews)
    for (const item of batch.items) {
      assert.equal(
        Number(item.image.slice(1, -4)) % 2,
        batch.side === "front" ? 0 : 1,
      );
    }
  assert.equal(records.get("p0.png")[0].score, 0);
  assert.equal(records.get("p2.png")[0].score, 3);
  assert.equal(records.get("p25.png")[0].scoreEdited, true);
  assert.equal(records.get("p2.png")[0].x, 0.1);
  assert.equal(pendingCount(records), 0);
});

test("暂停只保留待复核记录，重开无需重评，题框使用原快照", async () => {
  const { options, reviews, saved, pages, decisions } = setup(4);
  options.isStopRequested = () => decisions.length === 4;
  const r = await runDailyGrade(options);
  assert.equal(r.status, "paused");
  assert.equal(reviews.length, 0);
  assert.equal(pendingCount(options.records), 4);
  assert.equal(canExportFullBatch(pages, options.records, {}), false);
  assert.match(buildDailyCsvText(pages, options.records), /未完成/);
  options.records = new Map(
    [...saved].map(([k, v]) => [JSON.parse(k)[1], structuredClone(v)]),
  );
  options.crossReview.plans = {};
  options.isStopRequested = () => false;
  const r2 = await runDailyGrade(options);
  assert.equal(r2.usage.decisionCalls, 0);
  assert.equal(reviews[0].items.length, 4);
  assert.equal(pendingCount(options.records), 0);
});

async function withPendingGroup() {
  const fixture = setup(15);
  const { options, records, pages } = fixture;
  for (const page of pages.slice(0, 10)) {
    const blanks = markPending([candidate()], cropPlan);
    const key = buildPageKey(options.folderKey, page, rule);
    await options.repository.saveRecord(key, blanks);
    records.set(page.name, blanks);
  }
  return fixture;
}

test("复核和快判共用并发上限，停止后等待在途回填，不发送新页和尾批", async () => {
  const { options, decisions, records, reviews } = await withPendingGroup();
  options.concurrency = 2;
  const gate = createDeferred();
  let stop = false;
  const send = options.crossReview.requestReview;
  options.crossReview.requestReview = async (p) => {
    const res = await send(p);
    await gate.promise;
    return res;
  };
  const decide = options.requestDecide;
  options.requestDecide = async (p) => {
    const res = await decide(p);
    await gate.promise;
    return res;
  };
  options.isStopRequested = () => stop;
  const running = runDailyGrade(options);
  await nextTurn();
  assert.equal(decisions.length, 1);
  assert.equal(reviews.length, 1);
  stop = true;
  gate.resolve();
  const r = await running;
  assert.equal(r.status, "paused");
  assert.equal(r.usage.decisionCalls, 1);
  assert.equal(r.usage.reviewCalls, 1);
  assert.equal(pendingCount(records), 1);
  assert.equal(records.get("p0.png")[0].score, 0);
});

test("并发为一时复核裁片失败，排队的新页不再读取或调用模型", async () => {
  const { options, records, reviews, decisions } = await withPendingGroup();
  options.concurrency = 1;
  const started = [];
  options.onPageStart = (p) => started.push(p.name);
  options.crossReview.loadCrop = async () => {
    throw new Error("裁片失败");
  };
  await assert.rejects(runDailyGrade(options), /裁片失败/);
  assert.deepEqual(started, []);
  assert.equal(decisions.length, 0);
  assert.equal(reviews.length, 0);
  assert.equal(pendingCount(records), 10);
});

function threeQuestions() {
  const fixture = setup(2);
  const { options, decisions } = fixture;
  options.concurrency = 2;
  options.rulesBySide.front = rule + "\n18 | 3 | B\n19 | 3 | C";
  options.crossReview.plans.front = {
    boxes: new Map(["17", "18", "19"].map((id) => [id, box])),
  };
  options.requestDecide = async (payload) => {
    decisions.push(payload);
    return { blanks: [candidate(), candidate("18"), candidate("19")] };
  };
  return fixture;
}

test("乱序快判后同时复核两题，批内按扫描顺序发送，逆序回填同页时串行合并", async () => {
  const { options, records, reviews, saved } = threeQuestions();
  const firstPage = createDeferred();
  const decide = options.requestDecide;
  options.requestDecide = async (payload) => {
    if (payload.image === "p0.png") await firstPage.promise;
    return decide(payload);
  };
  const replies = [createDeferred(), createDeferred(), createDeferred()];
  const send = options.crossReview.requestReview;
  options.crossReview.requestReview = async (payload) => {
    const gate = replies[reviews.length];
    const response = await send(payload);
    await gate.promise;
    return response;
  };
  const firstWrite = createDeferred();
  const update = options.repository.updateRecords;
  let writes = 0;
  options.repository.updateRecords = async (changes) => {
    if (++writes === 1) await firstWrite.promise;
    return update(changes);
  };
  const running = runDailyGrade(options);
  await nextTurn();
  assert.deepEqual([...records.keys()], ["p1.png"]);
  firstPage.resolve();
  await nextTurn();
  assert.equal(reviews.length, 2);
  replies[1].resolve();
  replies[0].resolve();
  await nextTurn();
  assert.equal(writes, 1);
  firstWrite.resolve();
  replies[2].resolve();
  const { usage } = await running;
  assert.equal(usage.reviewCalls, 3);
  assert.equal(usage.reviewRequested, 6);
  for (const group of reviews)
    assert.deepEqual(group.items.map((i) => i.image), ["p0.png", "p1.png"]);
  for (const [key, blanks] of saved) {
    const name = JSON.parse(key)[1];
    assert.deepEqual(blanks, records.get(name));
    assert.deepEqual(blanks.map((b) => b.score), Array(3).fill(name === "p0.png" ? 0 : 3));
  }
});

test("一组失败后等待另一组落盘，未发和失败的组下次只补复核", async () => {
  const { options, records, reviews, decisions } = threeQuestions();
  const lastReply = createDeferred();
  const send = options.crossReview.requestReview;
  options.crossReview.requestReview = async (payload) => {
    const response = await send(payload);
    if (payload.rule.startsWith("17")) throw new Error("复核请求失败");
    await lastReply.promise;
    return response;
  };
  let finished = false;
  const failed = assert.rejects(runDailyGrade(options), /复核请求失败/).then(() => {
    finished = true;
  });
  await nextTurn();
  assert.equal(finished, false);
  assert.equal(reviews.length, 2);
  lastReply.resolve();
  await failed;
  assert.equal(pendingCount(records), 4);
  options.crossReview.requestReview = send;
  await runDailyGrade(options);
  assert.equal(decisions.length, 2);
  assert.deepEqual(reviews.map((r) => r.rule.slice(0, 2)), ["17", "18", "17", "19"]);
  assert.equal(pendingCount(records), 0);
});

test("跨卷响应缺漏、重复、非法分数或事务失败，不产生半组写入，后续只补复核", async () => {
  for (const fault of ["missing", "duplicate", "range", "save", "crop"]) {
    const { options, records, decisions } = setup(3);
    const good = options.crossReview.requestReview;
    const save = options.repository.updateRecords;
    const load = options.crossReview.loadCrop;
    if (fault === "save")
      options.repository.updateRecords = async () => {
        throw Error("save");
      };
    if (fault === "crop")
      options.crossReview.loadCrop = async () => {
        throw Error("crop");
      };
    options.crossReview.requestReview = async (p) => {
      const r = await good(p);
      if (fault === "missing") r.results.pop();
      if (fault === "duplicate") r.results[1].id = r.results[0].id;
      if (fault === "range") r.results[2].score = 4;
      return r;
    };
    await assert.rejects(runDailyGrade(options));
    assert.equal(pendingCount(records), 3);
    options.repository.updateRecords = save;
    options.crossReview.requestReview = good;
    options.crossReview.loadCrop = load;
    await runDailyGrade(options);
    assert.equal(decisions.length, 3);
    assert.equal(pendingCount(records), 0);
  }
});

test("回填保留在途人工改分和改位置，拒绝旧批次，对冲突、无法判断、档外分转人工", async () => {
  const { options, saved, pages, records } = setup(3);
  const send = options.crossReview.requestReview;
  options.crossReview.requestReview = async (payload) => {
    const get = (i) =>
      saved.get(
        JSON.stringify(buildPageKey(options.folderKey, pages[i], rule)),
      )[0];
    Object.assign(get(0), { scoreEdited: true, score: 0 });
    Object.assign(get(1), { moved: true, x: 0.81 });
    get(2).pendingReview.id = "replacement";
    return send(payload);
  };
  await runDailyGrade(options);
  assert.equal(records.get("p0.png")[0].scoreEdited, true);
  assert.equal(records.get("p1.png")[0].x, 0.81);
  const original = records.get("p2.png")[0];
  assert.equal(original.score, null);
  original.audit.candidateScore = 0;
  for (const [n, why] of [
    [3, "conflict"],
    [null, "review_unknown"],
    [2, "off_grid"],
    [0, "reviewed"],
  ]) {
    const [b] = applyReview(
      [original],
      "17",
      "replacement",
      { scale: [0, 1, 3] },
      result("token", n),
      "test",
      undefined,
      "human",
    );
    assert.equal(b.score, n === 0 ? 0 : null);
    assert.equal(b.audit.reasonCode, why);
    assert.equal(b.audit.reviewScore, n);
  }
});

test("不猜测重复题号，手动指定题框有效，缺映射在调用前拦截", async () => {
  const template = {
    questions: ["a", "b"].map((id) => ({ id, question: "17", box })),
  };
  assert.equal(mapQuestions(template, [{ id: "17" }])[0].question, null);
  assert.equal(
    mapQuestions(template, [{ id: "17a" }], { "17a": "b" })[0].question.id,
    "b",
  );
  const { options, decisions } = setup(1);
  options.rulesBySide.front += "\n18 | 2 | B";
  await assert.rejects(runDailyGrade(options), /18 空未匹配/);
  assert.equal(decisions.length, 0);
});

function localApi(fetcher) {
  const cfg = createDefaultConfig();
  cfg.provider.active = "google";
  cfg.provider.googleApiKey = "SYNTHETIC_KEY";
  const app = createDesktopServer({
    store: { loadConfig: async () => cfg },
    fetcher,
  });
  return async (route, body, status = 200) => {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]);
    req.url = "/api/daily/" + route;
    req.method = "POST";
    const res = new PassThrough();
    let text = "";
    res.on("data", (d) => (text += d));
    res.writeHead = (n) => {
      res.statusCode = n;
      res.headersSent = true;
    };
    const done = once(res, "end");
    app.server.emit("request", req, res);
    await done;
    assert.equal(res.statusCode, status, text);
    return JSON.parse(text);
  };
}

test("真实路由与模拟模型：延后复核只发快判；十张同题图只发一次，规则只出现一次", async () => {
  let calls = 0;
  let malformed = false;
  const api = localApi(async (url, init) => {
    calls++;
    const body = JSON.parse(init.body);
    if (body.questions) {
      const choice = (key, choice) => ({
        type: "choice",
        choice,
        confidence: 1,
        probabilities: Object.fromEntries(
          Object.keys(body.questions[key].criteria).map((k) => [
            k,
            k === choice ? 1 : 0,
          ]),
        ),
      });
      return Response.json({
        answers: {
          layout: choice("layout", "match"),
          b001: choice("b001", "unknown"),
        },
      });
    }
    const parts = body.contents[0].parts;
    assert.equal(parts.length, 21);
    assert.equal(JSON.stringify(body).split("酸性").length, 2);
    assert.doesNotMatch(
      JSON.stringify(body),
      /candidateScore|confidence|p0.png/,
    );
    const blanks = [];
    for (let i = 1; i < parts.length; i += 2) {
      assert.equal(parts[i + 1].inlineData.data, "aW1n");
      blanks.push(result(parts[i].text.split(" = ")[1], i === 1 ? -1 : 3));
    }
    if (malformed) blanks.pop();
    return Response.json({
      candidates: [
        {
          finishReason: "STOP",
          content: {
            parts: [{ text: JSON.stringify({ blanks: blanks.reverse() }) }],
          },
        },
      ],
    });
  });
  const page = await api("decide", {
    image,
    side: "front",
    rulesText: rule,
    mode: "smart",
    threshold: 0.7,
    deferReview: true,
  });
  assert.equal(page.blanks[0].audit.route, "pending");
  assert.equal(page.summary.reviewCalls, 0);
  assert.equal(calls, 1);
  const items = Array.from({ length: 10 }, (_, i) => ({
    id: "R" + String(i).padStart(12, "0"),
    image,
  }));
  const body = { rule, items, side: "front" };
  const r = await api("review-crops", body);
  assert.equal(calls, 2);
  assert.equal(r.results[0].id, items[0].id);
  assert.equal(r.results[0].score, null);
  assert.equal(r.results[1].score, 3);
  assert.equal(r.receipt.totalTokens, null);
  assert.equal(r.receipt.imageCount, 10);
  assert.deepEqual(r.receipt.responseIds, items.map(t => t.id).reverse());
  await api("review-crops", { ...body, items: [...items, items[0]] }, 400);
  await api("review-crops", { ...body, items: [items[0], items[0]] }, 400);
  await api("review-crops", { ...body, rule: rule + "\n18 | 1 | C" }, 400);
  await api(
    "decide",
    {
      image,
      side: "front",
      rulesText: rule,
      mode: "fast",
      threshold: 0.7,
      deferReview: true,
    },
    400,
  );
  assert.equal(calls, 2);
  malformed = true;
  await api("review-crops", body, 502);
  assert.equal(calls, 3);
});
