import {
  DEFAULT_AUTO_NEXT_DELAY_SEC,
  createAutoSwitchController,
  formatDelaySecLabel,
  normalizeAutoNextDelaySec,
} from "../auto-switch.js";
import { createAutoNextManager } from "../grading/auto-next.js";

export function createAutoNextPanel(deps) {
  const {
    configClient,
    getActiveFolderKey,
    getActiveQueueFiles,
    getCachedEntryForQueueItem,
    getGradingController,
    getQueueController,
    goNextPaper,
    recordWriter,
    refreshFolderFiles,
    renderPaperMetaStrip,
    renderSettingsForm,
    scoreOverlay,
    setStatus,
    state,
  } = deps;
  const $ = deps.getElement;

  function syncAutoNextControlsUi() {
    const scanner = state.config?.scanner || {};
    const enabled = Boolean(scanner.autoNextAfterGrade);
    const delaySec = normalizeAutoNextDelaySec(
      scanner.autoNextDelaySec,
      DEFAULT_AUTO_NEXT_DELAY_SEC,
    );
    const queue = getActiveQueueFiles();

    const chk = $("chkAutoNextAfterGrade");
    if (chk) chk.checked = enabled;

    const sel = $("selAutoNextDelay");
    if (sel) {
      sel.hidden = !enabled;
      sel
        .querySelectorAll("option[data-custom-delay]")
        .forEach((o) => o.remove());
      const valStr = String(delaySec);
      if (![...sel.options].some((o) => o.value === valStr)) {
        const opt = document.createElement("option");
        opt.value = valStr;
        opt.dataset.customDelay = "1";
        opt.textContent = formatDelaySecLabel(delaySec);
        sel.appendChild(opt);
      }
      sel.value = valStr;
    }

    const pill = $("btnToggleAutoNextPill");
    if (pill) {
      const showPill = queue.length > 1 || (enabled && queue.length > 0);
      pill.hidden = !showPill;
      pill.classList.toggle("is-enabled", enabled);
      pill.setAttribute("aria-pressed", String(enabled));
      pill.textContent = enabled
        ? `⏭ 自动切页：开 (${formatDelaySecLabel(delaySec)})`
        : "⏭ 自动切页：关";
    }

    const cancelBtn = $("btnCancelAutoNext");
    if (cancelBtn) {
      if (autoSwitch.isActive()) {
        const remMs = autoSwitch.getRemainingMs();
        const remSec = Math.max(1, Math.ceil(remMs / 1000));
        cancelBtn.hidden = false;
        cancelBtn.classList.add("is-countdown");
        cancelBtn.textContent =
          remMs > 0 ? `⏱ ${remSec}s 后自动下一张 · 取消` : "正在自动切换…";
        cancelBtn.title = "取消本张自动切换并停留在当前试卷（快捷键 Esc）";
      } else if (
        state.stageMode === "graded" &&
        state.gradingBusy &&
        enabled &&
        !state.autoNextSuppressedForRun &&
        queue.length > 1
      ) {
        cancelBtn.hidden = false;
        cancelBtn.classList.remove("is-countdown");
        cancelBtn.textContent = "⏸ 批完停留本页";
        cancelBtn.title = "取消本张批完后的自动切换，批完后停留在本页查看";
      } else {
        cancelBtn.hidden = true;
        cancelBtn.classList.remove("is-countdown");
      }
    }
  }

  let autoNextManager = null;

  const autoSwitch = createAutoSwitchController({
    onTick: ({ remainingMs, remainingSec, meta }) => {
      syncAutoNextControlsUi();
      if (remainingMs > 0 && meta?.baseStatus) {
        setStatus(
          `${meta.baseStatus} ${remainingSec} 秒后自动切换到下一张（按 Esc 或点“取消”停留本页）。`,
          "ok",
        );
      }
    },
    onTrigger: async (meta) => {
      if (autoNextManager) await autoNextManager.handleTrigger(meta);
    },
    onCancel: (reason) => {
      syncAutoNextControlsUi();
      if (reason) setStatus(reason, "info");
    },
  });

  autoNextManager = createAutoNextManager({
    controller: autoSwitch,
    writer: recordWriter,
    getScannerConfig: () => {
      const sc = state.config?.scanner || {};
      return {
        autoNextAfterGrade: Boolean(sc.autoNextAfterGrade),
        autoNextDelaySec: sc.autoNextDelaySec,
        autoNextPauseOnUnresolved: Boolean(sc.autoNextPauseOnUnresolved),
        autoGradeOnOpen: Boolean(sc.autoGradeOnOpen),
      };
    },
    getSnapshot: () => {
      const queue = getActiveQueueFiles();
      const totals = scoreOverlay.computeTotals();
      let remainingUngraded = 0;
      let pendingPages = 0;
      for (const file of queue) {
        const page = file.key === state.activeFileKey ? totals : getCachedEntryForQueueItem(file)?.totals;
        if (!page) remainingUngraded++;
        else if (page.unresolved > 0) pendingPages++;
      }
      return {
        folderKey: getActiveFolderKey(),
        queueSig: queue.map((f) => `${f.name}:${f.mtimeMs || 0}`).join("|"),
        activeFileKey: state.activeFileKey,
        view: state.view,
        stageMode: state.stageMode,
        suppressed: state.autoNextSuppressedForRun,
        gradingBusy: state.gradingBusy,
        queueLength: queue.length,
        remainingUngraded,
        pendingPages,
        folderConfigured: state.folder.configured,
        folderMissing: state.folder.missing,
        dialogsOpen: Boolean(
          $("cropPreviewDialog")?.open || $("exportScoreDialog")?.open ||
          $("paperBatchDialog")?.open || $("firstPaperDialog")?.open ||
          globalThis.document?.querySelector?.("dialog.single-trial[open]"),
        ),
        unresolved: totals.unresolved,
        earned: totals.earned,
        max: totals.max,
        rate: totals.rate,
      };
    },
    getManualRevision: () => getGradingController()?.getManualRevision() ?? 0,
    isPageTokenCurrent: (token) =>
      getQueueController().isPageTokenCurrent(token),
    refreshListingOnce: () =>
      refreshFolderFiles({ silent: true, autoOpenFirst: false }),
    onNavigate: () => goNextPaper(),
    hooks: {
      onStatus: (message, kind) => setStatus(message, kind),
      onSyncUi: () => syncAutoNextControlsUi(),
    },
  });

  function cancelAutoNext({ reason = "", silent = false } = {}) {
    return autoSwitch.cancel(silent ? "" : reason);
  }

  async function persistScannerAutoNextPatch(patch, { announce = false } = {}) {
    try {
      await configClient.patch({ scanner: patch });
      if (patch.autoNextAfterGrade === false) {
        cancelAutoNext({ silent: true });
      }
      renderSettingsForm();
      renderPaperMetaStrip();
      syncAutoNextControlsUi();
      if (announce && patch.autoNextAfterGrade !== undefined) {
        const enabled = Boolean(state.config?.scanner?.autoNextAfterGrade);
        const delayLabel = formatDelaySecLabel(
          state.config?.scanner?.autoNextDelaySec,
        );
        const chainHint = state.config?.scanner?.autoGradeOnOpen
          ? "（已开启切页自动阅卷，将连续自动批改）"
          : "（如需全自动连续批改，可同时勾选“切页后自动开始阅卷”）";
        setStatus(
          enabled
            ? `已开启批完自动切换下一张（等待 ${delayLabel}）${chainHint}`
            : "已关闭批完自动切换下一张。",
          "ok",
        );
      }
    } catch (err) {
      renderSettingsForm();
      syncAutoNextControlsUi();
      setStatus(`保存自动切换设置失败：${err.message}`, "error");
    }
  }

  function maybeScheduleAutoNext(completeEvent, expectedFileKey, opts = {}) {
    return autoNextManager.maybeSchedule({
      completeEvent,
      expectedFileKey,
      pageToken: opts.pageToken || null,
      completionId:
        opts.completionId ||
        `${expectedFileKey}:${Date.now()}:${Math.random()}`,
    });
  }

  return {
    autoSwitch,
    autoNextManager,
    syncAutoNextControlsUi,
    cancelAutoNext,
    persistScannerAutoNextPatch,
    maybeScheduleAutoNext,
  };
}
