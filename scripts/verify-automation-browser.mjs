// Offline Windows Chrome acceptance for a live queue. Only synthetic pages
// and an injected model stub are used. No real keys or user settings needed.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { launchChrome, sleep } from './lib/cdp-browser.mjs';

const server = path.resolve(process.env.PG_VERIFY_SERVER_MODULE || 'desktop/server.mjs');
const { createDesktopServer } = await import(pathToFileURL(server));
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pg-auto-check-'));
const folder = path.join(dir, '扫描目录');
const profile = path.join(dir, 'profile');
const output = process.env.PG_VERIFY_CAPTURE_DIR;
const base = 'https://synthetic.invalid/v1';
const demo = 'tpl-chemistry-18-4-single';
const synthetic = path.join(path.dirname(server), 'samples', 'chemistry-page.png');
const append = n => fs.copyFile(synthetic, path.join(folder, n + '.png'));
let browser;
let failNext = false;
let calls = 0;
const errors = [];
const app = createDesktopServer({
  dataDir: path.join(dir, 'data'),
  folderPicker: async () => ({ path: folder }),
  fetcher: async url => {
    assert.ok(String(url).startsWith(base + '/chat/completions'));
    calls++;
    if (failNext) {
      failNext = false;
      return Response.json({ error: { message: 'HTTP 429 rate limit' } }, { status: 429 });
    }
    const result = { grade: 'score_2', legible: true, answerAreaComplete: true,
      cropAffectsScore: false, cropReason: '', zeroBasis: 'none', confidence: 0.99,
      transcription: 'x = 2', reason: '模拟评分' };
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(result) } }] });
  },
});

try {
  await fs.mkdir(folder);
  await fs.mkdir(profile);
  await append(1);
  const { port } = await app.listen(0, '127.0.0.1');
  const models = { decision: 'vision-a', review: 'vision-a', carbon: 'vision-a' };
  await app.store.saveConfig({
    provider: { active: base, customProfiles: [{ name: 'Mock', base, models, singleModel: true,
      settingsMode: 'simple' }], customKeys: { [base]: 'MOCK_KEY' } },
    scanner: { autoWatch: true, firstSide: 'single' },
  });
  browser = await launchChrome(profile);
  const { client, sessionId, evalJs: ev } = browser;
  const records = () => app.store.loadGradeRecords(folder);
  const click = id => ev('document.getElementById(' + JSON.stringify(id) + ').click()');
  const input = async (id, value, type = 'input') => ev(`(() => {
    const field = document.getElementById(${JSON.stringify(id)});
    field.value = ${JSON.stringify(value)};
    field.dispatchEvent(new Event(${JSON.stringify(type)}, {bubbles: true}));
  })()`);
  async function shot(name) {
    if (!output) return;
    const image = await client.send('Page.captureScreenshot', { format: 'png' }, sessionId);
    await fs.writeFile(path.join(output, name + '.png'), Buffer.from(image.data, 'base64'));
  }
  async function wait(expr) {
    for (let i = 0; i < 140; i++) {
      if (await (typeof expr === 'string' ? ev(expr) : expr())) return;
      await sleep(100);
    }
    await shot('automation-error');
    const detail = await ev(`['paperBatchStatus', 'firstPaperStatus', 'statusMessage', 'reviewDeskStatus', 'paperBudgetRemaining']
      .map(id => document.getElementById(id)?.textContent)`);
    throw new Error('Timeout ' + expr + ' ' + JSON.stringify({ detail, calls, errors }));
  }
  client.on('Runtime.exceptionThrown', p => errors.push(p.exceptionDetails?.exception?.description || p.exceptionDetails.text));
  client.on('Page.javascriptDialogOpening', () =>
    client.send('Page.handleJavaScriptDialog', { accept: false }, sessionId).catch(() => {}));
  await client.send('Emulation.setDeviceMetricsOverride', { width: 1093, height: 614, deviceScaleFactor: 1, mobile: false }, sessionId);
  await browser.navigate('http://127.0.0.1:' + port + '/');
  await wait("appStatusBadge.textContent.includes('未验证')");
  await ev("location.hash = '#settings/policy'");
  await wait("!viewSettings.hidden");
  await ev("document.querySelector('[data-settings=policy]').click()");
  await wait('cfgPolicyPreset.offsetWidth > 0');
  assert.equal(await ev('cfgPolicyPreset.value'), 'balanced');
  await input('cfgPolicyPreset', 'strict', 'change');
  assert.equal(await ev('cfgCompareAll.disabled && +cfgReviewThreshold.value === 0.9'), true);
  await shot('12-strategy');
  await input('cfgPolicyPreset', 'quick', 'change');
  await click('btnSavePolicy');
  await wait(async () => (await app.store.loadConfig()).scanner.autoNextPauseOnUnresolved === false);
  await input('cfgPolicyPreset', 'balanced', 'change');
  await click('btnSavePolicy');
  await wait(async () => (await app.store.loadConfig()).scanner.autoNextPauseOnUnresolved === true);
  await click('navGrade');
  await wait("!viewGrade.hidden");
  await click('btnEmptyPickFolder');
  await wait("appStatusBadge.textContent.includes('0/1') && !previewActionBar.hidden");
  await click('btnToggleQueuePane');
  await click('btnBatchGrade');
  await wait('firstPaperDialog.open');
  await input('firstPaperTemplate', demo, 'change');
  await wait("!!document.querySelector('#firstPaperPreview .edit-box')");
  await click('firstPaperDemoAck');
  await click('btnFirstPaperConfirm');
  await wait('paperBatchDialog.open');
  assert.equal(calls, 0);
  assert.equal(await ev('paperBatchContinuous.checked'), false);
  await click('paperBatchContinuous');
  await ev('paperBudgetFields.open=true');
  await input('paperBudgetRate', '0.08');
  await input('paperBudgetAmount', '0.08');
  await shot('13-budget');
  await ev('paperBudgetFields.open=false');
  await click('btnBatchStart');
  await wait("paperBatchStatus.textContent.includes('等待新扫描件')");
  assert.equal(calls, 1);
  await append(2);
  await wait("paperBatchStatus.textContent.includes('预算不足') && !btnBatchResume.hidden");
  assert.equal(calls, 1);
  assert.equal(Object.keys(await records()).length, 1);
  await shot('14-limit');
  await input('paperBudgetAmount', '0.40');
  await click('btnBatchResume');
  await wait(async () => Boolean((await records())['2.png']));
  await wait("paperBatchStatus.textContent.includes('等待新扫描件')");
  await click('btnBatchPause');
  await wait("paperBatchStatus.textContent.includes('已暂停') && !btnBatchResume.hidden");
  await append(3);
  await sleep(4500);
  assert.equal(calls, 2, 'manually paused queue may not send new scans');
  failNext = true;
  await click('btnBatchResume');
  await wait("!btnBatchRetry.hidden && paperBatchFailures.textContent.includes('3.png')");
  await shot('15-retry');
  assert.equal(calls, 3);
  assert.equal(Object.keys(await records()).length, 2, '429 did not overwrite a grade');
  assert.equal(await ev('btnBatchRetrySlow.hidden'), false);
  await click('btnBatchRetrySlow');
  await wait(async () => Boolean((await records())['3.png']));
  await wait('!btnBatchResume.hidden && btnBatchRetry.hidden');
  assert.equal(await ev('paperBatchConcurrency.value'), '1');
  await click('btnBatchResume');
  await wait("paperBatchStatus.textContent.includes('等待新扫描件')");
  await shot('16-wait');
  await click('btnBatchStop');
  await wait("paperBatchStatus.textContent.includes('已停止') && !paperBatchContinuous.checked");
  await click('btnBatchClose');
  await append(4);
  await sleep(5500);
  assert.equal(calls, 4);
  const saved = await records();
  assert.deepEqual(Object.keys(saved).sort(), ['1.png','2.png','3.png']);
  for (const n of [1,3]) {
    const rec = saved[n + '.png'];
    const question = { ...rec.questions[0], score: null, manualScore: null,
      status: 'needs_review', fullReason: '需要教师核对' };
    await app.store.upsertGradeRecord(folder, { ...rec, questions: [question] });
  }
  await browser.reload();
  await wait("appStatusBadge.textContent.includes('3/4') && !btnReviewDesk.disabled");
  await click('btnReviewDesk');
  await wait('reviewDeskDialog.open && reviewDeskList.children.length===2');
  await shot('17-review');
  await input('reviewDeskSearch', '3.png');
  await wait("reviewDeskList.querySelectorAll('[data-review-index]').length===1");
  await click('reviewDeskContinue');
  await wait("!reviewDeskDialog.open && gradeProgressPill.textContent.includes('待核') && paperCounter.textContent.includes('3 / 4')");
  await ev("document.querySelector('.qd-score-btn[data-score=\"0\"]').click()");
  await wait(async () => (await records())['3.png'].questions[0].manualScore === 0);
  assert.equal(calls, 4);
  assert.deepEqual(errors, []);
  console.log('VERIFY_AUTOMATION_OK', JSON.stringify({ calls, saved: Object.keys(saved).length, budgetStops: 1,
    explicitRetries: 1, manual: 0, errors }));
} finally {
  if (browser) await browser.close();
  await app.close();
  await fs.rm(dir, { recursive: true, force: true });
}
