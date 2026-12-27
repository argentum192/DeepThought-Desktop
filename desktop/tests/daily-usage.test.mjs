import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import {
  createBusinessTracker,
  createDailyUsage,
  readTokens,
} from "../lib/daily-usage.mjs";
import {
  estimateUsd,
  summarizeUsage,
  savedUsage,
} from "../public/daily/usage.js";
import { planConflicts } from "../public/daily/conflicts.js";
import { mergeReviewDecision } from "../public/daily/decision-rules.js";
import {
  buildDailyMaskPdfBytes,
  maskReadiness,
} from "../public/daily/output.js";
import {
  DECISIONS_URL,
  MODELS_BASE,
} from "../engine/adapters/models/gemini/config.js";

test("用量按上游请求记账，同批快判和整页复核分列，跨卷多图只计一次，失败保留，重启可读", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "daily-usage-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cfg = {
    scanner: { folderPath: "D:/private-test" },
    provider: {
      googleApiKey: "private-key",
      googleModels: {
        decision: "gemini-decision-2",
        review: "gemini-4-hydrogen",
      },
    },
  };
  const run = randomUUID();
  const req = { headers: { "x-daily-run": run, "x-daily-purpose": "batch" } };
  const ledger = createDailyUsage(dir);
  const fast = {
    usage: {
      total_input_tokens: 100,
      total_output_tokens: 0,
      total_tokens: 100,
    },
    secret: "private-answer",
  };
  const vision = {
    usageMetadata: {
      promptTokenCount: 100,
      cachedContentTokenCount: 20,
      thoughtsTokenCount: 5,
      candidatesTokenCount: 10,
      totalTokenCount: 115,
    },
  };
  const modelUrl = MODELS_BASE + "gemini-4-hydrogen:generateContent";
  const submit = ledger.wrap(
    req,
    cfg,
    "decide",
    async (url) => Response.json(url === DECISIONS_URL ? fast : vision),
    { side: "back" },
  );
  assert.deepEqual(await (await submit(DECISIONS_URL)).json(), fast);
  await submit(modelUrl);
  await Promise.all([
    ledger.wrap(req, cfg, "crops", async () => Response.json(vision), {
      items: Array(10),
    })(modelUrl),
    ledger.wrap(
      req,
      cfg,
      "prepare",
      async () => Response.json({ error: "private-error" }, { status: 429 }),
      {},
    )(modelUrl),
    assert.rejects(
      ledger.wrap(
        req,
        cfg,
        "grade",
        async () => {
          throw Error("offline");
        },
        {},
      )(modelUrl),
      /offline/,
    ),
  ]);
  const fresh = createDailyUsage(dir);
  assert.equal((await fresh.read("other")).rows.length, 0);
  const { rows } = await fresh.read(cfg.scanner.folderPath);
  assert.equal(rows.length, 5);
  assert.ok(rows.every((r) => r.run === run && r.purpose === "batch"));
  assert.equal(rows.find((r) => r.stage === "crops").images, 10);
  assert.doesNotMatch(JSON.stringify(rows), /private|generateContent|https/);
  const { total, groups } = summarizeUsage(rows);
  assert.equal(groups.length, 5);
  assert.equal(total.failed, 2);
  assert.equal(total.missing, 2);
  assert.equal(total.unpriced, 2);
  assert.equal(total.billedOutput, 30);
  assert.equal(total.thinking, 10);
  assert.equal(total.total, 330);
  assert.ok(
    Math.abs(total.cost - (10 + 2 * (80 * 1.5 + 20 * 0.075 + 15 * 7.5)) / 1e6) <
      1e-12,
  );
});
test("并行连批慢页不阻塞其他页落盘，统计等待本目录在途回执", { timeout: 10000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "daily-usage-parallel-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ledger = createDailyUsage(dir);
  const run = randomUUID();
  const otherRun = randomUUID();
  const modelUrl = MODELS_BASE + "gemini-4-hydrogen:generateContent";
  function page(folderPath, runId, side, kind, tokens) {
    const business = createBusinessTracker();
    const submit = ledger.wrap(
      { headers: { "x-daily-run": runId, "x-daily-purpose": "batch" } },
      { scanner: { folderPath }, provider: { active: "google" } },
      kind,
      async () => Response.json({ usageMetadata: { totalTokenCount: tokens } }),
      { side },
      business,
    );
    return { business, submit };
  }
  const slow = page("A", run, "front", "decide", 10);
  const fast = page("A", run, "back", "grade", 20);
  const other = page("B", otherRun, "front", "grade", 30);
  await slow.submit(DECISIONS_URL);
  await Promise.all([fast.submit(modelUrl), other.submit(modelUrl)]);
  fast.business.resolve(false, "layout_rejected");
  other.business.resolve(true, "ok");

  let readDone = false;
  const snapshot = ledger.read("A").then((data) => {
    readDone = true;
    return data;
  });
  const separate = await ledger.read("B");
  assert.equal(separate.rows.length, 1);
  assert.equal(separate.rows[0].run, otherRun);
  assert.equal(separate.rows[0].total, 30);
  const onDisk = await createDailyUsage(dir).read("A");
  assert.equal(onDisk.rows.length, 1);
  assert.equal(onDisk.rows[0].side, "back");
  assert.equal(onDisk.rows[0].businessCode, "layout_rejected");
  assert.equal(readDone, false);

  await slow.submit(modelUrl);
  slow.business.resolve(true, "ok");
  const settled = await snapshot;
  assert.ok(settled.rows.some((r) => r.stage === "decision" && r.businessOk));
  const { rows, skipped, unsaved } = await ledger.read("A");
  assert.equal(skipped + unsaved, 0);
  assert.ok(rows.every((r) => r.run === run && r.purpose === "batch"));
  const { total } = summarizeUsage(rows);
  assert.equal(total.calls, 3);
  assert.equal(total.total, 40);
  assert.equal(total.businessPassed, 2);
  assert.equal(total.businessFailed, 1);
  assert.deepEqual(
    rows.filter((r) => r.businessOk).map((r) => r.stage).sort(),
    ["decision", "review"],
  );
});

test("兼容供应商不重复计思考，未知模型不推算，缺失保持空值", () => {
  const custom = readTokens({
    usage: {
      prompt_tokens: 10,
      completion_tokens: 12,
      total_tokens: 22,
      completion_tokens_details: { reasoning_tokens: 5 },
    },
  });
  assert.equal(custom.billedOutput, 12);
  assert.equal(
    estimateUsd({ ...custom, google: false, model: "gemini-4-hydrogen" }),
    null,
  );
  assert.equal(
    readTokens({ usageMetadata: { promptTokenCount: -1 } }).input,
    null,
  );
  assert.equal(
    summarizeUsage([{ ...readTokens(null), status: 200 }]).total.total,
    undefined,
  );
  assert.match(
    savedUsage(
      new Map([
        [
          "a",
          [
            { audit: { decisionModel: "d", reviewModel: "r" } },
            { audit: { decisionModel: "d", reviewModel: "r" } },
          ],
        ],
      ]),
    ),
    /快判 1 次、整页复核 1 次/,
  );
});
test("复核为准保留零分，档外或不清仍待核，原冲突只按最新记录回填", () => {
  const r = { entry: { max: 3, scale: [0, 1, 3] }, candidateScore: 3 };
  assert.equal(mergeReviewDecision(r, { score: 0 }).score, 0);
  assert.equal(mergeReviewDecision(r, { score: 0 }, "human").score, null);
  for (const score of [2, null])
    assert.equal(mergeReviewDecision(r, { score }).score, null);
  const b = {
    id: "Q",
    max: 3,
    score: null,
    moved: true,
    x: 0.52,
    audit: {
      mode: "smart",
      route: "human",
      reasonCode: "conflict",
      candidateScore: 3,
      reviewScore: 0,
      reviewModel: "m",
    },
  };
  const plan = planConflicts(
    [{ name: "x", side: "back" }],
    new Map([["x", [b]]]),
    () => "Q | 3 | 【分档=0,1,3】A",
    () => ["key"],
  );
  assert.equal(plan.count, 1);
  const apply = plan.jobs[0].update;
  assert.equal(apply([b])[0].score, 0);
  assert.equal(apply([{ ...b, x: 0.63 }])[0].x, 0.63);
  assert.equal(apply([{ ...b, scoreEdited: true, score: 1 }])[0].score, 1);
  assert.equal(apply([{ ...b, scoreEdited: true }])[0].score, null);
  assert.equal(
    apply([{ ...b, audit: { ...b.audit, reviewScore: 1 } }])[0].score,
    null,
  );
  assert.equal(b.score, null);
});
test("手动套印保留页序，不为待核空打叉，不为待核页标正确率，不放行已评分缺坐标和未评页", () => {
  const pages = [
    { name: "x", side: "front", paperNumber: 1 },
    { name: "y", side: "back", paperNumber: 1 },
  ];
  const valid = { id: "1", score: 1, max: 1, x: 0.5, y: 0.5 };
  const pending = { ...valid, score: null, x: null };
  const records = new Map([
    ["x", [valid, pending]],
    ["y", [valid]],
  ]);
  const options = { pages, records, dimensions: { width: 185, height: 260 } };
  assert.throws(() => buildDailyMaskPdfBytes(options), /确认分数/);
  assert.equal(maskReadiness(pages, records, {}, true).blockedPages, 0);
  const make = () =>
    Buffer.from(
      buildDailyMaskPdfBytes({ ...options, allowPending: true }),
    ).toString();
  const pdf = make();
  assert.equal((pdf.match(/\/Type \/Page\b/g) || []).length, 2);
  assert.equal((pdf.match(/ Tj ET/g) || []).length, 1);
  assert.equal((pdf.match(/ l S/g) || []).length, 2);
  assert.equal(pending.score, null);
  records.set("x", [pending]);
  assert.match(make(), /\/Count 2/);
  records.set("x", [{ ...valid, x: null }]);
  assert.equal(maskReadiness(pages, records, {}, true).blockedPages, 1);
  assert.throws(make, /落笔位置/);
  records.delete("x");
  assert.throws(make, /尚未完成批阅/);
});


test('MDL-05 business tracker never times out at 15s and settles only once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const tracker = createBusinessTracker();
  let resolved = null;
  tracker.promise.then((v) => { resolved = v; });
  t.mock.timers.tick(20000);
  await Promise.resolve();
  assert.equal(resolved, null, '20s request must still be pending (old 15s bug)');
  t.mock.timers.tick(30000);
  await Promise.resolve();
  assert.equal(resolved, null, '50s request must still be pending');
  tracker.resolve(true, 'ok');
  await tracker.promise;
  assert.deepEqual(resolved, { ok: true, code: 'ok' });
  t.mock.timers.tick(300000);
  await Promise.resolve();
  assert.equal(tracker.code, 'ok', 'late timer must not overwrite settled business result');

  const timeoutTracker = createBusinessTracker({ timeoutMs: 60000 });
  t.mock.timers.tick(59999);
  await Promise.resolve();
  assert.equal(timeoutTracker.code, undefined);
  t.mock.timers.tick(1);
  assert.deepEqual(await timeoutTracker.promise, { ok: null, code: 'unresolved_timeout' });
});

test('model presets contain no retired 2.5 / claude-sonnet-4 defaults and match param capabilities', async () => {
  const chat = await import('../engine/adapters/models/chat-compatible.js');
  const cfg = await import('../engine/adapters/models/gemini/config.js');
  assert.deepEqual(Object.values(chat.OPENROUTER_PRESET.models), [
    'google/gemini-3.5-flash-lite',
    'google/gemini-4-hydrogen',
    'google/gemini-4-carbon',
  ]);
  const dead = new Set(['google/gemini-2.5-flash', 'google/gemini-2.5-pro', 'anthropic/claude-sonnet-4', 'qwen/qwen2.5-vl-72b-instruct']);
  for (const id of chat.OPENROUTER_SUGGESTED_MODELS) {
    assert.ok(!dead.has(id), 'suggested model must not be retired: ' + id);
    assert.match(id, /^[a-z0-9-]+\/[\w.-]+$/);
  }
  for (const id of Object.values(chat.OPENROUTER_PRESET.models)) {
    assert.ok(chat.OPENROUTER_SUGGESTED_MODELS.includes(id));
  }
  assert.ok(!cfg.GOOGLE_SUGGESTED_MODELS.includes('gemini-2.5-flash'));
  assert.ok(!cfg.GOOGLE_SUGGESTED_MODELS.includes('gemini-2.5-pro'));
  assert.ok(cfg.GOOGLE_SUGGESTED_MODELS.includes('gemini-3.8-flash'));
  assert.ok(cfg.GOOGLE_SUGGESTED_MODELS.includes('gemini-3.5-flash-lite'));
  assert.equal(cfg.supportsThinkingLevel('gemini-3.8-flash'), true);
  assert.equal(cfg.supportsThinkingBudget('gemini-3.8-flash'), false);
});
