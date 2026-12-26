// Export controller: coordinates A02 save-check, server summary report, CSV/XLSX downloads,
// dialog open/close generation and Blob URL lifetime. Never derives pairing/averages.

import { checkSavesBeforeAction } from '../grading/save-check.js';
import { apiJson as defaultApiJson, apiBlob as defaultApiBlob } from '../shared/http.js';

export function createExportController({
  writer,
  getContext,
  hasUnfinishedRun = () => false,
  getFolderKey,
  getLocalFiles = () => [],
  getFolderName = () => '试卷',
  getQueueFiles = () => [],
  openQueueItem = () => {},
  baseUrl = '',
  apiJsonImpl = (url, opts) => defaultApiJson(baseUrl + url, opts),
  apiBlobImpl = (url, opts) => defaultApiBlob(baseUrl + url, opts),
  urlApi = globalThis.URL,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  anchorDownload = (href, filename) => {
    const a = document.createElement('a');
    a.href = href;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  },
  cancelAutoNext = () => {},
  confirmPairing = (message) => globalThis.confirm?.(message) === true,
  setStatus = () => {},
  view,
} = {}) {
  if (!writer || !view) throw new Error('createExportController requires writer and view');

  let dialogOpen = false;
  let reqSeq = 0;
  let confirmedPairing = '';

  function isCurrent(seq) {
    return dialogOpen && reqSeq === seq;
  }

  function exportOptions() {
    return getFolderKey() === '__local__'
      ? {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            files: getLocalFiles().map(({ name, mtimeMs }) => ({ name, mtimeMs })),
          }),
        }
      : {};
  }

  function checkSaves() {
    return checkSavesBeforeAction({
      writer,
      getContext,
      hasUnfinishedRun,
    });
  }

  async function requestExport(request, url, isValid) {
    const opts = exportOptions();
    const send = () => request(url, confirmedPairing
      ? { ...opts, headers: { ...opts.headers, 'X-Confirm-Pairing': confirmedPairing } }
      : opts);
    try {
      return await send();
    } catch (err) {
      const data = err.data;
      if (data?.code !== 'PAIRING_CHANGED' || !isValid()) throw err;
      const lines = data.changes.map(({ fileName, reason, current }) =>
        `${fileName}：${reason}（当前配对：${current.partner || '无'}）`);
      const message = `有 ${lines.length} 页的扫描配对发生变化，可能合并不同学生的成绩。\n${lines.join('\n')}\n\n请核对原卷。确认本次按当前顺序汇总和导出？取消后可恢复扫描文件或调整首面设置。`;
      if (!confirmPairing(message) || !isValid()) throw err;
      confirmedPairing = data.signature;
      return send();
    }
  }

  function jumpToFile(fileName) {
    if (!dialogOpen) return;
    const target = getQueueFiles().find((f) => f.name === fileName);
    if (target) {
      close();
      openQueueItem(target);
    }
  }

  async function refreshSummary() {
    const mySeq = ++reqSeq;
    view.setLoading('正在保存评分记录并按扫描序号汇总成绩…');
    try {
      const check = await checkSaves();
      if (!isCurrent(mySeq)) return false;
      if (!check.ok) {
        view.setMessage(check.message);
        if (check.reason === 'save_failed') view.showSaveFailed();
        setStatus(check.message, check.reason === 'context_changed' ? 'info' : 'error');
        return false;
      }
      const folderKey = check.context.folderKey;
      const res = await requestExport(
        apiJsonImpl,
        `/api/export/summary?folderKey=${encodeURIComponent(folderKey)}`,
        () => isCurrent(mySeq) && check.isStillCurrent(),
      );
      if (!isCurrent(mySeq) || !check.isStillCurrent()) return false;
      view.renderReport({
        report: res.report,
        folderName: res.folderName || '当前目录',
        onJumpFile: (fn) => jumpToFile(fn),
      });
      return true;
    } catch (err) {
      if (!isCurrent(mySeq)) return false;
      if (err?.data?.code === 'PAIRING_CHANGED') {
        view.renderError(err.message);
        setStatus(err.message, 'error');
      } else if (err?.status === 409) {
        view.renderError('扫描目录已变化（HTTP 409），请重新读取/刷新目录后再汇总');
        setStatus('目录已变化（409），请刷新列表或重新读取目录', 'error');
      } else {
        view.renderError(err.message);
      }
      return false;
    }
  }

  function open() {
    confirmedPairing = '';
    cancelAutoNext({ reason: '正在查看成绩汇总，已取消本张自动切换。' });
    const dlg = view.getDialog();
    if (!dlg) return Promise.resolve(false);
    dialogOpen = true;
    view.open(dlg);
    return refreshSummary();
  }

  function close() {
    confirmedPairing = '';
    dialogOpen = false;
    reqSeq += 1;
    view.close(view.getDialog());
  }

  async function download(format = 'xlsx') {
    const check = await checkSaves();
    if (!check.ok) {
      setStatus(check.message, check.reason === 'context_changed' ? 'info' : 'error');
      return false;
    }
    const folderKey = check.context.folderKey;
    const url = `/api/export/scores?format=${encodeURIComponent(format)}&folderKey=${encodeURIComponent(folderKey)}`;
    try {
      const seq = reqSeq;
      const valid = () => seq === reqSeq && check.isStillCurrent();
      const blob = await requestExport(apiBlobImpl, url, valid);
      if (!valid()) return false;
      const objectUrl = urlApi.createObjectURL(blob);
      anchorDownload(objectUrl, `${getFolderName() || '试卷'}-成绩单.${format}`);
      setTimer(() => {
        try {
          urlApi.revokeObjectURL(objectUrl);
        } catch {}
      }, 60000);
      setStatus(`正在导出${format === 'csv' ? ' CSV ' : ' Excel (.xlsx) '}成绩单…`, 'ok');
      return true;
    } catch (err) {
      if (err?.data?.code === 'PAIRING_CHANGED') {
        view.renderError(err.message);
        setStatus(err.message, 'error');
      } else if (err?.status === 409) {
        setStatus('目录已变化（HTTP 409），请重新读取扫描目录后再导出', 'error');
      } else {
        setStatus('成绩导出失败，请重试', 'error');
      }
      return false;
    }
  }

  function bindEvents({ getElement }) {
    const removers = [];
    const on = (el, ev, fn) => {
      if (!el) return;
      el.addEventListener(ev, fn);
      removers.push(() => el.removeEventListener?.(ev, fn));
    };
    for (const id of ['btnOpenExportTop', 'btnOpenExportGraded', 'btnOpenExportQueue']) {
      on(getElement(id), 'click', () => open().catch(() => false));
    }
    on(getElement('btnRefreshExportSummary'), 'click', () => refreshSummary().catch(() => false));
    on(getElement('btnDownloadCsv'), 'click', () => download('csv').catch(() => false));
    on(getElement('btnDownloadXlsx'), 'click', () => download('xlsx').catch(() => false));
    on(getElement('btnCloseExportDialog'), 'click', () => close());
    const dlg = getElement('exportScoreDialog');
    on(dlg, 'click', (e) => {
      if (e.target === dlg) close();
    });
    on(dlg, 'close', () => {
      confirmedPairing = '';
      dialogOpen = false;
      reqSeq += 1;
    });

    return {
      dispose() {
        for (const remove of removers.splice(0)) remove();
      },
    };
  }

  return {
    open,
    close,
    refreshSummary,
    download,
    triggerScoreExportDownload: download,
    bindEvents,
    isDialogOpen: () => dialogOpen,
  };
}
