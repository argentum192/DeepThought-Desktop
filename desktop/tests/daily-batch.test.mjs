import test from "node:test";
import assert from "node:assert/strict";
import {
  selectGradeTargets,
  applyFixedPositions,
  runDailyGrade,
} from "../public/daily/batch.js";
import { buildPageKey } from "../public/daily/repository.js";

const pages = [
  {
    name: "a.jpg",
    size: 10,
    mtimeMs: 100,
    side: "front",
    paperNumber: 1,
    pageNumber: 1,
  },
  {
    name: "b.jpg",
    size: 10,
    mtimeMs: 100,
    side: "back",
    paperNumber: 1,
    pageNumber: 2,
  },
  {
    name: "c.jpg",
    size: 10,
    mtimeMs: 100,
    side: "front",
    paperNumber: 2,
    pageNumber: 3,
  },
];
const rulesBySide = { front: "1 | 2 | A", back: "1 | 2 | C" };

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeRepo(failOnName = "") {
  const calls = [];
  return {
    calls,
    async saveRecord(key, value) {
      calls.push({ key: [...key], value: structuredClone(value) });
      if (key[1] === failOnName)
        throw new Error("模拟第 " + key[1] + " 页写库中止");
    },
  };
}

test("D02 batch targets skip graded pages and single mode targets current page only", () => {
  const existing = new Map([["a.jpg", [{ id: "1", score: 1 }]]]);
  assert.deepEqual(
    selectGradeTargets({
      batch: true,
      pages,
      currentIndex: 0,
      records: existing,
    }).map((p) => p.name),
    ["b.jpg", "c.jpg"],
  );
  assert.deepEqual(
    selectGradeTargets({
      batch: false,
      pages,
      currentIndex: 2,
      records: existing,
    }).map((p) => p.name),
    ["c.jpg"],
  );
});

test("D02 pause mid-first-page saves only page 1; simulated reopen then batch grades exactly remaining 2 pages", async () => {
  const repo = makeRepo();
  const records = new Map();
  let stopFlag = false;
  const firstStarted = deferred();
  const releaseFirst = deferred();
  const calls = [];

  const runP = runDailyGrade({
    batch: true,
    concurrency: 1,
    pages,
    currentIndex: 0,
    records,
    folderKey: "C:\\D",
    rulesBySide,
    positions: {},
    repository: repo,
    loadImage: async (p) => "img:" + p.name,
    requestGrade: async ({ image }) => {
      const name = image.slice(4);
      calls.push(name);
      if (name === "a.jpg") {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
      return { blanks: [{ id: "1", max: 2, score: 2, x: 0.2, y: 0.2 }] };
    },
    isStopRequested: () => stopFlag,
  });

  await firstStarted.promise;
  stopFlag = true; // teacher clicks pause while page 1 request is in flight
  releaseFirst.resolve();
  const r1 = await runP;
  assert.equal(r1.status, "paused");
  assert.equal(r1.message, "已暂停，完成页已保存。");
  assert.equal(r1.gradedCount, 1);
  assert.deepEqual(calls, ["a.jpg"], "only page 1 sent to model");
  assert.equal(records.size, 1);

  // Simulated browser reopen: rebuild memory map solely from persisted IndexedDB keys.
  const recordsAfterReload = new Map(
    repo.calls.map((c) => [c.key[1], c.value]),
  );
  assert.equal(recordsAfterReload.size, 1);
  calls.length = 0;
  const r2 = await runDailyGrade({
    batch: true,
    pages,
    currentIndex: 0,
    records: recordsAfterReload,
    folderKey: "C:\\D",
    rulesBySide,
    positions: {},
    repository: repo,
    loadImage: async (p) => "img:" + p.name,
    requestGrade: async ({ image }) => {
      calls.push(image.slice(4));
      return { blanks: [{ id: "1", max: 2, score: 2, x: 0.3, y: 0.3 }] };
    },
    isStopRequested: () => false,
  });
  assert.equal(r2.status, "completed");
  assert.equal(r2.gradedCount, 2);
  assert.deepEqual(
    calls,
    ["b.jpg", "c.jpg"],
    "resume grades only remaining two pages",
  );
  assert.equal(recordsAfterReload.size, 3);
});

test("D02 model failure on page 1 never escalates model or touches page 2; save failure preserves old manual result and pre-captured key", async () => {
  // Scenario A: model error on first target aborts immediately (single call, no retry/escalation, next pages untouched).
  const calls = [];
  const recordsA = new Map();
  await assert.rejects(
    runDailyGrade({
      batch: true,
      concurrency: 1,
      pages,
      currentIndex: 0,
      records: recordsA,
      folderKey: "C:\\D",
      rulesBySide,
      positions: {},
      repository: makeRepo(),
      loadImage: async (p) => "img:" + p.name,
      requestGrade: async ({ image }) => {
        calls.push(image.slice(4));
        throw new Error("上游视觉服务 503，请稍后重试");
      },
    }),
    /上游视觉服务 503/,
  );
  assert.deepEqual(
    calls,
    ["a.jpg"],
    "one failed model call only; no model escalation or page 2 visit",
  );
  assert.equal(recordsA.size, 0);

  // Scenario B: single-page regrade where model succeeds but IndexedDB write fails -> old manual result kept in memory.
  const oldManual = [{ id: "1", max: 2, score: 0, manual: true }];
  const recordsB = new Map([["a.jpg", oldManual]]);
  await assert.rejects(
    runDailyGrade({
      batch: false,
      pages,
      currentIndex: 0,
      records: recordsB,
      folderKey: "C:\\D",
      rulesBySide,
      positions: {},
      repository: makeRepo("a.jpg"),
      loadImage: async (p) => "img:" + p.name,
      requestGrade: async () => ({
        blanks: [{ id: "1", max: 2, score: 2, x: 0.2, y: 0.2 }],
      }),
      confirm: () => true,
    }),
    /写库中止/,
  );
  assert.equal(
    recordsB.get("a.jpg"),
    oldManual,
    "old manual 0 record preserved when persistence fails",
  );

  // Scenario C: live rules object mutated during model request cannot alter pre-captured requestKey.
  const mutableRules = { front: "1 | 2 | A", back: "1 | 2 | C" };
  const repoC = makeRepo();
  await runDailyGrade({
    batch: false,
    pages,
    currentIndex: 0,
    records: new Map(),
    folderKey: "C:\\D",
    rulesBySide: mutableRules,
    positions: {},
    repository: repoC,
    loadImage: async (p) => "img:" + p.name,
    requestGrade: async () => {
      mutableRules.front = "1 | 2 | 新规则";
      return { blanks: [{ id: "1", max: 2, score: 2, x: 0.1, y: 0.1 }] };
    },
  });
  assert.deepEqual(
    repoC.calls[0].key,
    buildPageKey("C:\\D", pages[0], "1 | 2 | A"),
    "rulesText captured before model await",
  );
});

test("D02 single-page regrade confirm and fixedPositions request flag + position mapping", async () => {
  const manualRec = [{ id: "1", max: 2, score: 0, manual: true }];
  const records = new Map([["a.jpg", manualRec]]);
  const repo = makeRepo();
  let modelCalls = 0;

  const cancelled = await runDailyGrade({
    batch: false,
    pages,
    currentIndex: 0,
    records,
    folderKey: "C:\\D",
    rulesBySide,
    positions: {},
    repository: repo,
    loadImage: async () => "x",
    requestGrade: async () => {
      modelCalls++;
      return { blanks: [] };
    },
    confirm: () => false,
  });
  assert.equal(cancelled.status, "cancelled");
  assert.equal(modelCalls, 0);

  await runDailyGrade({
    batch: false,
    pages,
    currentIndex: 0,
    records,
    folderKey: "C:\\D",
    rulesBySide,
    positions: {},
    repository: repo,
    loadImage: async () => "x",
    requestGrade: async () => {
      modelCalls++;
      return { blanks: [{ id: "1", max: 2, score: 2, x: 0.2, y: 0.2 }] };
    },
    confirm: (msg) => msg.includes("人工校正"),
  });
  assert.equal(modelCalls, 1);
  assert.equal(records.get("a.jpg")[0].score, 2);

  // Page without preset positions -> fixedPositions false, model coordinates kept.
  const pos = { front: { 1: [0.66, 0.77] } };
  const repoBack = makeRepo();
  let payload = null;
  await runDailyGrade({
    batch: false,
    pages,
    currentIndex: 1,
    records: new Map(),
    folderKey: "C:\\D",
    rulesBySide,
    positions: pos,
    repository: repoBack,
    loadImage: async () => "x",
    requestGrade: async (p) => {
      payload = p;
      return { blanks: [{ id: "1", max: 2, score: 1, x: 0.1, y: 0.1 }] };
    },
  });
  assert.equal(payload.fixedPositions, false);
  assert.deepEqual(repoBack.calls[0].value[0], {
    id: "1",
    max: 2,
    score: 1,
    x: 0.1,
    y: 0.1,
  });

  // Page with preset positions -> fixedPositions true and positions applied to committed blanks.
  const repoFront = makeRepo();
  await runDailyGrade({
    batch: false,
    pages,
    currentIndex: 0,
    records: new Map(),
    folderKey: "C:\\D",
    rulesBySide,
    positions: pos,
    repository: repoFront,
    loadImage: async () => "x",
    requestGrade: async (p) => {
      payload = p;
      return { blanks: [{ id: "1", max: 2, score: 1, x: 0.1, y: 0.1 }] };
    },
  });
  assert.equal(payload.fixedPositions, true);
  assert.deepEqual(repoFront.calls[0].value[0], {
    id: "1",
    max: 2,
    score: 1,
    x: 0.66,
    y: 0.77,
  });
  assert.deepEqual(
    applyFixedPositions([{ id: "1", x: 0 }], { 1: [0.3, 0.4] })[0],
    { id: "1", x: 0.3, y: 0.4 },
  );
});

test("D02 empty or invalid target rules rejected before onStart UI side effects", async () => {
  let started = false;
  await assert.rejects(
    runDailyGrade({
      batch: true,
      pages,
      currentIndex: 0,
      records: new Map(),
      rulesBySide: { front: "1 | 2 | A", back: "   " },
      repository: makeRepo(),
      loadImage: async () => "x",
      requestGrade: async () => ({ blanks: [] }),
      onStart: () => {
        started = true;
      },
    }),
    /请填写背面评分表/,
  );
  assert.equal(started, false);
});
