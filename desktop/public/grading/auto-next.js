// Auto-next orchestration: last-page refresh, save check, countdown and navigation.
// Reuses evaluateAutoNext and delay normalization from auto-switch.js (never re-implements them).

import { evaluateAutoNext } from '../auto-switch.js';
import { checkSavesBeforeAction } from './save-check.js';

function defaultErrorCount(completeEvent) {
  const results = Array.isArray(completeEvent?.results) ? completeEvent.results : [];
  return results.filter((r) => r?.status === 'error' || r?.route === 'error').length;
}

export function formatBaseStatus(totals) {
  if (totals.unresolved > 0) {
    return totals.doneCount === totals.unresolved
      ? `本页 ${totals.unresolved} 题待核，暂未定分。`
      : `已得 ${totals.earned} 分，另有 ${totals.unresolved} 题待核。`;
  }
  return `评卷完成：建议总分 ${totals.earned} / ${totals.max} 分（得分率 ${totals.rate !== null && totals.rate !== undefined ? totals.rate.toFixed(1) : '—'}%）。`;
}

export function createAutoNextManager({
  controller,
  writer,
  getScannerConfig,
  getSnapshot,
  getErrorCount = defaultErrorCount,
  getManualRevision = () => 0,
  isPageTokenCurrent = null,
  isDirty = null,
  refreshListingOnce = async () => null,
  onNavigate = async () => {},
  hooks = {},
} = {}) {
  if (!controller) throw new Error('createAutoNextManager requires autoSwitch controller');
  if (!writer) throw new Error('createAutoNextManager requires writer');

  let refreshInFlight = null;
  const handledCompletionIds = new Set();
  let handledSetSizeOrder = [];
  let navigating = false;

  function rememberCompletion(id) {
    if (id === undefined || id === null || id === '') return false;
    if (handledCompletionIds.has(id)) return true;
    handledCompletionIds.add(id);
    handledSetSizeOrder.push(id);
    if (handledSetSizeOrder.length > 200) {
      const oldest = handledSetSizeOrder.shift();
      handledCompletionIds.delete(oldest);
    }
    return false;
  }

  function buildSaveContext(snap) {
    return {
      folderKey: snap.folderKey,
      activeFileKey: snap.activeFileKey,
      view: snap.view,
      stageMode: snap.stageMode,
      queueSig: snap.queueSig || '',
    };
  }

  function pageTokenStillValid(token) {
    if (!token) return true;
    if (typeof isPageTokenCurrent === 'function') return isPageTokenCurrent(token);
    return true;
  }

  async function maybeSchedule({ completeEvent, expectedFileKey, pageToken = null, completionId = null } = {}) {
    const initialCfg = getScannerConfig() || {};
    if (!initialCfg.autoNextAfterGrade) {
      hooks.onSyncUi?.();
      return { scheduled: false, reason: 'disabled' };
    }
    if (rememberCompletion(completionId)) {
      return { scheduled: false, reason: 'duplicate_completion' };
    }

    const errorCount = getErrorCount(completeEvent);
    const s0 = getSnapshot();
    const pauseOnUnresolved = Boolean(initialCfg.autoNextPauseOnUnresolved);

    // Errors or configured unresolved-pause never auto-switch or refresh for more papers.
    const preDecision = evaluateAutoNext({
      enabled: true,
      suppressed: s0.suppressed,
      view: s0.view,
      stageMode: s0.stageMode,
      queueLength: s0.queueLength,
      remainingUngraded: s0.remainingUngraded,
      completedNormally: true,
      errorCount,
      unresolvedCount: s0.unresolved || 0,
      pauseOnUnresolved,
      delaySec: initialCfg.autoNextDelaySec,
    });
    if (preDecision.action === 'pause') {
      if (preDecision.message) hooks.onStatus?.(preDecision.message, preDecision.reason === 'error' ? 'error' : 'info');
      hooks.onSyncUi?.();
      return { scheduled: false, reason: preDecision.reason };
    }
    if (preDecision.action === 'skip' && (preDecision.reason === 'suppressed' || preDecision.reason === 'wrong_context')) {
      if (preDecision.reason === 'suppressed' && preDecision.message) hooks.onStatus?.(preDecision.message, 'info');
      hooks.onSyncUi?.();
      return { scheduled: false, reason: preDecision.reason };
    }

    // Last-page check: refresh listing exactly once per run completion.
    if (
      s0.remainingUngraded === 0 &&
      s0.queueLength > 0 &&
      s0.folderConfigured &&
      !s0.folderMissing &&
      !s0.suppressed &&
      errorCount === 0 &&
      !(pauseOnUnresolved && (s0.unresolved || 0) > 0)
    ) {
      if (refreshInFlight) return { scheduled: false, reason: 'refresh_in_flight' };
      refreshInFlight = Promise.resolve().then(() => refreshListingOnce()).catch(() => null);
      try {
        await refreshInFlight;
      } finally {
        refreshInFlight = null;
      }
      const s1 = getSnapshot();
      const cfg1 = getScannerConfig();
      if (
        s1.activeFileKey !== expectedFileKey ||
        s1.view !== 'grade' ||
        s1.stageMode !== 'graded' ||
        s1.gradingBusy ||
        s1.suppressed ||
        !cfg1?.autoNextAfterGrade ||
        !pageTokenStillValid(pageToken)
      ) {
        hooks.onSyncUi?.();
        return { scheduled: false, reason: 'context_changed' };
      }
    }

    // Shared save check: flush, verify context, no unfinished run, no version drift.
    const manualRevisionAtCheck = getManualRevision();
    const saveCheck = await checkSavesBeforeAction({
      writer,
      getContext: () => buildSaveContext(getSnapshot()),
      hasUnfinishedRun: () => Boolean(getSnapshot().gradingBusy),
    });
    if (!saveCheck.ok) {
      const quiet = saveCheck.reason === 'context_changed' || saveCheck.reason === 'grading_busy';
      hooks.onStatus?.(saveCheck.message, quiet ? 'info' : 'error');
      hooks.onSyncUi?.();
      return { scheduled: false, reason: saveCheck.reason };
    }

    const s2 = getSnapshot();
    const cfg2 = getScannerConfig();
    if (
      !pageTokenStillValid(pageToken) ||
      s2.activeFileKey !== expectedFileKey ||
      getManualRevision() !== manualRevisionAtCheck ||
      (isDirty && isDirty())
    ) {
      hooks.onSyncUi?.();
      return { scheduled: false, reason: 'context_or_manual_changed' };
    }

    const decision = evaluateAutoNext({
      enabled: Boolean(cfg2?.autoNextAfterGrade),
      suppressed: s2.suppressed,
      view: s2.view,
      stageMode: s2.stageMode,
      queueLength: s2.queueLength,
      remainingUngraded: s2.remainingUngraded,
      pendingPages: s2.pendingPages,
      completedNormally: true,
      errorCount,
      unresolvedCount: s2.unresolved || 0,
      pauseOnUnresolved: Boolean(cfg2?.autoNextPauseOnUnresolved),
      delaySec: cfg2?.autoNextDelaySec,
    });

    if (decision.action === 'pause' || decision.action === 'done') {
      if (decision.message) {
        const kind = decision.reason === 'error' ? 'error' : decision.action === 'done' ? 'ok' : 'info';
        hooks.onStatus?.(decision.message, kind);
      }
      hooks.onSyncUi?.();
      return { scheduled: false, reason: decision.reason };
    }
    if (decision.action === 'skip') {
      if (decision.reason === 'suppressed' && decision.message) hooks.onStatus?.(decision.message, 'info');
      hooks.onSyncUi?.();
      return { scheduled: false, reason: decision.reason };
    }

    if (decision.action === 'schedule') {
      const baseStatus = formatBaseStatus(s2);
      if (decision.delayMs <= 0) {
        hooks.onStatus?.(`${baseStatus} 正在自动切换到下一张…`, 'ok');
      }
      controller.schedule(decision.delaySec, {
        sourceFileKey: expectedFileKey,
        baseStatus,
        pageToken,
        manualRevision: getManualRevision(),
      });
      hooks.onSyncUi?.();
      return { scheduled: true, reason: 'ready', delayMs: decision.delayMs };
    }
    hooks.onSyncUi?.();
    return { scheduled: false, reason: 'unknown' };
  }

  async function handleTrigger(meta = {}) {
    const cfg = getScannerConfig() || {};
    const s = getSnapshot();
    if (
      !cfg.autoNextAfterGrade ||
      s.suppressed ||
      s.view !== 'grade' ||
      s.stageMode !== 'graded' ||
      s.gradingBusy ||
      s.dialogsOpen
    ) {
      return false;
    }
    if (meta.sourceFileKey && s.activeFileKey !== meta.sourceFileKey) return false;
    if (!pageTokenStillValid(meta.pageToken)) return false;
    if (typeof meta.manualRevision === 'number' && getManualRevision() !== meta.manualRevision) return false;
    if (writer.hasPending?.() || (isDirty && isDirty())) {
      hooks.onStatus?.('成绩尚未保存，已取消自动切换并停留在本页。', 'error');
      hooks.onSyncUi?.();
      return false;
    }
    if (navigating) return false;

    navigating = true;
    try {
      await onNavigate(meta);
      return true;
    } finally {
      navigating = false;
      hooks.onSyncUi?.();
    }
  }

  return {
    maybeSchedule,
    handleTrigger,
    isNavigating: () => navigating,
  };
}
