import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDesktopServer } from '../server.mjs';
import { gradePaper } from '../lib/grade-paper.mjs';
import { buildQueueFiles, sequenceMeta } from '../public/queue/selectors.js';
import { apiJson, apiBlob } from '../public/shared/http.js';
import { createExportController } from '../public/export/controller.js';
import { createExportView } from '../public/export/view.js';
import { createRecordWriter } from '../public/grading/record-writer.js';
import { createDeferred as deferred } from './helpers/deferred.mjs';

function makeEl(tag = 'div') {
  const listeners = {};
  return {
    tagName: tag.toUpperCase(),
    id: '',
    innerHTML: '',
    textContent: '',
    open: false,
    dataset: {},
    children: [],
    listeners,
    addEventListener(type, fn) {
      (listeners[type] ||= []).push(fn);
    },
    removeEventListener(type, fn) {
      listeners[type] = (listeners[type] || []).filter((f) => f !== fn);
    },
    dispatch(type, extra = {}) {
      return Promise.all([...(listeners[type] || [])].map((fn) => fn({ target: this, ...extra })));
    },
    replaceChildren(...cs) {
      this.children = cs;
    },
    querySelectorAll() {
      return [];
    },
    showModal() {
      this.open = true;
    },
    close() {
      this.open = false;
      this.dispatch('close');
    },
  };
}

function makeDom() {
  const ids = [
    'exportDialogSub', 'exportStatsRow', 'exportTableWrap', 'exportScoreDialog',
    'btnOpenExportTop', 'btnOpenExportGraded', 'btnOpenExportQueue',
    'btnRefreshExportSummary', 'btnDownloadCsv', 'btnDownloadXlsx', 'btnCloseExportDialog',
  ];
  const els = Object.fromEntries(ids.map((id) => [id, makeEl(id === 'exportScoreDialog' ? 'dialog' : 'div')]));
  return { els, getElement: (id) => els[id] || null };
}

function makeWriter(pass = true) {
  return {
    flush: async () => pass,
    hasPending: () => !pass,
  };
}

async function startServer(t) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pg-b05-export-'));
  const app = createDesktopServer({
    dataDir,
    fetcher: async () => {
      throw new Error('no model calls');
    },
  });
  await app.listen(0, '127.0.0.1');
  t.after(async () => {
    await app.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  return { app, base: `http://127.0.0.1:${app.server.address().port}` };
}

test('B05 real server report: manual 0 shown as 0, stale mtime excluded (blank score), three entries and jump callback', async (t) => {
  const { app, base } = await startServer(t);
  await app.store.upsertGradeRecord('__local__', {
    fileName: '卷1.jpg',
    mtimeMs: 100,
    templateId: 't1',
    templateName: '模板',
    questions: [{ id: 'q1', question: '1', maxScore: 2, score: 2, manualScore: 0, scoreStep: 1 }],
  });

  const { els, getElement } = makeDom();
  const view = createExportView({ getElement, doc: { createElement: (tag) => makeEl(tag) } });
  let summaryRequests = 0;
  let downloadRequests = 0;
  const anchorCalls = [];
  const timers = [];
  const revoked = [];
  const fakeUrl = {
    createObjectURL: () => 'blob:mock-123',
    revokeObjectURL: (u) => revoked.push(u),
  };

  const controller = createExportController({
    writer: makeWriter(true),
    getContext: () => ({ folderKey: '__local__', queueSignature: 's', activeFileKey: 'k', view: 'grade', stageMode: 'graded' }),
    hasUnfinishedRun: () => false,
    getFolderKey: () => '__local__',
    getLocalFiles: () => [{ name: '卷1.jpg', mtimeMs: 100 }],
    getFolderName: () => '本地卷',
    getQueueFiles: () => [{ name: '卷1.jpg', key: 'local:1', sourceKind: 'local' }],
    openQueueItem: () => {},
    apiJsonImpl: async (url, opts) => {
      if (url.includes('/api/export/summary')) summaryRequests++;
      return apiJson(base + url, opts);
    },
    apiBlobImpl: async (url, opts) => {
      if (url.includes('/api/export/scores')) downloadRequests++;
      return apiBlob(base + url, opts);
    },
    urlApi: fakeUrl,
    setTimer: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
    anchorDownload: (href, filename) => anchorCalls.push({ href, filename }),
    cancelAutoNext: () => {},
    setStatus: (m, k) => {
      controller._lastStatus = { m, k };
    },
    view,
  });
  controller._opened = [];

  // Each of the three entry buttons opens dialog and triggers summary.
  const disposers = controller.bindEvents({ getElement });
  for (const btnId of ['btnOpenExportTop', 'btnOpenExportGraded', 'btnOpenExportQueue']) {
    await els[btnId].dispatch('click');
  }
  assert.equal(els.exportScoreDialog.open, true);
  assert.equal(summaryRequests, 3, 'all three open entries work');
  assert.equal(els.exportTableWrap.innerHTML.includes('<strong>0*</strong>') || els.exportTableWrap.innerHTML.includes('>0*<') || els.exportTableWrap.innerHTML.includes('0*'), true, 'manual 0 rendered with manual marker');
  assert.ok(els.exportTableWrap.innerHTML.includes('0/2'), 'paper total 0/max 2 displayed, manual 0 not treated as blank');

  // CSV download uses real server bytes and revokes Blob URL only after original 60s delay.
  const ok = await controller.download('csv');
  assert.equal(ok, true);
  assert.equal(downloadRequests, 1);
  assert.equal(anchorCalls.length, 1);
  assert.equal(anchorCalls[0].href, 'blob:mock-123');
  assert.equal(anchorCalls[0].filename, '本地卷-成绩单.csv');
  assert.equal(revoked.length, 0, 'object URL not revoked immediately');
  assert.equal(timers.at(-1).ms, 60000, 'revoke delay stays 60000ms');
  timers.at(-1).fn();
  assert.deepEqual(revoked, ['blob:mock-123']);

  // Close dialog via native close -> jump after stale request does not reopen; dispose removes entry listeners.
  els.exportScoreDialog.close();
  assert.equal(controller.isDialogOpen(), false);
  disposers.dispose();
  await els.btnOpenExportTop.dispatch('click');
  assert.equal(summaryRequests, 3, 'after dispose click no longer requests summary');

  // Stale mtime on server (file mtime 999 vs record mtime 100) yields null score rendered as blank dash.
  controller._setLocalFilesForTest?.();
  controller2Stale: {
    const res = await apiJson(`${base}/api/export/summary?folderKey=${encodeURIComponent('__local__')}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ files: [{ name: '卷1.jpg', mtimeMs: 999 }] }),
    });
    assert.equal(res.report.papers[0].totalScore, null, 'stale mtime excluded by server report');
    view.renderReport({ report: res.report, folderName: '当前目录', onJumpFile: () => {} });
    assert.ok(els.exportTableWrap.innerHTML.includes('>—<'), 'UI renders blank dash for non-finite stale score');
  }
});

test('已评双面卷删页后阻止错误合并，确认仅在当前队列有效，改分不改配对', async (t) => {
  const { app, base } = await startServer(t);
  const folderKey = '__local__';
  const files = [1, 2, 3, 4].map(i => ({ name: i + '.jpg', mtimeMs: i }));
  const queue = buildQueueFiles({ localQueue: files });
  for (const page of queue) {
    const meta = sequenceMeta(page);
    const result = await gradePaper({
      items: [{ questionDef: { id: 'a' } }],
      meta: {
        folderKey, sourceFile: page.name, sourceMtimeMs: page.mtimeMs,
        pageSide: meta.matchedSide, pairing: meta.pairing,
      },
      store: app.store,
      runQuestions: async () => [{ id: 'a', question: '1', maxScore: 4, score: page.mtimeMs }],
    });
    assert.equal(result.persisted, true);
  }
  const old = (await app.store.loadGradeRecords(folderKey))['1.jpg'];
  assert.equal(old.pairing.partner, '2.jpg');
  const { pairing, ...edited } = old;
  edited.questions[0].manualScore = 0;
  await app.store.upsertGradeRecordsBatch(folderKey, [edited]);
  assert.deepEqual((await app.store.loadGradeRecords(folderKey))['1.jpg'].pairing, pairing);
  const summary = base + '/api/export/summary?folderKey=__local__';
  const post = files => ({ method: 'POST', body: { files } });
  const initial = await apiJson(summary, post(files));
  assert.deepEqual(initial.report.papers.map(p => p.totalScore), [2, 7]);
  // Removing the two middle pages leaves both sides unchanged but mixes students.
  await assert.rejects(apiJson(summary, post([files[0], files[3]])), { status: 409 });
  let visible = files.slice(1);
  for (const format of ['csv', 'xlsx']) {
    await assert.rejects(apiBlob(base + '/api/export/scores?folderKey=__local__&format=' + format, post(visible)),
      err => err.status === 409 && err.data.code === 'PAIRING_CHANGED');
  }
  const { els, getElement } = makeDom();
  const prompts = [];
  let allow = false;
  let downloads = 0;
  const controller = createExportController({
    writer: makeWriter(), baseUrl: base, getContext: () => ({ folderKey }),
    getFolderKey: () => folderKey, getLocalFiles: () => visible,
    view: createExportView({ getElement, doc: { createElement: makeEl } }),
    confirmPairing: message => { prompts.push(message); return allow; },
    anchorDownload: () => downloads++,
    urlApi: { createObjectURL: () => 'blob:test', revokeObjectURL() {} },
    setTimer: fn => fn(),
  });
  assert.equal(await controller.open(), false);
  assert.match(prompts[0], /2\.jpg.*背面变为正面/);
  assert.match(els.exportTableWrap.innerHTML, /配对已变化/);
  allow = true;
  assert.equal(await controller.refreshSummary(), true);
  assert.equal(await controller.download('xlsx'), true);
  assert.equal(prompts.length, 2);
  visible = visible.concat({ name: '5.jpg', mtimeMs: 5 });
  allow = false;
  assert.equal(await controller.download('csv'), false);
  assert.equal(prompts.length, 3);
  assert.equal(downloads, 1);
  visible = files;
  assert.equal(await controller.refreshSummary(), true);
  assert.equal(prompts.length, 3);
});

test('旧记录与首面设置冲突时需要确认，确认后仍保留人工零分', async (t) => {
  const { app, base } = await startServer(t);
  await app.store.saveConfig({ scanner: { firstSide: 'back' } });
  const original = await app.store.upsertGradeRecord('__local__', {
    fileName: '1.png', pageSide: 'front', mtimeMs: 1,
    questions: [{ id: 'a', question: '1', maxScore: 3, score: 3, manualScore: 0 }],
  });
  const url = base + '/api/export/summary?folderKey=__local__';
  const request = { method: 'POST', body: { files: [{ name: '1.png', mtimeMs: 1 }, { name: '2.png', mtimeMs: 2 }] } };
  const conflict = await apiJson(url, request).catch(err => err);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.data.code, 'PAIRING_CHANGED');
  assert.match(conflict.data.changes[0].reason, /正面变为背面/);
  const confirmed = await apiJson(url, {
    ...request, headers: { 'X-Confirm-Pairing': conflict.data.signature },
  });
  assert.equal(confirmed.report.papers[0].backScore, 0);
  assert.equal(confirmed.report.papers[0].questionScores['back:1'].manual, true);
  assert.deepEqual((await app.store.loadGradeRecords('__local__'))['1.png'], original);
});

test('B05 view displays server report pairing and class average verbatim without deriving its own', () => {
  const { getElement, els } = makeDom();
  const view = createExportView({ getElement, doc: { createElement: (tag) => makeEl(tag) } });
  view.renderReport({
    folderName: '服务端目录',
    onJumpFile: () => {},
    report: {
      hasFrontBackSplit: true,
      columns: [{ key: 'front:1', header: '正-1 (2分)' }, { key: 'back:1', header: '背-1 (3分)' }],
      stats: {
        totalFiles: 4, totalPapers: 2, completePapers: 1, gradedPapers: 1,
        avgTotal: 42.5, maxEarned: 42.5, minEarned: 42.5, avgRate: 85,
        questionAverages: { 'front:1': { avg: 1.5 }, 'back:1': { avg: 2 } },
      },
      papers: [{
        paperCode: '001', displayCode: '1', completeness: '正反齐全', gradingStatus: '已完成',
        totalScore: 3.5, maxTotal: 5, scoreRate: 70, frontScore: 1.5, backScore: 2,
        questionScores: { 'front:1': { score: 1.5, manual: false }, 'back:1': { score: 2, manual: false } },
        frontFile: 'a.jpg', backFile: 'b.jpg', otherFiles: [],
      }],
    },
  });
  assert.ok(els.exportTableWrap.innerHTML.includes('<td>42.5</td>'), 'uses server avgTotal 42.5 verbatim even though paper total is 3.5');
  assert.ok(els.exportTableWrap.innerHTML.includes('<td>1.5</td><td>2</td>'), 'uses server front/back columns verbatim');
});

test('B05 A02 save failure blocks summary and downloads with 0 export requests; close during in-flight discards response', async (t) => {
  const { base } = await startServer(t);
  const { getElement, els } = makeDom();
  const view = createExportView({ getElement, doc: { createElement: (tag) => makeEl(tag) } });
  let summaryCalls = 0;
  let downloadCalls = 0;
  let failFlush = true;

  const controller = createExportController({
    writer: makeWriter(true),
    getContext: () => ({ folderKey: '__local__', queueSignature: 's', activeFileKey: 'k', view: 'grade', stageMode: 'graded' }),
    hasUnfinishedRun: () => false,
    getFolderKey: () => '__local__',
    getLocalFiles: () => [{ name: 'a.jpg', mtimeMs: 1 }],
    getFolderName: () => '试卷',
    getQueueFiles: () => [],
    openQueueItem: () => {},
    apiJsonImpl: async (url, opts) => {
      if (url.includes('/api/export/summary')) summaryCalls++;
      return apiJson(base + url, opts);
    },
    apiBlobImpl: async (url, opts) => {
      if (url.includes('/api/export/scores')) downloadCalls++;
      return apiBlob(base + url, opts);
    },
    view,
    setStatus: () => {},
    cancelAutoNext: () => {},
  });

  // Replace controller writer's flush behavior via custom controller instance with failing writer:
  const badWriter = { flush: async () => (failFlush ? false : true), hasPending: () => failFlush };
  const controllerFail = createExportController({
    writer: badWriter,
    getContext: () => ({ folderKey: '__local__', queueSignature: 's', activeFileKey: 'k', view: 'grade', stageMode: 'graded' }),
    hasUnfinishedRun: () => false,
    getFolderKey: () => '__local__',
    getLocalFiles: () => [{ name: 'a.jpg', mtimeMs: 1 }],
    view,
    apiJsonImpl: async (url, opts) => {
      if (url.includes('/api/export/summary')) summaryCalls++;
      return apiJson(base + url, opts);
    },
    apiBlobImpl: async (url, opts) => {
      if (url.includes('/api/export/scores')) downloadCalls++;
      return apiBlob(base + url, opts);
    },
    setStatus: () => {},
    cancelAutoNext: () => {},
    urlApi: { createObjectURL: () => 'blob:ok-xlsx', revokeObjectURL: () => {} },
    anchorDownload: () => {},
    setTimer: () => 1,
  });
  await controllerFail.open();
  assert.equal(summaryCalls, 0, 'save failure -> no summary HTTP request');
  assert.equal(await controllerFail.download('csv'), false);
  assert.equal(await controllerFail.download('xlsx'), false);
  assert.equal(downloadCalls, 0, 'save failure -> 0 CSV/XLSX requests');
  assert.ok(els.exportTableWrap.innerHTML.includes('成绩尚未保存'));

  failFlush = false;
  assert.equal(await controllerFail.download('xlsx'), true);
  assert.equal(downloadCalls, 1, 'recovery after flush success issues exactly 1 download');

  // Slow summary in-flight then close dialog -> late result must not update view.
  const slowGate = deferred();
  let reportRendersAfterClose = 0;
  const viewSpy = {
    ...view,
    open: (dlg) => view.open(dlg),
    close: (dlg) => view.close(dlg),
    setLoading: (m) => view.setLoading(m),
    renderReport: (args) => {
      reportRendersAfterClose++;
      view.renderReport(args);
    },
    renderError: (m) => view.renderError(m),
    showSaveFailed: (m) => view.showSaveFailed(m),
  };
  const controllerSlow = createExportController({
    writer: makeWriter(true),
    getContext: () => ({ folderKey: '__local__', queueSignature: 's', activeFileKey: 'k', view: 'grade', stageMode: 'graded' }),
    hasUnfinishedRun: () => false,
    getFolderKey: () => '__local__',
    getLocalFiles: () => [],
    view: viewSpy,
    apiJsonImpl: async () => {
      await slowGate.promise;
      return { folderName: '迟到的目录', report: { stats: {}, papers: [], columns: [] } };
    },
    setStatus: () => {},
    cancelAutoNext: () => {},
  });
  const openP = controllerSlow.open();
  await new Promise((r) => setTimeout(r, 5));
  controllerSlow.close();
  slowGate.resolve();
  await openP;
  assert.equal(reportRendersAfterClose, 0, 'no report rendered after dialog closed');
});

test('B05 HTTP 409 from server prompts re-reading directory for summary and download', async (t) => {
  const { base } = await startServer(t);
  const { getElement, els } = makeDom();
  const view = createExportView({ getElement, doc: { createElement: (tag) => makeEl(tag) } });
  const statuses = [];
  const controller = createExportController({
    writer: makeWriter(true),
    getContext: () => ({ folderKey: 'C:\\OldFolder', queueSignature: 's', activeFileKey: 'k', view: 'grade', stageMode: 'graded' }),
    hasUnfinishedRun: () => false,
    getFolderKey: () => 'C:\\OldFolder', // server has no such folder selected -> 409
    getLocalFiles: () => [],
    getFolderName: () => '旧目录',
    baseUrl: base,
    view,
    setStatus: (m, k) => statuses.push([m, k]),
    cancelAutoNext: () => {},
  });
  await controller.open();
  assert.ok(/目录|刷新|重新/.test(els.exportDialogSub.textContent), `409 summary message prompts refresh, got: ${els.exportDialogSub.textContent}`);

  const dlOk = await controller.download('csv');
  assert.equal(dlOk, false);
  assert.ok(statuses.some(([m]) => /目录/.test(m) && /(重新|刷新|重读)/.test(m)), `409 download status prompts re-read: ${JSON.stringify(statuses)}`);
});
