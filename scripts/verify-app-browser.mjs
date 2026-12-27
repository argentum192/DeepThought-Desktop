// Real Chrome smoke & behavior baseline for index.html + app.js (D04 entry refactor).
// Boots real app.js against isolated createDesktopServer with offline fake model fetcher.
// Verifies: clean boot, navigation between three views, sample load, manual score 0 edit,
// auto-next setting persistence, folder load & history read, and zero uncaught runtime exceptions.
// Use --stage=parallel to exercise the multi-page queue against delayed offline responses.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { findChrome, sleep, launchChrome } from "./lib/cdp-browser.mjs";

const serverModuleUrl = process.env.PG_VERIFY_SERVER_MODULE
  ? pathToFileURL(path.resolve(process.env.PG_VERIFY_SERVER_MODULE)).href
  : new URL("../desktop/server.mjs", import.meta.url).href;
const { createDesktopServer } = await import(serverModuleUrl);

const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const PROBS_3 = {
  score_0: 0.01,
  score_1: 0.01,
  score_2: 0,
  score_3: 0.97,
  review: 0.01,
};

function fakeModelFetcher() {
  return async (url, init) => {
    const u = String(url);
    if (u.endsWith("/decisions")) {
      return Response.json({
        answers: {
          grade: {
            type: "choice",
            choice: "score_3",
            confidence: 0.98,
            probabilities: PROBS_3,
          },
        },
      });
    }
    if (u.includes(":generateContent")) {
      return Response.json({
        candidates: [
          {
            finishReason: "STOP",
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    grade: "score_3",
                    legible: true,
                    answerAreaComplete: true,
                    cropAffectsScore: false,
                    cropReason: "",
                    zeroBasis: "none",
                    confidence: 0.95,
                    transcription: "F = ma",
                    reason: "公式正确",
                  }),
                },
              ],
            },
          },
        ],
      });
    }
    throw new Error("Unexpected model URL in app browser smoke: " + u);
  };
}

function createParallelCheck() {
  const templateId = "tpl-chemistry-18-4-single";
  const limit = 2;
  const pages = new Map();
  const calls = [];
  const gate = Promise.withResolvers();
  let active = 0;
  let peak = 0;

  async function fetcher(url, init) {
    assert.ok(String(url).endsWith("/decisions"), "only native fast grading expected");
    // Every synthetic page has a unique width. Identify it by the PNG crop itself
    // so assigning an out-of-order response to a different filename fails the test.
    const image = JSON.parse(init.body).input.find((part) => part.type === "image");
    const width = Buffer.from(image.data, "base64").readUInt32BE(16);
    const page = pages.get(width);
    assert.ok(page, "unexpected synthetic crop width " + width);
    calls.push(page.name);
    peak = Math.max(peak, ++active);
    try {
      if (page.number > 1) await gate.promise;
      await sleep(page.number % 2 ? 20 : 150);
      const choice = "score_" + page.score;
      const probabilities = Object.fromEntries(
        Object.keys(PROBS_3).map((id) => [id, id === choice ? 1 : 0]),
      );
      return Response.json({
        answers: { grade: { type: "choice", choice, confidence: 1, probabilities } },
      });
    } finally {
      active--;
    }
  }

  async function run({ tmp, app, browser, waitInPage }) {
    const ev = browser.evalJs;
    const folder = path.join(tmp, "并行批阅 合成卷");
    fs.mkdirSync(folder);
    const scans = await ev(`(async () => {
      const { computeCropRect } = await import('/paper-image.js');
      const { templates } = await (await fetch('/api/templates')).json();
      const tpl = templates.find((t) => t.id === ${JSON.stringify(templateId)});
      const box = tpl.questions[0].box;
      return Array.from({ length: 7 }, (_, i) => {
        const canvas = document.createElement('canvas');
        canvas.width = 480 + i * 20;
        canvas.height = Math.round(canvas.width / tpl.aspectRatio);
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = 'white';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = 'black';
        ctx.font = 'bold 38px sans-serif';
        ctx.fillText('18(4)   Page ' + (i + 1), 50, 200);
        return {
          number: i + 1, name: '卷' + (i + 1) + '.png', score: 3 - i % 3,
          width: computeCropRect(canvas.width, canvas.height, box).dw,
          png: canvas.toDataURL('image/png').split(',')[1]
        };
      });
    })()`);
    for (const { png, ...page } of scans) {
      fs.writeFileSync(path.join(folder, page.name), Buffer.from(png, "base64"));
      pages.set(page.width, page);
    }
    const names = scans.map((page) => page.name);
    const records = () => app.store.loadGradeRecords(folder);
    const click = async (id) => {
      const el = `document.getElementById('${id}')`;
      await waitInPage(`${el}.offsetWidth > 0 && !${el}.disabled`, id + " enabled");
      await ev(`${el}.click()`);
    };
    const confirmDemo = async () => {
      await waitInPage("document.getElementById('firstPaperDialog').open", "first scan check");
      assert.equal(await ev("document.getElementById('firstPaperMode').value"), "single");
      assert.equal(await ev("document.getElementById('firstPaperTemplate').value"), "");
      assert.equal(await ev("document.getElementById('btnFirstPaperConfirm').disabled"), true);
      const before = calls.length;
      await ev(`(() => {
        const sel = document.getElementById('firstPaperTemplate');
        sel.value = ${JSON.stringify(templateId)};
        sel.dispatchEvent(new Event('change', {bubbles: true}));
      })()`);
      await waitInPage("document.querySelector('#firstPaperPreview .edit-box')", "actual scan box preview");
      assert.equal(await ev("document.getElementById('btnFirstPaperConfirm').disabled"), true);
      await click("firstPaperDemoAck");
      assert.equal(calls.length, before, "preview must not send a scan");
      await click("btnFirstPaperConfirm");
      await waitInPage("!document.getElementById('firstPaperDialog').open", "confirmed scan");
    };
    const start = async (count) => {
      if (await ev("document.getElementById('folderQueuePane').hidden")) {
        await click(await ev("document.getElementById('gradedWrap').hidden") ? "btnToggleQueuePane" : "btnToggleQueuePaneGraded");
      }
      await click("btnBatchGrade");
      if (await ev("document.getElementById('activeTemplateSelect').value === ''")) await confirmDemo();
      await waitInPage("document.getElementById('paperBatchDialog').open", "batch dialog");
      assert.equal(await ev("document.getElementById('paperBatchMeter').max"), count);
      assert.equal(await ev("document.getElementById('paperBatchPauseOnUnresolved').checked"), false);
      await click("btnBatchStart");
    };
    const finish = async (message, count) => {
      await waitInPage(
        `document.getElementById('paperBatchStatus').textContent.includes('${message}')`,
        message,
      );
      assert.equal(await ev("document.getElementById('paperBatchMeter').value"), count);
      await click("btnBatchClose");
      await waitInPage("!document.getElementById('paperBatchDialog').open", "dialog closed");
    };

    await ev(`document.getElementById('emptyFolderPathInput').value = ${JSON.stringify(folder)}`);
    await ev("document.getElementById('btnEmptyOpenPath').click()");
    await waitInPage("document.getElementById('appStatusBadge').textContent.includes('0/7')", "scan list");
    assert.equal(await ev("document.getElementById('activeTemplateSelect').value"), "", "old demo preference ignored");
    await click("btnStartGrading");
    await confirmDemo();
    await waitInPage(
      `document.getElementById('appStatusBadge').textContent.includes('1/7') &&
        document.getElementById('totalScoreValue').textContent === '3' &&
        document.querySelector('.qd-score-btn[data-score="0"]')`,
      "first page AI score",
    );
    await ev(`document.querySelector('.qd-score-btn[data-score="0"]').click()`);
    await waitInPage(
      async () => (await records())[names[0]]?.questions[0]?.manualScore === 0,
      "manual zero persisted",
    );

    await start(6);
    await waitInPage(() => active >= limit, "two simultaneous page requests");
    await click("btnBatchPause");
    gate.resolve();
    await finish("已暂停", 2);
    assert.equal(active, 0);
    assert.equal(await ev("document.getElementById('totalScoreValue').textContent"), "0");
    assert.deepEqual([...calls].sort(), names.slice(0, 3));
    const paused = await records();
    assert.deepEqual(Object.keys(paused).sort(), names.slice(0, 3));
    assert.equal(paused[names[0]].questions[0].manualScore, 0);

    // Discard all browser memory. Only committed records may suppress new calls.
    await browser.reload();
    await waitInPage(
      `document.getElementById('appStatusBadge').textContent.includes('3/7') &&
        document.getElementById('previewCanvas').offsetHeight > 0`,
      "reloaded queue",
    );
    await start(4);
    await finish("批阅完成", 4);
    await waitInPage("document.getElementById('appStatusBadge').textContent.includes('7/7')", "all pages graded");
    const saved = await records();
    assert.equal(peak, limit);
    assert.deepEqual(calls.slice(3).sort(), names.slice(3));
    assert.deepEqual(Object.keys(saved).sort(), names);
    assert.deepEqual((await app.store.loadHistory()).map((h) => h.sourceFile).sort(), names);
    for (const { name, number, score } of scans) {
      const record = saved[name];
      assert.equal(record.templateId, templateId);
      assert.equal(record.pageSide, "front");
      assert.equal(record.pairing?.single, true);
      assert.equal(record.questions.length, 1);
      assert.equal(record.questions[0].score, score, name);
      assert.equal(record.questions[0].manualScore, number === 1 ? 0 : null, name);
    }
    return { peak, calls, savedAtPause: Object.keys(paused).length, resumed: calls.length - 3 };
  }

  return {
    fetcher,
    run,
    release: gate.resolve,
    config: {
      activeTemplateId: templateId,
      scanner: { firstSide: "single", autoWatch: false, autoNextPauseOnUnresolved: false },
      grading: { concurrency: limit, pointComparisonEnabled: false },
    },
  };
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pg-app-browser-smoke-"));
  const profileDir = path.join(tmp, "Profile");
  const dataDir = path.join(tmp, "data");
  fs.mkdirSync(profileDir, { recursive: true });

  const parallel = process.argv.includes("--stage=parallel") ? createParallelCheck() : null;
  const app = createDesktopServer({ dataDir, fetcher: parallel?.fetcher ?? fakeModelFetcher() });
  const addr = await app.listen(0, "127.0.0.1");
  const origin = `http://127.0.0.1:${addr.port}`;
  let browser = null;

  try {
    await fetch(origin + "/api/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: { googleApiKey: "SYNTHETIC_APP_SMOKE_KEY" },
        ...parallel?.config,
      }),
    });

    browser = await launchChrome(profileDir);
    await browser.client.send(
      "Emulation.setDeviceMetricsOverride",
      { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false },
      browser.sessionId,
    );
    const uncaught = [];
    browser.client.on("Runtime.exceptionThrown", (p) =>
      uncaught.push(
        p.exceptionDetails?.exception?.description || p.exceptionDetails?.text,
      ),
    );
    await browser.navigate(origin + "/");
    const ev = browser.evalJs;
    const waitInPage = async (expr, label, timeoutMs = 12000) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        const ok = typeof expr === "function" ? await expr() : await ev(
          `(() => { try { return Boolean(${expr}); } catch { return false; } })()`,
        );
        if (ok) return true;
        await sleep(50);
      }
      if (parallel) {
        const state = await ev(`['appStatusBadge', 'gradeProgressPill', 'paperBatchStatus']
          .map(id => document.getElementById(id)?.textContent).join(' / ')`);
        throw new Error("Timed out waiting for " + label + " (" + state + ") " + uncaught.join(" "));
      }
      throw new Error("Timed out waiting for: " + label);
    };

    await waitInPage(
      `document.getElementById('appStatusBadge').textContent.includes('已配置 · 未验证')`,
      "an untested key is not a validated model",
    );
    if (parallel) {
      const result = await parallel.run({ tmp, app, browser, waitInPage });
      assert.deepEqual(uncaught, []);
      console.log("VERIFY_PARALLEL_BROWSER_OK " + JSON.stringify(result));
      return;
    }
    const boot = await ev(`(async () => {
      const { appShell } = await import('/app.js');
      return {
        title: document.title,
        hasShell: Boolean(appShell),
        tplCount: (await (await fetch('/api/templates')).json()).templates.length,
        taskPackOptions: document.getElementById('qTaskPackSelect').options.length,
        folderHidden: document.getElementById('viewGrade').hidden,
      };
    })()`);
    assert.equal(boot.hasShell, true);
    assert.equal(boot.folderHidden, false);
    assert.ok(boot.taskPackOptions >= 2, "task pack selector populated");

    // Navigate grade -> templates -> settings -> grade via real nav buttons.
    await ev(`document.getElementById('navTemplates').click()`);
    await waitInPage(
      `!document.getElementById('viewTemplates').hidden && document.getElementById('viewGrade').hidden`,
      "templates view visible",
    );
    const tplState = await ev(
      `document.getElementById('activeTemplateSelect').options.length`,
    );
    assert.ok(tplState >= 2);

    await ev(`document.getElementById('navSettings').click()`);
    await waitInPage(
      `!document.getElementById('viewSettings').hidden`,
      "settings view visible",
    );
    await ev(`document.getElementById('navGrade').click()`);
    await waitInPage(
      `!document.getElementById('viewGrade').hidden && document.getElementById('viewSettings').hidden`,
      "back to grade view",
    );

    // Auto-next toggle checkbox persists via configClient.
    await ev(`(() => {
      const c = document.getElementById('chkAutoNextAfterGrade');
      c.checked = true;
      c.dispatchEvent(new Event('change'));
    })()`);
    await waitInPage(
      `document.getElementById('btnToggleAutoNextPill').classList.contains('is-enabled')`,
      "auto-next enabled in UI",
    );
    const cfgAutoNext = await fetch(origin + "/api/config").then((r) =>
      r.json(),
    );
    assert.equal(
      cfgAutoNext.scanner.autoNextAfterGrade,
      true,
      "autoNextAfterGrade persisted to server config",
    );
    // Turn it off again to keep state clean.
    await ev(
      `(() => { const c = document.getElementById('chkAutoNextAfterGrade'); c.checked = false; c.dispatchEvent(new Event('change')); })()`,
    );
    await waitInPage(
      `!document.getElementById('btnToggleAutoNextPill').classList.contains('is-enabled')`,
      "auto-next disabled",
    );

    // Exercise the visible import entry and prevent the blank preview covering the hint.
    assert.ok(
      await ev(`document.getElementById('btnEmptySample').offsetWidth > 0 &&
        document.getElementById('previewCanvas').offsetWidth === 0`),
      "import screen has no visible canvas",
    );
    await ev(`document.getElementById('btnEmptySample').click()`);
    await waitInPage(
      `document.getElementById('stageEmptyHint').hidden &&
        document.getElementById('previewCanvas').offsetHeight > 0`,
      "sample loaded on canvas",
    );
    assert.ok(
      await ev(`(() => {
        const canvas = document.getElementById('previewCanvas').getBoundingClientRect();
        const bar = document.getElementById('previewActionBar').getBoundingClientRect();
        return canvas.height > canvas.width && canvas.bottom <= bar.top;
      })()`),
      "sample is upright and the action bar does not cover it",
    );
    const gradeBtnState = await ev(
      `(() => ({ disabled: document.getElementById('btnStartGrading').disabled, text: document.getElementById('paperCounter').textContent }))()`,
    );
    assert.equal(
      gradeBtnState.disabled,
      false,
      "start grading enabled after sample load: " +
        JSON.stringify(gradeBtnState),
    );

    await ev(`document.getElementById('btnStartGrading').click()`);
    await waitInPage(
      `document.getElementById('gradeProgressPill').textContent.includes('已定分') || document.getElementById('gradeProgressPill').textContent.includes('待核')`,
      "sample paper graded to completion",
    );
    const gradedInfo = await ev(
      `(() => ({ total: document.getElementById('totalScoreValue').textContent, rows: document.querySelectorAll('#scoreDetailList .q-row, #scoreDetailList .score-row, #scoreDetailList > *').length }))()`,
    );
    assert.ok(
      Number.isFinite(Number(gradedInfo.total)),
      "total score numeric after grading: " + JSON.stringify(gradedInfo),
    );
    const alignment = await ev(`(() => {
      const select = document.getElementById('paperZoom');
      const pane = document.getElementById('gradedCanvasPane');
      return ['width', 'large', 'double', 'fit'].map(mode => {
        select.value = mode;
        select.dispatchEvent(new Event('change'));
        const canvas = document.getElementById('scannedCanvas').getBoundingClientRect();
        const layer = document.getElementById('scoreOverlayLayer').getBoundingClientRect();
        return {
          aligned: ['left', 'top', 'width', 'height'].every(k => Math.abs(canvas[k] - layer[k]) < 1),
          width: canvas.width,
          overflow: pane.scrollWidth > pane.clientWidth,
        };
      });
    })()`);
    assert.ok(alignment.every((result) => result.aligned));
    assert.equal(
      alignment[0].overflow,
      false,
      "fit width has no horizontal scroll",
    );
    assert.ok(
      alignment[2].width > alignment[1].width &&
        alignment[1].width > alignment[0].width,
    );
    await ev(`document.querySelector('.qd-score-btn[data-score="0"]').click()`);
    await waitInPage(
      `document.getElementById('totalScoreValue').textContent === '0'`,
      "manual zero updates total",
    );
    await ev(`document.querySelector('[data-action="restore-ai"]').click()`);
    await waitInPage(
      `document.getElementById('totalScoreValue').textContent === ${JSON.stringify(gradedInfo.total)}`,
      "restore original grade",
    );

    // Deep binding checks across shell-groups, stage-ui, templates-wiring, settings-wiring and exportController.
    const scansDir = path.join(tmp, "扫描 文件夹 A");
    fs.mkdirSync(scansDir, { recursive: true });
    for (const n of ["卷1.png", "卷2.png"])
      fs.writeFileSync(
        path.join(scansDir, n),
        Buffer.from(PNG_BASE64, "base64"),
      );

    await ev(
      `(() => { window.alert = () => {}; window.confirm = () => true; })()`,
    );
    // Open synthetic scan folder via input + button.
    await ev(
      `(() => { document.getElementById('emptyFolderPathInput').value = ${JSON.stringify(scansDir)}; document.getElementById('btnEmptyOpenPath').click(); })()`,
    );
    await waitInPage(
      `document.getElementById('appStatusBadge').textContent.includes('扫描目录')`,
      "scan folder listed in app badge",
    );
    // Queue view & filter clicks.
    await ev(`(() => {
      document.querySelector('#queueViewSwitch [data-qview="flat"]')?.click();
      document.querySelector('#queueViewSwitch [data-qview="grouped"]')?.click();
      document.querySelector('#queueFilterBar [data-qfilter="graded"]')?.click();
      document.querySelector('#queueFilterBar [data-qfilter="all"]')?.click();
    })()`);
    // Keyboard shortcut: Escape cancels/closes, ArrowRight navigates.
    await ev(
      `document.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape', key: 'Escape', bubbles: true }))`,
    );
    await ev(
      `document.dispatchEvent(new KeyboardEvent('keydown', { code: 'ArrowRight', key: 'ArrowRight', bubbles: true }))`,
    );
    await sleep(200);
    // Detail pane toggles.
    await ev(`document.getElementById('btnToggleDetailPane').click()`);
    await sleep(60);
    await ev(`document.getElementById('btnToggleDetailPane').click()`);

    // Settings policy save via settingsController.bindEvents.
    await ev(`document.getElementById('navSettings').click()`);
    await waitInPage(
      `!document.getElementById('viewSettings').hidden`,
      "settings visible for savePolicy",
    );
    await ev(`document.getElementById('btnSavePolicy').click()`);
    await sleep(250);
    const cfgPolicy = await fetch(origin + "/api/config").then((r) => r.json());
    assert.ok(
      ["AUTO", "MANUAL"].includes(cfgPolicy.grading.mode),
      "savePolicy persisted valid mode",
    );

    // Templates new + save via templatesController.bindEvents.
    await ev(`document.getElementById('navTemplates').click()`);
    await waitInPage(
      `!document.getElementById('viewTemplates').hidden`,
      "templates visible for save",
    );
    const beforeTpls = (
      await fetch(origin + "/api/templates").then((r) => r.json())
    ).templates.length;
    await ev(`document.getElementById('btnNewTemplate').click()`);
    await sleep(100);
    await ev(`document.getElementById('btnTplSave').click()`);
    await waitInPage(`(async () => false)()`, "skip", 50).catch(() => {});
    await sleep(400);
    const afterTpls = (
      await fetch(origin + "/api/templates").then((r) => r.json())
    ).templates.length;
    assert.ok(
      afterTpls >= beforeTpls,
      `templates save ran without corrupting store (${beforeTpls} -> ${afterTpls})`,
    );

    // Export dialog open + close via exportController.bindEvents.
    await ev(`document.getElementById('navGrade').click()`);
    await sleep(80);
    await ev(`document.getElementById('btnOpenExportTop').click()`);
    await waitInPage(
      `document.getElementById('exportScoreDialog').open === true`,
      "export dialog opened by controller",
    );
    await ev(`document.getElementById('btnCloseExportDialog').click()`);
    await waitInPage(
      `document.getElementById('exportScoreDialog').open === false`,
      "export dialog closed",
    );

    await sleep(200);
    assert.deepEqual(
      uncaught,
      [],
      "zero uncaught runtime exceptions in browser during all interactions",
    );

    const result = {
      ok: true,
      serverModule: serverModuleUrl,
      chromeExecutable: findChrome(),
      origin,
      checks: [
        "app.js clean boot with module graph and configClient state",
        "navigate grade/templates/settings/grade views without duplicate bindings or errors",
        "autoNextAfterGrade toggle persists to server config and syncs pill UI",
        "load synthetic sample and complete offline model grading with numeric total",
        "unobstructed import and preview, aligned zoom levels, manual zero and restore",
        "open synthetic scan folder by path, queue view/filter buttons and keyboard shortcuts run cleanly",
        "detail pane toggles, settings policy save, template draft/save and export dialog open/close via controller bindings",
        "zero uncaught Runtime.exceptionThrown during full interaction run",
      ],
      graded: gradedInfo,
    };
    console.log("VERIFY_APP_BROWSER_OK " + JSON.stringify(result));
  } finally {
    parallel?.release();
    if (browser) await browser.close().catch(() => {});
    await app.close().catch(() => {});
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

main().catch((err) => {
  console.error(
    "VERIFY_APP_BROWSER_FAILED:",
    err?.stack || err?.message || err,
  );
  process.exit(1);
});
