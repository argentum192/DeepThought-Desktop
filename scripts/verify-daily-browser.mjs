// Real Chrome verification for daily IndexedDB storage & batch/print flows (D01/D02).
// Uses ONLY Node built-ins + global WebSocket (Node 22+) + local Chrome, zero npm packages.
// Runs against an isolated temp dataDir, temp Chrome profile, and a fixed ephemeral loopback origin
// (same origin across real page reloads). All model responses come from an in-process fake fetcher.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { findChrome, sleep, launchChrome } from "./lib/cdp-browser.mjs";

const serverModuleUrl = process.env.PG_VERIFY_SERVER_MODULE
  ? pathToFileURL(path.resolve(process.env.PG_VERIFY_SERVER_MODULE)).href
  : new URL("../desktop/server.mjs", import.meta.url).href;
const { createDesktopServer } = await import(serverModuleUrl);

const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const PNG_BYTES = Buffer.from(PNG_BASE64, "base64");

const decisionsFixture = JSON.parse(
  fs.readFileSync(
    new URL("../desktop/tests/fixtures/daily-decisions-cases.json", import.meta.url),
    "utf8",
  ),
);
const DECISIONS_API_URL =
  "https://generativelanguage.googleapis.com/v1beta/decisions";

export function parseVerifyStage(argv = []) {
  const allowed = new Set(["d01", "d02", "decisions"]);
  let stage = "d01";
  let seen = false;
  for (const arg of argv) {
    if (typeof arg !== "string" || !arg.startsWith("--stage=")) {
      throw new Error(
        "Unknown argument (expected --stage=d01|d02|decisions): " + arg,
      );
    }
    if (seen) throw new Error("Duplicate --stage argument");
    stage = arg.slice("--stage=".length);
    seen = true;
  }
  if (!allowed.has(stage)) {
    throw new Error(
      `Unknown verify stage "${stage}" (allowed: d01, d02, decisions); refusing to fall back to d01`,
    );
  }
  return stage;
}

function makeDecisionChoiceAnswer(choice, criteriaObj, confidence) {
  const keys = Object.keys(criteriaObj);
  const restCount = Math.max(1, keys.length - 1);
  const restProb = Number(((1 - confidence) / restCount).toFixed(6));
  const probs = {};
  for (const k of keys) probs[k] = k === choice ? confidence : restProb;
  return { type: "choice", choice, confidence, probabilities: probs };
}

function makeDecisionsResponseForBody(body, state) {
  const qKeys = Object.keys(body.questions || {}).filter((k) => k !== "layout");
  const answers = {
    layout: makeDecisionChoiceAnswer("match", body.questions.layout.criteria, 0.995),
  };
  // Fixture 7-blank page: use exact supplied乱序 decisionResponse
  if (qKeys.length === 7 && body.questions.b003?.criteria?.s2) {
    return structuredClone(decisionsFixture.decisionResponse);
  }
  for (const key of qKeys) {
    const q = body.questions[key];
    const criteria = q.criteria || {};
    const forceReview =
      Array.isArray(state.forceReviewInstructionIds) &&
      state.forceReviewInstructionIds.some((id) =>
        String(q.instructions || "").includes("只看 " + id),
      );
    if (forceReview) {
      answers[key] = makeDecisionChoiceAnswer("unknown", criteria, 0.99);
    } else {
      const preferred = criteria.s1 ? "s1" : Object.keys(criteria)[0];
      answers[key] = makeDecisionChoiceAnswer(preferred, criteria, 0.99);
    }
  }
  return { answers };
}

// Wrapper inspecting request body schema/rules so daily/prepare is never confused with daily/grade.
function makeDailyModelFetcher(state) {
  return async (url, init) => {
    const u = String(url);
    const body = init?.body ? JSON.parse(init.body) : {};
    const props = body?.generationConfig?.responseSchema?.properties || {};
    if (state.stage === "decisions" && (u === DECISIONS_API_URL || body.questions?.layout)) {
      state.decisionCalls++;
      const imageBlocks = (body.input || []).filter((p) => p.type === "image");
      state.decisionRequests.push({
        url: u,
        body,
        questionCount: Object.keys(body.questions || {}).length,
        imageCount: imageBlocks.length,
        imageMime: imageBlocks[0]?.mime_type || null,
      });
      if (state.failNextDecisionStatus) {
        const code = state.failNextDecisionStatus;
        state.failNextDecisionStatus = 0;
        await sleep(20);
        return Response.json(
          { error: { message: "upstream rate limit with secret key should be redacted" } },
          { status: code },
        );
      }
      await sleep(15);
      return Response.json({ ...makeDecisionsResponseForBody(body, state),
        usage: {total_input_tokens:100, total_output_tokens:0, total_tokens:100} });
    }
    if (props.blanks) {
      if (state.stage === "decisions") {
        state.reviewCalls++;
        const rules = JSON.parse(body.contents[0].parts[0].text);
        state.reviewRequests.push({
          ids: rules.map((r) => r.id),
          systemPrompt: body.systemInstruction?.parts?.[0]?.text || "",
        });
        if (state.hangNextReview) {
          state.hangNextReview = false;
          state.reviewGateStarted = true;
          if (state.reviewGatePromise) await state.reviewGatePromise;
          await sleep(30);
        } else {
          await sleep(15);
        }
        const isFixtureSubset =
          rules.length === 4 && rules.some((r) => r.id === "2(2)");
        const payload = isFixtureSubset
          ? structuredClone(decisionsFixture.reviewPayload)
          : {
              blanks: rules.map((r) => ({
                id: r.id,
                score: r.max,
                transcription: "模拟转录",
                reason: "模拟复核理由",
              })),
            };
        return Response.json({
          usageMetadata: {promptTokenCount:40, candidatesTokenCount:12, thoughtsTokenCount:8, totalTokenCount:60},
          candidates: [
            {
              finishReason: "STOP",
              content: { parts: [{ text: JSON.stringify(payload) }] },
            },
          ],
        });
      }
      state.gradeCalls++;
      const rules = JSON.parse(body.contents[0].parts[0].text);
      if (state.gradeGate) await state.gradeGate;
      if (state.hangFirstCall && state.gradeCalls === state.callOffset + 1) {
        state.firstCallStarted = true;
        // Delay long enough for UI pause click to land while page 1 is still in flight, but complete cleanly.
        await sleep(180);
      } else {
        await sleep(15);
      }
      return Response.json({
        candidates: [
          {
            finishReason: "STOP",
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    blanks: rules.map((r, i) => ({
                      id: r.id,
                      score: i === 1 ? 0 : r.max,
                      transcription: r.answer,
                      reason: "模拟逐空判分",
                      x: 250,
                      y: 300 + i * 200,
                    })),
                  }),
                },
              ],
            },
          },
        ],
      });
    }
    if (props.front && props.back) {
      return Response.json({
        candidates: [
          {
            finishReason: "STOP",
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    front: "1(1) | 2 | A\n1(2) | 3 | B",
                    back: "1(1) | 2 | C\n1(2) | 3 | D",
                  }),
                },
              ],
            },
          },
        ],
      });
    }
    throw new Error(
      "Unexpected model fetch in daily browser verify: " +
        url +
        " schema=" +
        JSON.stringify(Object.keys(props)),
    );
  };
}

async function main() {
  const stage = parseVerifyStage(process.argv.slice(2));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pg-d-browser-verify-"));
  const profileDir = path.join(tmp, "Chrome Profile 固定配置");
  const dataDir = path.join(tmp, "data");
  const scanA = path.join(tmp, "目录A 同名卷");
  const scanB = path.join(tmp, "目录B 同名卷");
  const scanC = path.join(tmp, "目录C 三页批阅");
  const scanD = path.join(tmp, "目录D 快判智能样卷");
  const scanE = path.join(tmp, "目录E 三页智能复核暂停");
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(scanA, { recursive: true });
  fs.mkdirSync(scanB, { recursive: true });
  fs.mkdirSync(scanC, { recursive: true });
  fs.mkdirSync(scanD, { recursive: true });
  fs.mkdirSync(scanE, { recursive: true });
  for (const n of ["卷1.png", "卷2.png", "卷3.png", "卷4.png"])
    fs.writeFileSync(path.join(scanA, n), PNG_BYTES);
  for (const n of ["卷1.png", "卷2.png"])
    fs.writeFileSync(path.join(scanB, n), PNG_BYTES);
  for (const n of ["卷1.png", "卷2.png", "卷3.png"])
    fs.writeFileSync(path.join(scanC, n), PNG_BYTES);
  for (const n of ["卷1.png", "卷2.png", "卷3.png", "卷4.png", "卷5.png", "卷6.png"])
    fs.writeFileSync(path.join(scanD, n), PNG_BYTES);
  for (const n of ["卷1.png", "卷2.png", "卷3.png"])
    fs.writeFileSync(path.join(scanE, n), PNG_BYTES);

  const modelState = {
    stage,
    gradeCalls: 0,
    callOffset: 0,
    hangFirstCall: false,
    firstCallStarted: false,
    decisionCalls: 0,
    reviewCalls: 0,
    decisionRequests: [],
    reviewRequests: [],
    forceReviewInstructionIds: [],
    hangNextReview: false,
    reviewGateStarted: false,
    reviewGatePromise: null,
    reviewGateResolve: null,
    failNextDecisionStatus: 0,
  };
  const app = createDesktopServer({
    dataDir,
    fetcher: makeDailyModelFetcher(modelState),
  });
  const addr = await app.listen(0, "127.0.0.1");
  const origin = `http://127.0.0.1:${addr.port}`;
  let browser = null;

  try {
    await fetch(origin + "/api/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: { googleApiKey: "SYNTHETIC_BROWSER_VERIFY_KEY" },
      }),
    });
    await fetch(origin + "/api/folder/select", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ folderPath: scanA, sortOrder: "name-asc" }),
    });

    browser = await launchChrome(profileDir);
    // Auto-accept native JS dialogs (confirm/alert) so headless Chrome never blocks on modal prompts,
    // including after real Page.reload where window.confirm resets to native.
    browser.client.on("Page.javascriptDialogOpening", () => {
      browser.client
        .send(
          "Page.handleJavaScriptDialog",
          { accept: true },
          browser.sessionId,
        )
        .catch(() => {});
    });
    await browser.navigate(origin + "/daily.html");
    const ev = browser.evalJs;

    const waitInPage = async (expr, label, timeoutMs = 10000) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        const ok = await ev(
          `(() => { try { return Boolean(${expr}); } catch { return false; } })()`,
        );
        if (ok) return true;
        await sleep(40);
      }
      throw new Error("Timed out in browser waiting for: " + label);
    };

    await waitInPage(
      `document.getElementById('path').value !== ''`,
      "initial folder loaded",
    );
    const folderInfo = await ev(`(async () => {
      const f = (await (await fetch('/api/folder/files?sort=name-asc')).json()).files;
      return { folder: document.getElementById('path').value, files: f };
    })()`);
    const folderA = folderInfo.folder;
    assert.equal(folderInfo.files.length, 4);

    const frontRules = "1(1) | 2 | A\n1(2) | 3 | B";
    const backRules = "1(1) | 2 | C\n1(2) | 3 | D";
    await ev(`(() => {
      const f = document.getElementById('front'), b = document.getElementById('back');
      f.value = ${JSON.stringify(frontRules)}; f.dispatchEvent(new Event('change'));
      b.value = ${JSON.stringify(backRules)}; b.dispatchEvent(new Event('change'));
    })()`);
    await waitInPage(
      `document.getElementById('ruleCount').textContent.includes('正面 2 空')`,
      "rules persisted in UI",
    );
    await sleep(120); // allow front/back reloadResults async reads to settle

    // Verify native DB identity/version/object store and write a legacy-key record through raw IndexedDB.
    const legacySeed = await ev(`(async () => {
      const openDb = () => new Promise((resolve, reject) => {
        const r = indexedDB.open('paper-grader-daily', 1);
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
      const db = await openDb();
      const storeNames = [...db.objectStoreNames];
      const version = db.version;
      const listing = await (await fetch('/api/folder/files?sort=name-asc')).json();
      const firstFile = listing.files.find(x => x.name === '卷1.png');
      const legacyKey = [${JSON.stringify(folderA)}, firstFile.name, firstFile.size, firstFile.mtimeMs, 'front', ${JSON.stringify(frontRules)}.trim()];
      await new Promise((resolve, reject) => {
        const tx = db.transaction('pages', 'readwrite');
        tx.objectStore('pages').put([
          { id: '1(1)', max: 2, answer: 'A', score: 0, transcription: 'A', reason: '旧版人工改 0', x: 0.3, y: 0.4, manual: true },
          { id: '1(2)', max: 3, answer: 'B', score: 3, transcription: 'B', reason: '旧版得分', x: 0.3, y: 0.6 },
        ], legacyKey);
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error || new Error('seed abort'));
      });
      db.close();
      const { createDailyRepository, buildPageKey } = await import('/daily/repository.js');
      const repo = createDailyRepository();
      const restoredViaRepo = await repo.loadRecord(buildPageKey(${JSON.stringify(folderA)}, { ...firstFile, side: 'front' }, ${JSON.stringify(frontRules)}));
      return { version, storeNames, legacyScore0: restoredViaRepo?.[0]?.score };
    })()`);
    assert.equal(legacySeed.version, 1);
    assert.deepEqual(legacySeed.storeNames, ["pages"]);
    assert.equal(legacySeed.legacyScore0, 0);
    console.log(
      "D01 browser: native IndexedDB paper-grader-daily v1 / pages store + legacy primary key readable OK",
    );

    // REAL page reload on same origin & same Chrome profile: legacy record + localStorage prefs restored.
    await browser.reload();
    await waitInPage(
      `document.getElementById('path').value !== '' && document.getElementById('progress').textContent.includes('已评 1 / 4 页')`,
      "page 1 restored after reload",
    );
    const afterReload = await ev(`(() => ({
      origin: location.origin,
      ruleText: document.getElementById('front').value,
      prefsKeyPresent: Boolean(localStorage.getItem('daily:settings:' + document.getElementById('path').value)),
      scoreText: document.getElementById('score').textContent,
      resultsText: document.getElementById('results').textContent,
    }))()`);
    assert.equal(afterReload.origin, origin, "reload used exact same origin");
    assert.equal(
      afterReload.ruleText,
      frontRules,
      "rules restored from daily:settings:<folder>",
    );
    assert.equal(afterReload.prefsKeyPresent, true);
    assert.ok(
      afterReload.resultsText.includes("已校正") ||
        afterReload.scoreText.includes("0"),
      "manual 0 restored after real reload",
    );
    console.log(
      `D01 browser: real page reload on ${origin} with same Chrome profile restored legacy record & prefs OK`,
    );

    // Side change, rule change, and folder with same filename isolate keys and restore on return.
    await ev(
      `(() => { const el = document.getElementById('first'); el.value = 'back'; el.dispatchEvent(new Event('change')); })()`,
    );
    await waitInPage(
      `document.getElementById('progress').textContent.includes('已评 0 / 4 页')`,
      "side change switches key",
    );
    await ev(
      `(() => { const el = document.getElementById('first'); el.value = 'front'; el.dispatchEvent(new Event('change')); })()`,
    );
    await waitInPage(
      `document.getElementById('progress').textContent.includes('已评 1 / 4 页')`,
      "switching back to front restores side key",
    );

    await ev(`(() => {
      const el = document.getElementById('front'); el.value = '1(1) | 2 | 改成其他答案';
      el.dispatchEvent(new Event('change'));
    })()`);
    await waitInPage(
      `document.getElementById('progress').textContent.includes('已评 0 / 4 页')`,
      "rules text change switches key",
    );
    await ev(`(() => {
      const el = document.getElementById('front'); el.value = ${JSON.stringify(frontRules)};
      el.dispatchEvent(new Event('change'));
    })()`);
    await waitInPage(
      `document.getElementById('progress').textContent.includes('已评 1 / 4 页')`,
      "restoring original rules recovers old key",
    );

    await ev(
      `(() => { document.getElementById('path').value = ${JSON.stringify(scanB)}; document.getElementById('open').click(); })()`,
    );
    await waitInPage(
      `document.getElementById('progress').textContent.includes('已评 0 / 2 页')`,
      "folder B with same file names starts empty",
    );
    await ev(
      `(() => { document.getElementById('path').value = ${JSON.stringify(folderA)}; document.getElementById('open').click(); })()`,
    );
    await waitInPage(
      `document.getElementById('progress').textContent.includes('已评 1 / 4 页')`,
      "folder A legacy record still isolated and intact",
    );
    console.log(
      "D01 browser: side/rules/folder primary-key isolation and switch-back recovery OK",
    );

    const summary = {
      ok: true,
      stage,
      serverModule: serverModuleUrl,
      chromeExecutable: findChrome(),
      profileDir,
      origin,
      database: "paper-grader-daily",
      version: legacySeed.version,
      store: "pages",
      checks: [
        "native IndexedDB v1 + pages object store",
        "legacy primary key record readable via new repository",
        "real Page.reload on identical origin & profile restores legacy record and daily:settings prefs",
        "side/rulesText/folder key isolation and switch-back restoration",
      ],
    };

    if (stage === "d02") {
      assert.equal(stage, "d02", "stage identity check for d02");
      summary.checks.push(
        ...(await runD02BrowserChecks({
          origin,
          scanC,
          modelState,
          ev,
          waitInPage,
          browser,
        })),
      );
    } else if (stage === "decisions") {
      assert.equal(stage, "decisions", "stage identity check for decisions");
      const decisionChecks = await runDecisionsBrowserChecks({
        origin,
        scanD,
        scanE,
        modelState,
        ev,
        waitInPage,
        browser,
      });
      assert.ok(
        Array.isArray(decisionChecks) &&
          decisionChecks.length >= 7 &&
          decisionChecks.every((s) => typeof s === "string" && s.length > 0),
        "decisions stage must execute its dedicated verification suite",
      );
      summary.checks.push(...decisionChecks);
      summary.simulatedCalls = {
        decisions: modelState.decisionCalls,
        reviews: modelState.reviewCalls,
      };
    }

    assert.equal(summary.stage, stage);
    console.log("VERIFY_DAILY_BROWSER_OK " + JSON.stringify(summary));
  } finally {
    if (browser) {
      await Promise.race([browser.close().catch(() => {}), sleep(6000)]);
    }
    try {
      app.server.closeAllConnections?.();
    } catch {}
    await Promise.race([app.close().catch(() => {}), sleep(5000)]);
    // Keep cleanup resilient against Chrome file handle release lag.
    for (let i = 0; i < 5; i++) {
      try {
        fs.rmSync(tmp, { recursive: true, force: true });
        break;
      } catch {
        await sleep(300);
      }
    }
  }
}

async function runD02BrowserChecks({
  origin,
  scanC,
  modelState,
  ev,
  waitInPage,
  browser,
}) {
  const frontRules = "1(1) | 2 | A\n1(2) | 3 | B";
  const backRules = "1(1) | 2 | C\n1(2) | 3 | D";
  const checks = [];

  // Open dedicated 3-page folder C via real UI and set rules.
  await ev(`(() => {
    document.getElementById('path').value = ${JSON.stringify(scanC)};
    document.getElementById('open').click();
  })()`);
  await waitInPage(
    `document.getElementById('progress').textContent.includes('已评 0 / 3 页')`,
    "folder C opened with 3 ungraded pages",
  );
  await ev(`(() => {
    const f = document.getElementById('front'), b = document.getElementById('back');
    f.value = ${JSON.stringify(frontRules)}; f.dispatchEvent(new Event('change'));
    b.value = ${JSON.stringify(backRules)}; b.dispatchEvent(new Event('change'));
  })()`);
  await waitInPage(
    `document.getElementById('ruleCount').textContent.includes('正面 2 空')`,
    "folder C rules ready",
  );
  await sleep(150);

  await ev("document.getElementById('dailyBudgetOpen').click()");
  await waitInPage("document.getElementById('dailyBudgetDialog').open", "daily budget opens");
  assert.match(await ev("document.getElementById('dailyBudgetEstimate').textContent"), /3 页.*3 次/);
  await ev(`(() => {
    document.getElementById('dailyBudgetFields').open = true;
    const cap = document.getElementById('dailyBudgetCalls');
    cap.value = '1';
    cap.dispatchEvent(new Event('input'));
    document.getElementById('dailyBudgetDone').click();
  })()`);
  await waitInPage("!document.getElementById('dailyBudgetDialog').open", "daily budget saved");

  // 1) Set serial mode, pause with one page in flight and check persistence.
  assert.equal(await ev("document.getElementById('batchConcurrency').value"), "3");
  await ev(`(() => {
    const limit = document.getElementById('batchConcurrency');
    limit.value = '1';
    limit.dispatchEvent(new Event('change'));
  })()`);
  modelState.hangFirstCall = true;
  modelState.callOffset = modelState.gradeCalls;
  modelState.firstCallStarted = false;
  await ev(`document.getElementById('batch').click()`);
  for (let i = 0; i < 50 && !modelState.firstCallStarted; i++) await sleep(20);
  assert.equal(
    modelState.firstCallStarted,
    true,
    "first page model request is in flight",
  );
  await ev(`document.getElementById('stop').click()`);
  await waitInPage(
    `document.getElementById('notice').textContent === '已暂停，完成页已保存。'`,
    "paused after page 1 committed",
  );
  modelState.hangFirstCall = false;
  assert.equal(
    modelState.gradeCalls - modelState.callOffset,
    1,
    "only one model request for first page",
  );
  await waitInPage(
    `document.getElementById('progress').textContent.includes('已评 1 / 3 页')`,
    "1 of 3 pages in progress label",
  );
  checks.push(
    "batch 3 pages stopped mid-page-1 -> only page 1 model request & 1 page persisted",
  );

  await ev("document.getElementById('batch').click()");
  await waitInPage("document.getElementById('notice').textContent.includes('预算不足') && !document.getElementById('batch').disabled",
    "a second batch in this session respects the earlier reservation");
  assert.equal(modelState.gradeCalls - modelState.callOffset, 1, "daily budget blocks before dispatch");
  checks.push("daily budget estimated 3, reserved 1, prevented a second dispatch");

  // 2) REAL browser reload on same origin/profile then batch resume: only remaining 2 pages requested.
  await browser.reload();
  await waitInPage(
    `document.getElementById('path').value.toLowerCase() === ${JSON.stringify(scanC.toLowerCase())} && document.getElementById('progress').textContent.includes('已评 1 / 3 页')`,
    "page 1 restored after real reload on folder C",
  );
  const callsBeforeResume = modelState.gradeCalls;
  assert.equal(await ev("document.getElementById('batchConcurrency').value"), "1");
  await ev(`(() => {
    const limit = document.getElementById('batchConcurrency');
    limit.value = '2';
    limit.dispatchEvent(new Event('change'));
  })()`);
  let resume;
  modelState.gradeGate = new Promise((resolve) => { resume = resolve; });
  await ev(`document.getElementById('batch').click()`);
  try {
    for (let i = 0; i < 150 && modelState.gradeCalls - callsBeforeResume < 2; i++) await sleep(20);
    assert.equal(modelState.gradeCalls - callsBeforeResume, 2, "two concurrent requests before either returns");
    assert.equal(await ev("document.getElementById('batchConcurrency').disabled"), true);
  } finally {
    modelState.gradeGate = null;
    resume();
  }
  await waitInPage(
    `document.getElementById('notice').textContent === '批阅完成，逐空结果已保存。' && document.getElementById('progress').textContent.includes('已评 3 / 3 页')`,
    "resume completes remaining 2 pages",
  );
  assert.equal(
    modelState.gradeCalls - callsBeforeResume,
    2,
    "resume grades only the remaining two pages",
  );
  checks.push(
    "real reload restores serial limit and one saved page; switching to 2 grades only the two remaining pages concurrently",
  );

  // 3) Manual 0 via real UI score input -> no model call, saved, print stays enabled (0 is a valid score).
  await ev(
    `(() => { const p = document.getElementById('pages'); p.value = '0'; p.dispatchEvent(new Event('change')); })()`,
  );
  await sleep(80);
  const beforeManual0 = modelState.gradeCalls;
  await ev(`(() => {
    const input = document.querySelector('#results input[type="number"]');
    input.value = '0';
    input.dispatchEvent(new Event('change'));
  })()`);
  await waitInPage(
    `document.getElementById('notice').textContent === '已保存人工校正。'`,
    "manual 0 saved",
  );
  assert.equal(
    modelState.gradeCalls,
    beforeManual0,
    "manual score edit never calls model",
  );
  assert.equal(
    await ev(`document.getElementById('download').disabled`),
    false,
    "manual 0 does not block print download",
  );
  checks.push(
    "manual score 0 via UI persisted without model call and print remains enabled",
  );

  // The page-only transform is a preview until saved. A reset restores
  // the original marks without undoing manual scores or touching another page.
  const readRegistration = () => ev(`(() => {
    const get = id => document.getElementById(id);
    const mark = document.querySelector('#markers .print-mark');
    return {
      x: mark.style.left, y: mark.style.top,
      score: document.querySelector('#results input[type=number]').value,
      dx: get('registrationX').valueAsNumber,
      angle: get('registrationAngle').valueAsNumber,
      batchBlocked: get('download').disabled,
      proofBlocked: get('registrationProof').disabled,
    };
  })()`);
  await ev("document.getElementById('markMode').click()");
  await waitInPage("!document.getElementById('positionTools').hidden", "manual positioning enabled");
  const beforeFit = await readRegistration();
  await ev(`(() => {
    const get = id => document.getElementById(id);
    get('pageRegistration').open = true;
    get('registrationX').value = '2';
    get('registrationY').value = '-1';
    get('registrationAngle').value = '0.6';
    get('previewRegistration').click();
  })()`);
  await waitInPage("document.getElementById('registrationStatus').textContent.includes('预览未保存')",
    "page registration preview ready");
  const previewFit = await readRegistration();
  assert.notEqual(previewFit.x, beforeFit.x);
  assert.equal(previewFit.batchBlocked, true);
  assert.equal(previewFit.proofBlocked, false);
  await ev("document.getElementById('saveRegistration').click()");
  await waitInPage("!document.getElementById('resetRegistration').disabled", "page registration saved");
  await ev("document.getElementById('next').click()");
  await waitInPage("document.getElementById('pages').value === '1'", "next page is independent");
  assert.equal((await readRegistration()).dx, 0);
  await ev("document.getElementById('prev').click()");
  await waitInPage("document.getElementById('pages').value === '0'", "return to saved registration");
  assert.deepEqual(await readRegistration(), { ...previewFit, batchBlocked: false });
  await ev("document.getElementById('resetRegistration').click()");
  await waitInPage("document.getElementById('notice').textContent === '本页校准已重置。'",
    "confirmed page registration reset");
  assert.deepEqual(await readRegistration(), beforeFit);
  assert.equal(modelState.gradeCalls, beforeManual0);
  await ev("document.getElementById('pageRegistration').open = false");
  checks.push("D02 page offset and rotation preview, proof gate, save, page isolation, reset and manual zero preserved");

  // 4) Place mark via UI position mode + click on sheet (manual move flag set).
  const placed = await ev(`(async () => {
    const btn = [...document.querySelectorAll('#results button')].find(b => b.textContent === '调整位置' || b.textContent === '设置位置');
    btn.click();
    const rect = document.getElementById('scan').getBoundingClientRect();
    document.getElementById('sheet').dispatchEvent(new MouseEvent('click', {
      bubbles: true, clientX: rect.left + rect.width * 0.61, clientY: rect.top + rect.height * 0.36,
    }));
    return { rectW: rect.width, natural: document.getElementById('scan').naturalWidth };
  })()`);
  assert.ok(
    placed.rectW > 0 && placed.natural > 0,
    "scan image loaded with dimensions",
  );
  await waitInPage(
    `document.getElementById('notice').textContent === '已保存人工校正。'`,
    "clicked blank position saved",
  );
  checks.push("UI position click on sheet saved moved mark coordinate");

  // 5) Import rubric with fixed positions -> anchors persisted; bad coordinate import rejected without clobbering prefs.
  const validImport = {
    front: frontRules,
    back: backRules,
    firstSide: "front",
    positions: {
      front: { "1(1)": [0.2, 0.2], "1(2)": [0.4, 0.4] },
      back: { "1(1)": [0.3, 0.3], "1(2)": [0.5, 0.5] },
    },
  };
  await ev(`(async () => {
    const dt = new DataTransfer();
    dt.items.add(new File([${JSON.stringify(JSON.stringify(validImport))}], 'rubric.json', { type: 'application/json' }));
    const inp = document.getElementById('import');
    inp.files = dt.files;
    inp.dispatchEvent(new Event('change'));
  })()`);
  await waitInPage(
    `document.getElementById('notice').textContent.includes('评分表已导入')`,
    "rubric with fixed positions imported",
  );
  const savedAnchors = await ev(`(() => {
    const prefs = JSON.parse(localStorage.getItem('daily:settings:' + document.getElementById('path').value));
    return prefs.positions.front['1(1)'];
  })()`);
  assert.deepEqual(savedAnchors, [0.2, 0.2]);

  await ev(`(async () => {
    const bad = ${JSON.stringify(JSON.stringify({ ...validImport, positions: { front: { "1(1)": [1.5, 0.2], "1(2)": [0.4, 0.4] } } }))};
    const dt = new DataTransfer();
    dt.items.add(new File([bad], 'bad.json', { type: 'application/json' }));
    const inp = document.getElementById('import');
    inp.files = dt.files;
    inp.dispatchEvent(new Event('change'));
  })()`);
  await waitInPage(
    `document.getElementById('notice').textContent.includes('无效的落笔位置')`,
    "invalid imported position rejected with reason",
  );
  const anchorsAfterBad = await ev(`(() => {
    const prefs = JSON.parse(localStorage.getItem('daily:settings:' + document.getElementById('path').value));
    return prefs.positions.front['1(1)'];
  })()`);
  assert.deepEqual(
    anchorsAfterBad,
    [0.2, 0.2],
    "bad import did not overwrite previous valid anchors",
  );
  checks.push(
    "import rubric with fixed positions persisted; invalid coordinates rejected without clobbering saved prefs",
  );

  // 6) Verify fixedPositions=true sent on model call and preset applied; then unresolved score disables print.
  await ev(`(() => {
    window.confirm = () => true;
    window.__lastFixed = null;
    const of = window.fetch.bind(window);
    window.fetch = (u, init) => { if (String(u).includes('/api/daily/grade') && init?.body) window.__lastFixed = JSON.parse(init.body).fixedPositions; return of(u, init); };
    document.getElementById('one').click();
  })()`);
  await waitInPage(
    `window.__lastFixed === true && document.getElementById('notice').textContent === '批阅完成，逐空结果已保存。'`,
    "regrade with fixedPositions true completed",
  );

  await ev(`(() => {
    const input = document.querySelector('#results input[type="number"]');
    input.value = '';
    input.dispatchEvent(new Event('change'));
  })()`);
  await waitInPage(
    `document.getElementById('download').disabled === true && document.getElementById('print').disabled === true`,
    "unresolved score disables print & download",
  );
  checks.push(
    "regrade with fixed positions calls model with fixedPositions=true; unresolved score disables print/download",
  );

  // Pure module PDF builder also rejects bad coordinates and ungraded pages even if invoked directly.
  const directRefuse = await ev(`(async () => {
    const { buildDailyMaskPdfBytes } = await import('/daily/output.js');
    const pages = [
      { name: 'a.png', side: 'front', pageNumber: 1 },
      { name: 'b.png', side: 'back', pageNumber: 2 },
    ];
    const badCoord = new Map([['a.png', [{ id: '1', score: 2, max: 2, x: 2, y: 0.3 }]]]);
    const missingPage = new Map([['a.png', [{ id: '1', score: 2, max: 2, x: 0.3, y: 0.3 }]]]);
    const dims = { width: 210, height: 297 };
    let badOk = false, missingOk = false;
    try { buildDailyMaskPdfBytes({ all: true, pages, records: badCoord, positions: {}, dimensions: dims }); } catch { badOk = true; }
    try { buildDailyMaskPdfBytes({ all: true, pages, records: missingPage, positions: {}, dimensions: dims }); } catch { missingOk = true; }
    return { badOk, missingOk };
  })()`);
  assert.deepEqual(directRefuse, { badOk: true, missingOk: true });

  // Restore score 0 so all 3 pages are printable again.
  await ev(`(() => {
    const input = document.querySelector('#results input[type="number"]');
    input.value = '0';
    input.dispatchEvent(new Event('change'));
  })()`);
  await waitInPage(
    `document.getElementById('download').disabled === false`,
    "print download re-enabled after restoring 0",
  );

  // 7) Set independent front/back mm offsets, generate 3-page vector mask via real download button (preview data only, no printer), and CSV.
  await ev(`(() => {
    const vals = { width: '210', height: '297', frontX: '5', frontY: '3', backX: '-6', backY: '-4' };
    for (const [id, v] of Object.entries(vals)) { const el = document.getElementById(id); el.value = v; el.dispatchEvent(new Event('change')); }
    window.__captured = [];
    const origCreate = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (blob) => { const u = origCreate(blob); window.__captured.push({ blob, url: u }); return u; };
    window.__names = [];
    window.__origClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () { window.__names.push(this.download); return window.__origClick.apply(this, arguments); };
    document.getElementById('download').click();
    document.getElementById('csv').click();
  })()`);
  await sleep(200);
  const downloads = await ev(`(async () => {
    HTMLAnchorElement.prototype.click = window.__origClick;
    const pdfEntry = window.__captured.find(x => x.blob.type === 'application/pdf');
    const csvEntry = window.__captured.find(x => x.blob.type.includes('text/csv'));
    return {
      pdfName: window.__names.find(n => n.endsWith('.pdf')),
      csvName: window.__names.find(n => n.endsWith('.csv')),
      pdfText: new TextDecoder().decode(await pdfEntry.blob.arrayBuffer()),
      csvBytes: Array.from(new Uint8Array(await csvEntry.blob.arrayBuffer()).slice(0, 3)),
      csvText: await csvEntry.blob.text(),
    };
  })()`);
  assert.equal(downloads.pdfName, "整批-套印蒙版.pdf");
  assert.equal(downloads.csvName, "逐空成绩.csv");
  assert.ok(downloads.pdfText.startsWith("%PDF-1.4\n"));
  assert.equal(
    (downloads.pdfText.match(/\/Type \/Page\b/g) || []).length,
    3,
    "downloaded mask PDF has exactly 3 pages",
  );
  assert.doesNotMatch(downloads.pdfText, /\/Image\b|\.png/);
  const xref = Number(downloads.pdfText.match(/startxref\n(\d+)/)[1]);
  assert.equal(downloads.pdfText.slice(xref, xref + 4), "xref");
  assert.deepEqual(downloads.csvBytes, [0xef, 0xbb, 0xbf]);
  assert.ok(
    downloads.csvText.includes("卷1.png") &&
      downloads.csvText.includes("卷3.png"),
  );

  // Confirm independent offset math on exact same blank at same position for front vs back via output module.
  const offsetDelta = await ev(`(async () => {
    const { buildDailyMaskPdfBytes } = await import('/daily/output.js');
    const mk = (side) => ({ name: side + '.jpg', side });
    const rec = new Map([[mk('front').name, [{ id: '1', score: 2, max: 2, x: 0.5, y: 0.5 }]]]);
    const recBack = new Map([['back.jpg', [{ id: '1', score: 2, max: 2, x: 0.5, y: 0.5 }]]]);
    const p = (d) => new TextDecoder().decode(buildDailyMaskPdfBytes({ all: true, pages: [d], records: d.side === 'back' ? recBack : rec, positions: {}, dimensions: { width: 210, height: 297, frontX: 0, frontY: 0, backX: 10, backY: 5 } }));
    const frontStream = p(mk('front')).match(/stream\\n([\\s\\S]*?)endstream/)[1].match(/([\\d.]+) ([\\d.]+) m/);
    const backStream = p(mk('back')).match(/stream\\n([\\s\\S]*?)endstream/)[1].match(/([\\d.]+) ([\\d.]+) m/);
    const pt = mm => mm * 72 / 25.4;
    return { dxMm: (Number(backStream[1]) - Number(frontStream[1])) / pt(1), dyMm: (Number(backStream[2]) - Number(frontStream[2])) / pt(1) };
  })()`);
  assert.ok(
    Math.abs(offsetDelta.dxMm - 10) < 0.01,
    `backX - frontX = 10mm -> ${offsetDelta.dxMm}`,
  );
  assert.ok(
    Math.abs(offsetDelta.dyMm - -5) < 0.01,
    `backY shift +5mm y -> delta -(-5)? got ${offsetDelta.dyMm}`,
  );

  checks.push(
    "preview mask PDF download: exactly 3 vector pages, no student image, independent front/back mm offsets; CSV BOM & rows OK",
  );
  const split = await ev(`(async () => {
    const get = (id) => document.getElementById(id);
    const change = async (id, value) => {
      get(id).value = value;
      get(id).dispatchEvent(new Event("change"));
      await Promise.resolve();
    };
    const results = [];
    HTMLAnchorElement.prototype.click = function () { window.__names.push(this.download); };
    try {
      for (const side of ["front", "back"]) {
        await change("maskSide", side);
        await change("maskOrder", "reverse");
        if (get("download").disabled) throw Error(get("maskSummary").textContent);
        get("download").click();
        await Promise.resolve();
        const pdf = await window.__captured.at(-1).blob.text();
        results.push({
          name: window.__names.at(-1), summary: get("maskSummary").textContent,
          scope: get("batchSide").value, preview: get("markers").querySelector("text")?.textContent,
          pages: pdf.split("/Type /Page ").length - 1,
          rates: pdf.split("%) Tj").length - 1,
        });
      }
    } finally {
      HTMLAnchorElement.prototype.click = window.__origClick;
    }
    return results;
  })()`);
  assert.deepEqual(split.map((p) => p.name), ["整批正面-套印蒙版.pdf", "整批背面-套印蒙版.pdf"]);
  assert.deepEqual(split.map((p) => p.pages), [2, 1]);
  assert.match(split[0].summary, /卷3.png.*卷1.png/);
  assert.match(split[1].summary, /卷2.png/);
  for (const p of split) {
    assert.equal(p.scope, "both");
    assert.equal(p.rates, p.pages);
    assert.match(p.preview, /%$/);
  }
  checks.push("Front and back masks download separately in reverse sheet order with per-page accuracy");
  return checks;
}

async function runDecisionsBrowserChecks({
  origin,
  scanD,
  scanE,
  modelState,
  ev: rawEv,
  waitInPage,
  browser,
}) {
  const checks = [];
  const pushCheck = (msg) => {
    checks.push(msg);
    logStep("OK " + msg);
  };
  let evalCount = 0;
  const ev = (expr) => {
    const n = ++evalCount;
    const tag = `#${n} ${String(expr).replace(/\s+/g, " ").slice(0, 110)}`;
    return Promise.race([
      rawEv(expr),
      sleep(20000).then(() => {
        throw new Error("Browser evaluate timed out (20s) at " + tag);
      }),
    ]);
  };
  const logStep = (msg) => console.log("[decisions-browser] " + msg);
  const fixture = decisionsFixture;
  const frontRules = fixture.request.rulesText;
  const backRulesD = "b1 | 2 | 背面要点";
  const meta = new Map(
    frontRules.split("\n").map((l) => {
      const [id, max, ...rest] = l.split("|");
      return [id.trim(), { max: Number(max), answer: rest.join("|").trim() }];
    }),
  );

  const setSentinel = () =>
    ev(`document.getElementById('notice').textContent = '__pending_test__'`);
  const waitNotice = (exact, label) =>
    waitInPage(
      `document.getElementById('notice').textContent === ${JSON.stringify(exact)}`,
      label,
    );

  const selectPageIndex = async (i) => {
    await ev(`(() => {
      const p = document.getElementById('pages');
      p.value = ${JSON.stringify(String(i))};
      p.dispatchEvent(new Event('change'));
    })()`);
    await sleep(80);
  };

  const setMode = async (mode, threshold = 0.98) => {
    await ev(`(() => {
      const m = document.getElementById('decisionMode');
      m.value = ${JSON.stringify(mode)};
      m.dispatchEvent(new Event('change'));
      const t = document.getElementById('decisionThreshold');
      t.value = ${JSON.stringify(String(threshold))};
      t.dispatchEvent(new Event('change'));
    })()`);
    await sleep(60);
  };

  const setBlankScore = async (id, value) => {
    await ev(`(() => {
      const row = [...document.querySelectorAll('#results .blank')].find((el) => el.dataset.id === ${JSON.stringify(id)});
      if (!row) throw new Error('blank row not found: ' + ${JSON.stringify(id)});
      document.getElementById('notice').textContent = '__pending_test__';
      const input = row.querySelector('input[type="number"]');
      input.value = ${JSON.stringify(String(value))};
      input.dispatchEvent(new Event('change'));
    })()`);
    await waitNotice("已保存人工校正。", "manual score save for " + id);
    await sleep(40);
  };

  const readRecordByFile = async (fileName, side, rulesText) =>
    ev(`(async () => {
      const { createDailyRepository, buildPageKey } = await import('/daily/repository.js');
      const repo = createDailyRepository();
      const listing = await (await fetch('/api/folder/files?sort=name-asc')).json();
      const f = listing.files.find((x) => x.name === ${JSON.stringify(fileName)});
      const folder = document.getElementById('path').value;
      return (await repo.loadRecord(buildPageKey(folder, { ...f, side: ${JSON.stringify(side)} }, ${JSON.stringify(rulesText)}))) || null;
    })()`);

  const hookDownloads = async (fnBody) =>
    ev(`(async () => {
      window.__dlBlobs = [];
      window.__dlNames = [];
      const origCreate = URL.createObjectURL.bind(URL);
      window.__origCreate = window.__origCreate || origCreate;
      URL.createObjectURL = (b) => { window.__dlBlobs.push(b); return window.__origCreate(b); };
      window.__origAnchorClick = window.__origAnchorClick || HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () { window.__dlNames.push(this.download); };
      try {
        ${fnBody}
        await new Promise((r) => setTimeout(r, 120));
      } finally {
        URL.createObjectURL = window.__origCreate;
        HTMLAnchorElement.prototype.click = window.__origAnchorClick;
      }
      const out = [];
      for (let i = 0; i < window.__dlBlobs.length; i++) {
        const b = window.__dlBlobs[i];
        out.push({ name: window.__dlNames[i], type: b.type, text: await b.text(), bytes: Array.from(new Uint8Array(await b.arrayBuffer()).slice(0, 3)) });
      }
      window.__dlBlobs = [];
      window.__dlNames = [];
      return out;
    })()`);

  await ev(`window.confirm = () => true;`);

  // 1) Open folder D and verify mode UI, prefs persistence and smart call hint.
  await ev(`(() => {
    document.getElementById('path').value = ${JSON.stringify(scanD)};
    document.getElementById('open').click();
  })()`);
  await waitInPage(
    `document.getElementById('progress').textContent.includes('已评 0 / 6 页')`,
    "folder D opened empty",
  );
  assert.ok(
    (await ev(`document.getElementById('modelInfo').textContent`)).includes("每页一次"),
    "detail default keeps 每页一次 wording",
  );
  await ev(`(() => {
    const f = document.getElementById('front'), b = document.getElementById('back');
    f.value = ${JSON.stringify(frontRules)}; f.dispatchEvent(new Event('change'));
    b.value = ${JSON.stringify(backRulesD)}; b.dispatchEvent(new Event('change'));
  })()`);
  await waitInPage(
    `document.getElementById('ruleCount').textContent.includes('正面 7 空')`,
    "front 7-blank rules rendered",
  );
  await sleep(160);

  await ev(`(() => {
    const preset = document.getElementById('dailyPreset');
    preset.value = 'strict';
    preset.dispatchEvent(new Event('change'));
  })()`);
  await waitInPage("document.getElementById('decisionMode').value === 'smart' && document.getElementById('decisionThreshold').value === '0.99' && document.getElementById('conflictPolicy').value === 'human'",
    "strict uses smart review and a teacher decision");
  await setMode("smart", 0.98);
  assert.equal(await ev("document.getElementById('dailyPreset').value"), "", "manual change shows custom mode");
  assert.equal(await ev("document.getElementById('conflictPolicy').value"), "human",
    "a new folder leaves conflicting scores to the teacher");
  const modeUi = await ev(`(() => {
    const prefs = JSON.parse(localStorage.getItem('daily:settings:' + document.getElementById('path').value));
    return {
      mode: document.getElementById('decisionMode').value,
      modelInfo: document.getElementById('modelInfo').textContent,
      note: document.getElementById('modeSwitchNote').textContent,
      scale: document.getElementById('scalePreview').textContent,
      prefsDecision: prefs.decisionPrefs,
      savedRecordsHidden: document.getElementById('progress').textContent,
    };
  })()`);
  assert.equal(modeUi.mode, "smart");
  assert.deepEqual(modeUi.prefsDecision, { mode: "smart", threshold: 0.98 });
  assert.ok(modeUi.modelInfo.includes("每页快判 1 次，疑难空合并复核最多 1 次"), modeUi.modelInfo);
  assert.equal(modeUi.note, "仅影响后续批阅，已评页保留");
  assert.ok(modeUi.scale.includes("0/1.5/3"), modeUi.scale);
  assert.ok(modeUi.savedRecordsHidden.includes("已评 0 / 6 页"), "mode switch does not hide old results or trigger grading");
  pushCheck("UI mode selector, 0.98 threshold, smart call hint, scale preview and per-folder decisionPrefs persisted");

  // 2) Grade page 1 in smart mode with preset-less positions: 1 decision + 1 merged review of only last 4 blanks.
  const d0 = modelState.decisionCalls,
    r0 = modelState.reviewCalls;
  await setSentinel();
  await ev(`document.getElementById('one').click()`);
  await waitNotice("批阅完成，逐空结果已保存。", "smart page 1 grade done");
  assert.equal(modelState.decisionCalls - d0, 1, "smart page 1 exactly 1 fast decision");
  assert.equal(modelState.reviewCalls - r0, 1, "smart page 1 exactly 1 merged review");
  const lastDec = modelState.decisionRequests.at(-1);
  assert.equal(lastDec.questionCount, 8, "layout + 7 questions = 8 shared in one call");
  assert.equal(lastDec.imageCount, 1, "8 questions share 1 image");
  assert.equal(lastDec.imageMime, "image/jpeg");
  assert.deepEqual(modelState.reviewRequests.at(-1).ids, ["2(2)", "3", "4", "5"]);

  const page1Ui = await ev(`(() => ({
    score: document.getElementById('score').textContent,
    settled: document.getElementById('dailySettled').textContent,
    pending: document.getElementById('dailyPending').textContent,
    unplaced: document.getElementById('dailyUnplaced').textContent,
    results: document.getElementById('results').textContent,
    dlDisabled: document.getElementById('download').disabled,
    printDisabled: document.getElementById('print').disabled,
    csvDisabled: document.getElementById('csv').disabled,
    posHint: document.getElementById('positionHint').textContent,
    reuseDisabled: document.getElementById('reusePositions').disabled,
  }))()`);
  assert.ok(page1Ui.score.includes("已确认小计 5.5 / 12 分"), page1Ui.score);
  assert.equal(page1Ui.settled, "已定分 0 / 6 页");
  assert.equal(page1Ui.pending, "教师待核 1 页 / 2 空");
  assert.equal(page1Ui.unplaced, "待定位 1 页 / 7 空");
  assert.ok(page1Ui.results.includes("快判候选 0 分 · 61%　复核 1 分　请确认"), "exact conflict text with 0 candidate rendered");
  assert.ok(page1Ui.results.includes("未转录"), "fast non-reviewed blanks labeled 未转录");
  assert.equal(page1Ui.dlDisabled && page1Ui.printDisabled, true, "pending scores cannot print");
  assert.equal(page1Ui.csvDisabled, false, "CSV export works even without positions and with pending scores");
  assert.ok(page1Ui.posHint.includes("尚无落笔位置，可从已校正样卷复用或手动设置"));
  assert.equal(page1Ui.reuseDisabled, true, "reuse disabled until coordinates complete");

  const csvOut = await hookDownloads(`document.getElementById('csv').click();`);
  assert.equal(csvOut.length, 1);
  assert.deepEqual(csvOut[0].bytes, [0xef, 0xbb, 0xbf]);
  assert.ok(csvOut[0].text.includes('"未完成"') && csvOut[0].text.includes("未转录"));
  pushCheck("smart page without preset: 8 questions share 1 image, 1 fast + 1 review of 4 blanks, pending blocks print not CSV, exact conflict text");

  await ev("document.getElementById('showUsage').click()");
  await waitInPage("document.getElementById('usageHeadline').textContent.includes('160 Token')", "usage dialog shows both calls");
  assert.equal(await ev("document.getElementById('usageRange').options.length"), 2);
  await ev("document.getElementById('usageDialog').close()");
  await ev("document.getElementById('dailyReviewDesk').click()");
  await waitInPage("document.getElementById('reviewDeskDialog').open", "daily review desk opens");
  await ev(`(() => {
    const select = document.getElementById('reviewDeskReason');
    select.value = 'score';
    select.dispatchEvent(new Event('change'));
  })()`);
  await waitInPage("document.querySelectorAll('#reviewDeskList [data-review-index]').length === 2",
    "review desk excludes position-only items from pending scores");
  await ev("document.querySelectorAll('#reviewDeskList [data-review-index]')[1].click()");
  await waitInPage("!document.getElementById('reviewDeskDialog').open && document.activeElement.matches('#results .blank[data-id=\"5\"] input')",
    "review desk jumps to the second pending blank");
  pushCheck("strict preset, custom settings and review desk score filter and navigation");
  // 3) Manual score 0 on blank 4 + manual position move on blank 1(1): flags and audit independent.
  await ev("document.getElementById('scoreReview').click()");
  await waitInPage("document.activeElement.matches('#results .blank[data-id=\"4\"] input')",
    "first teacher-only blank focused");
  await setSentinel();
  await ev(`(() => {
    const field = document.activeElement;
    field.value = '0';
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  })()`);
  await waitNotice("已保存人工校正。", "manual zero saved with Enter");
  await waitInPage("document.activeElement.matches('#results .blank[data-id=\"5\"] input')",
    "next teacher-only blank focused on the same page");
  assert.equal(await ev("document.getElementById('dailyPending').textContent"), "教师待核 1 页 / 1 空");
  await ev(`(() => {
    const row = [...document.querySelectorAll('#results .blank')].find((el) => el.dataset.id === '1(1)');
    row.querySelector('button').click();
    const sheet = document.getElementById('sheet');
    const rect = document.getElementById('scan').getBoundingClientRect();
    document.getElementById('notice').textContent = '__pending_test__';
    sheet.dispatchEvent(new MouseEvent('click', {
      bubbles: true,
      clientX: rect.left + rect.width * 0.41,
      clientY: rect.top + rect.height * 0.25,
    }));
  })()`);
  await waitNotice("已保存人工校正。", "manual position move on 1(1) saved");
  await sleep(60);

  const recAfterEdits = await readRecordByFile("卷1.png", "front", frontRules);
  const b4Saved = recAfterEdits.find((b) => b.id === "4");
  const b1Saved = recAfterEdits.find((b) => b.id === "1(1)");
  assert.equal(b4Saved.score, 0);
  assert.equal(b4Saved.manual, true);
  assert.equal(b4Saved.scoreEdited, true);
  assert.equal(b4Saved.audit.reasonCode, "conflict", "machine audit unchanged after manual score edit");
  assert.equal(b1Saved.moved, true);
  assert.equal(b1Saved.manual, true);
  assert.notEqual(b1Saved.scoreEdited, true, "position-only move never sets scoreEdited");
  assert.equal(b1Saved.score, 2);
  const row1Text = await ev(`[...document.querySelectorAll('#results .blank')].find((el) => el.dataset.id === '1(1)').textContent`);
  assert.ok(row1Text.includes("快判（位置已调）") && !row1Text.includes("已改分"), row1Text);

  // Seed legacy no-audit record on page 3 (front) with complete positions -> old + new records coexist after real reload.
  await ev(`(async () => {
    const legacyBlanks = ${JSON.stringify(
      fixture.expected.ids.map((id) => {
        const p = fixture.positions.front[id];
        return {
          id,
          max: meta.get(id).max,
          answer: meta.get(id).answer,
          score: 0,
          transcription: "旧作答",
          reason: "旧版人工0",
          x: p[0],
          y: p[1],
          manual: true,
        };
      }),
    )};
    const listing = await (await fetch('/api/folder/files?sort=name-asc')).json();
    const f = listing.files.find((x) => x.name === '卷3.png');
    const folder = document.getElementById('path').value;
    const key = [folder, f.name, f.size, f.mtimeMs, 'front', ${JSON.stringify(frontRules)}.trim()];
    const db = await new Promise((res, rej) => { const r = indexedDB.open('paper-grader-daily', 1); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    await new Promise((res, rej) => { const tx = db.transaction('pages', 'readwrite'); tx.objectStore('pages').put(legacyBlanks, key); tx.oncomplete = res; tx.onabort = () => rej(tx.error); });
    db.close();
  })()`);
  await browser.reload();
  await waitInPage(
    `document.getElementById('path').value !== '' && document.getElementById('progress').textContent.includes('已评 2 / 6 页')`,
    "legacy + smart records restored together after reload",
  );
  const prefsAfterReload = await ev(`JSON.parse(localStorage.getItem('daily:settings:' + document.getElementById('path').value)).decisionPrefs`);
  assert.deepEqual(prefsAfterReload, { mode: "smart", threshold: 0.98 }, "mode prefs survive real reload");

  await selectPageIndex(2); // page 3 legacy record
  const legacyView = await ev(`(() => ({
    score: document.getElementById('score').textContent,
    results: document.getElementById('results').textContent,
    reuseDisabled: document.getElementById('reusePositions').disabled,
  }))()`);
  assert.ok(legacyView.score.includes("0 / 12 分"), legacyView.score);
  assert.ok(legacyView.results.includes("已校正"), "legacy no-audit record renders legacy correction label");
  assert.equal(legacyView.reuseDisabled, false, "complete positioned saved page enables reuse");

  await setSentinel();
  await ev(`document.getElementById('reusePositions').click()`);
  await waitInPage(
    `document.getElementById('notice').textContent.includes('预设已保存')`,
    "front preset reused from page 3",
  );
  const reusedFront = await ev(`JSON.parse(localStorage.getItem('daily:settings:' + document.getElementById('path').value)).positions.front`);
  assert.deepEqual(reusedFront["二-①"], fixture.positions.front["二-①"]);
  pushCheck("manual score 0 (scoreEdited+manual) vs position-only move (moved, source from audit), legacy+new records mixed after reload, reuse preset from complete page");

  // 4) Trial on page 1 never overwrites manual 0 or positions; cleared on switch page and close restores original view.
  await selectPageIndex(0);
  const beforeTrialRec = await readRecordByFile("卷1.png", "front", frontRules);
  const markersBefore = await ev(`document.getElementById('markers').children.length`);
  const td0 = modelState.decisionCalls,
    tr0 = modelState.reviewCalls;
  await setSentinel();
  await ev(`document.getElementById('tryDecision').click()`);
  await waitInPage(
    `!document.getElementById('tryPanel').hidden && document.getElementById('trySummary').textContent.includes('未保存')`,
    "trial panel visible",
  );
  assert.equal(modelState.decisionCalls - td0, 1, "trial costs 1 decision");
  assert.equal(modelState.reviewCalls - tr0, 1, "smart trial costs 1 review");
  const tryInfo = await ev(`(() => ({
    count: document.getElementById('tryResults').children.length,
    text: document.getElementById('tryResults').textContent,
    markers: document.getElementById('markers').children.length,
    resultsStillVisible: document.getElementById('results').textContent.length > 0,
    input4: [...document.querySelectorAll('#results .blank')].find((el) => el.dataset.id === '4').querySelector('input').value,
  }))()`);
  assert.equal(tryInfo.count, 7);
  assert.ok(tryInfo.text.includes("原成绩 0 / 1"), "trial side-by-side comparison shows original manual 0");
  assert.equal(tryInfo.markers, markersBefore, "trial never draws model落笔 marks");
  assert.equal(tryInfo.resultsStillVisible, true, "original results stay displayed alongside preview");
  assert.equal(tryInfo.input4, "0", "original manual 0 still in original score input");
  const afterTrialRec = await readRecordByFile("卷1.png", "front", frontRules);
  assert.deepEqual(afterTrialRec, beforeTrialRec, "trial never writes IndexedDB record");

  await selectPageIndex(1);
  assert.equal(await ev(`document.getElementById('tryPanel').hidden`), true, "trial cleared on page switch");
  await selectPageIndex(0);
  // Trial again then close via close button
  await setSentinel();
  await ev(`document.getElementById('tryDecision').click()`);
  await waitInPage(`!document.getElementById('tryPanel').hidden`, "trial panel open again");
  await ev(`document.getElementById('closeTry').click()`);
  await waitNotice("已关闭试判预览，原成绩与位置保持不变。", "trial closed");
  assert.equal(await ev(`document.getElementById('tryPanel').hidden`), true);
  assert.equal(
    await ev(`[...document.querySelectorAll('#results .blank')].find((el) => el.dataset.id === '4').querySelector('input').value`),
    "0",
    "after closing preview original manual 0 intact",
  );
  pushCheck("trial preview side-by-side, never writes IndexedDB/progress/markers, never overwrites manual 0, cleared on page switch and close");

  assert.equal(await ev("document.getElementById('proof').disabled"), true);
  await ev("document.getElementById('allowPending').click()");
  await waitInPage("!document.getElementById('proof').disabled", "mask override enables proof");
  const partial = await hookDownloads("document.getElementById('proof').click()");
  assert.ok(partial[0].text.startsWith("%PDF-1.4"));
  assert.ok(!partial[0].text.includes(" Tj ET"), "no accuracy on pending page");
  await ev("document.getElementById('allowPending').click()");
  await waitInPage("document.getElementById('proof').disabled", "mask override off");
  pushCheck("Usage and pending mask override checked");
  // 5) Manual edit blank 5 -> 1: all determined -> 6.5 / 12 分; preset coords on unmoved blanks -> single calibration mask works.
  await setBlankScore("5", 1);
  await waitInPage(
    `document.getElementById('score').textContent.includes('6.5 / 12 分')`,
    "page 1 confirmed total 6.5 / 12",
  );
  const scoreTextFinal = await ev(`document.getElementById('score').textContent`);
  assert.ok(scoreTextFinal.includes("本页 6.5 / 12 分"), scoreTextFinal);

  // Page 1 coords: 1(1) manually moved valid; other 6 unmoved get front preset from reuse -> all 7 valid.
  await waitInPage(`document.getElementById('proof').disabled === false`, "single-page proof enabled once scores and coords ready");
  const proofDl = await hookDownloads(`document.getElementById('proof').click();`);
  assert.equal(proofDl.length, 1);
  assert.ok(proofDl[0].name.endsWith("-套印蒙版.pdf"));
  assert.ok(proofDl[0].text.startsWith("%PDF-1.4\n"));
  assert.equal((proofDl[0].text.match(/\/Type \/Page\b/g) || []).length, 1);
  assert.doesNotMatch(proofDl[0].text, /\/Image\b|\.png/);
  const xrefIdx = Number(proofDl[0].text.match(/startxref\n(\d+)/)[1]);
  assert.equal(proofDl[0].text.slice(xrefIdx, xrefIdx + 4), "xref");

  // Verify manual moved 1(1) position won over preset in PDF output: preset 1(1) is 0.32, manual click was 0.41
  assert.ok(
    Math.abs(
      (await readRecordByFile("卷1.png", "front", frontRules)).find((b) => b.id === "1(1)").x - 0.41,
    ) < 0.03,
    "manual moved coordinate preserved over preset",
  );

  // Independent back preset + clear back preset keeps front preset and never alters stored record coordinates.
  const importJson = JSON.stringify({
    front: frontRules,
    back: backRulesD,
    firstSide: "front",
    positions: { front: fixture.positions.front, back: { b1: [0.35, 0.45] } },
  });
  await ev(`(async () => {
    const dt = new DataTransfer();
    dt.items.add(new File([${JSON.stringify(importJson)}], 'preset.json', { type: 'application/json' }));
    const inp = document.getElementById('import');
    inp.files = dt.files;
    inp.dispatchEvent(new Event('change'));
  })()`);
  await waitInPage(
    `document.getElementById('notice').textContent.includes('评分表已导入')`,
    "preset import done",
  );
  await sleep(150);
  await selectPageIndex(1); // back page 卷2.png
  const recBackBeforeClear = await readRecordByFile("卷1.png", "front", frontRules);
  await setSentinel();
  await ev(`document.getElementById('clearPositions').click()`);
  await waitInPage(
    `document.getElementById('notice').textContent.includes('已清除背面预设')`,
    "back preset cleared independently",
  );
  const posAfterClearBack = await ev(`JSON.parse(localStorage.getItem('daily:settings:' + document.getElementById('path').value)).positions`);
  assert.equal(Boolean(posAfterClearBack.back), false, "back preset removed");
  assert.ok(posAfterClearBack.front && posAfterClearBack.front["二-①"], "front preset independent and kept");
  assert.deepEqual(await readRecordByFile("卷1.png", "front", frontRules), recBackBeforeClear, "clearing preset leaves saved record coordinates untouched");
  pushCheck("6.5 / 12 confirmed page total; single calibration mask vector-only download; independent front/back presets; clear preset keeps records");

  // 6) Switch modes without losing results; fast mode makes 1 decision 0 review and cannot print while human pending.
  const callsBeforeSwitch = modelState.decisionCalls + modelState.reviewCalls + modelState.gradeCalls;
  await selectPageIndex(0);
  await setMode("detail", 0.98);
  await setMode("fast", 0.98);
  const recAfterModeSwitch = await readRecordByFile("卷1.png", "front", frontRules);
  assert.deepEqual(recAfterModeSwitch, recBackBeforeClear, "switching modes does not touch saved scores");
  assert.equal(modelState.decisionCalls + modelState.reviewCalls + modelState.gradeCalls, callsBeforeSwitch, "mode switch triggers zero model calls");

  const fd0 = modelState.decisionCalls,
    fr0 = modelState.reviewCalls;
  await setSentinel();
  await ev(`document.getElementById('one').click()`);
  await waitNotice("批阅完成，逐空结果已保存。", "fast page regrade done");
  assert.equal(modelState.decisionCalls - fd0, 1, "fast page makes 1 fast call");
  assert.equal(modelState.reviewCalls - fr0, 0, "fast page makes 0 review calls");
  assert.equal(await ev(`document.getElementById('print').disabled && document.getElementById('download').disabled`), true, "fast mode with pending scores cannot print");
  assert.equal(await ev(`document.getElementById('scoreReview').disabled`), false, "score-pending filter available for fast human blanks");

  // Failure recovery: simulated upstream 429 -> friendly safe error, old saved result preserved, no retry.
  await setMode("smart", 0.98);
  const oldRecBeforeFail = await readRecordByFile("卷1.png", "front", frontRules);
  modelState.failNextDecisionStatus = 429;
  const dFail0 = modelState.decisionCalls;
  await setSentinel();
  await ev(`document.getElementById('one').click()`);
  await waitInPage(
    `document.getElementById('notice').classList.contains('error') && document.getElementById('notice').textContent.includes('429')`,
    "simulated 429 surfaced as readable error notice",
  );
  const failNotice = await ev(`document.getElementById('notice').textContent`);
  assert.match(failNotice, /快判服务限流（429），本页未保存/);
  assert.ok(!failNotice.includes("upstream rate limit with secret"));
  assert.equal(modelState.decisionCalls - dFail0, 1, "429 not retried automatically");
  assert.deepEqual(await readRecordByFile("卷1.png", "front", frontRules), oldRecBeforeFail, "failed page never overwrote prior record");
  pushCheck("mode switching zero-call/non-destructive; fast 1 decision 0 review cannot print with pending; 429 safe error preserves prior record & no retry");

  await setSentinel();
  await ev("document.getElementById('one').click()");
  await waitNotice("批阅完成，逐空结果已保存。", "manual policy regrade");
  const beforeApply = modelState.decisionCalls + modelState.reviewCalls;
  await ev(`(() => {
    const policy = document.getElementById('conflictPolicy');
    policy.value = 'review'; policy.dispatchEvent(new Event('change'));
  })()`);
  await waitInPage("!document.getElementById('applyConflicts').disabled", "existing conflicts available");
  await ev("document.getElementById('applyConflicts').click()");
  await waitInPage("document.getElementById('notice').textContent.includes('已对 1 个冲突')", "existing conflict applied locally");
  const resolved = await readRecordByFile("卷1.png", "front", frontRules);
  assert.equal(resolved.find(b=>b.id==="4").score, 1);
  assert.equal(resolved.find(b=>b.id==="5").score, null);
  assert.equal(modelState.decisionCalls + modelState.reviewCalls, beforeApply);
  pushCheck("Existing conflict resolved locally without changing unreadable blank");
  // 7) Folder E: 3-page smart batch paused DURING first-page review -> only page 1 saved; reload -> only remaining 2 graded.
  await ev(`(() => {
    document.getElementById('path').value = ${JSON.stringify(scanE)};
    document.getElementById('open').click();
  })()`);
  await waitInPage(
    `document.getElementById('progress').textContent.includes('已评 0 / 3 页')`,
    "folder E opened",
  );
  const eRules = "p1 | 1 | A\np2 | 1 | B";
  await ev(`(() => {
    const f = document.getElementById('front'), b = document.getElementById('back');
    f.value = ${JSON.stringify(eRules)}; f.dispatchEvent(new Event('change'));
    b.value = ${JSON.stringify(eRules)}; b.dispatchEvent(new Event('change'));
  })()`);
  await waitInPage(
    `document.getElementById('ruleCount').textContent.includes('正面 2 空')`,
    "folder E rules ready",
  );
  await sleep(160);
  await setMode("smart", 0.98);

  modelState.forceReviewInstructionIds = ["p2"];
  await ev(`(() => {
    const limit = document.getElementById('batchConcurrency');
    limit.value = '1';
    limit.dispatchEvent(new Event('change'));
  })()`);
  modelState.hangNextReview = true;
  modelState.reviewGateStarted = false;
  let releaseGate;
  modelState.reviewGatePromise = new Promise((res) => {
    releaseGate = res;
  });
  modelState.reviewGateResolve = releaseGate;

  const dE0 = modelState.decisionCalls,
    rE0 = modelState.reviewCalls;
  await setSentinel();
  await ev(`document.getElementById('batch').click()`);
  for (let i = 0; i < 200 && !modelState.reviewGateStarted; i++) await sleep(15);
  assert.equal(modelState.reviewGateStarted, true, "first page reached review model call and is gated");

  await ev(`document.getElementById('stop').click()`);
  await sleep(60);
  // While review gate still closed, nothing committed yet and next page untouched
  assert.ok(
    (await ev(`document.getElementById('progress').textContent`)).includes("已评 0 / 3 页"),
    "page not committed before review finishes",
  );
  releaseGate();
  await waitNotice("已暂停，完成页已保存。", "paused after first page review + commit");

  assert.equal(modelState.decisionCalls - dE0, 1, "paused batch made only 1 decision call");
  assert.equal(modelState.reviewCalls - rE0, 1, "paused batch made only 1 review call");
  assert.ok(
    (await ev(`document.getElementById('progress').textContent`)).includes("已评 1 / 3 页"),
    "exactly 1 of 3 pages saved",
  );

  await browser.reload();
  await waitInPage(
    `document.getElementById('path').value.toLowerCase() === ${JSON.stringify(scanE.toLowerCase())} && document.getElementById('progress').textContent.includes('已评 1 / 3 页')`,
    "page 1 restored after real reload on folder E",
  );
  assert.equal(await ev(`document.getElementById('decisionMode').value`), "smart", "smart mode pref restored on folder E");

  const dR0 = modelState.decisionCalls,
    rR0 = modelState.reviewCalls;
  await setSentinel();
  await ev(`document.getElementById('batch').click()`);
  await waitNotice("批阅完成，逐空结果已保存。", "resume batch completed");
  await waitInPage(
    `document.getElementById('progress').textContent.includes('已评 3 / 3 页')`,
    "all 3 pages saved after resume",
  );
  assert.equal(modelState.decisionCalls - dR0, 2, "resume made 2 decision calls for remaining 2 pages only");
  assert.equal(modelState.reviewCalls - rR0, 2, "resume made 2 review calls for remaining 2 pages only");
  modelState.forceReviewInstructionIds = [];
  pushCheck("3-page smart batch paused mid first-page review -> 1 page in IndexedDB after commit; real reload -> only remaining 2 pages requested");

  assert.equal(typeof origin, "string");
  return checks;
}

const isMainScript =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMainScript) {
  main().catch((err) => {
    console.error(
      "VERIFY_DAILY_BROWSER_FAILED:",
      err?.stack || err?.message || err,
    );
    process.exit(1);
  });
}
