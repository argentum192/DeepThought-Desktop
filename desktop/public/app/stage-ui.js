import { deriveQueueViewModel } from "../queue/selectors.js";
import { providerStatus } from "../settings/provider-status.js";
import { buildExecutionPlan } from "../shared/execution-plan.js";
import {
  renderQueueList,
  renderQueueChrome,
  syncQueuePaneUi as syncQueuePaneUiView,
} from "../queue/view.js";

export function createStageUi(deps) {
  const {
    cancelAutoNext,
    formatSideTag,
    getActiveQueueFiles,
    getActiveTemplate,
    getCachedEntryForQueueItem,
    getQueueController,
    getScanMetaForFile,
    isAutoMatchSelected,
    scoreOverlay,
    selectTemplateForEditing,
    sequenceMeta,
    state,
    syncAutoNextControlsUi,
  } = deps;
  const $ = deps.getElement;

  function updateAppStatusBadge() {
    const badge = $("appStatusBadge");
    if (!badge) return;
    const status = providerStatus(state.config);
    const start = $("btnStartGrading");
    if (start) {
      const setup = state.activeSourceKind === "sample" && !buildExecutionPlan(state.config).paper.available;
      start.innerHTML = setup ? "先配置模型 <kbd>Space</kbd>" : "开始阅卷 <kbd>Space</kbd>";
    }
    badge.classList.toggle("ready", status.kind === "tested");
    const modelLabel = status.label;
    if (state.folder.configured && !state.folder.missing) {
      const queue = getActiveQueueFiles();
      const gradedCnt = queue.filter((f) =>
        Boolean(getCachedEntryForQueueItem(f)),
      ).length;
      const folderLabel = state.folder.folderName || state.folder.displayPath;
      badge.textContent = `${modelLabel} · 扫描目录：${folderLabel}（${gradedCnt}/${queue.length} 页已评）`;
    } else if (state.folder.configured && state.folder.missing) {
      badge.textContent = `${modelLabel} · 扫描文件夹不可用`;
    } else {
      badge.textContent = modelLabel;
    }
    badge.title = status.detail;
  }

  function updatePaperCounter() {
    const queue = getActiveQueueFiles();
    const idx = queue.findIndex((f) => f.key === state.activeFileKey);
    if (queue.length > 0 && idx >= 0) {
      $("paperCounter").textContent = `第 ${idx + 1} / ${queue.length} 页`;
    } else if (queue.length > 0) {
      $("paperCounter").textContent = `共 ${queue.length} 页`;
    } else {
      $("paperCounter").textContent = `第 ${state.paperIndex} 份`;
    }
  }

  function switchView(name) {
    if (name !== "grade") cancelAutoNext({ silent: true });
    state.view = name;
    for (const view of ["Grade", "Daily", "Templates", "Settings"]) {
      const active = name === view.toLowerCase();
      $("view" + view).hidden = !active;
      $("nav" + view).setAttribute("aria-current", active ? "page" : "false");
    }
    $("appFooter").hidden = name === "daily";

    if (
      name === "templates" &&
      !state.editingTemplate &&
      state.templates.length
    ) {
      selectTemplateForEditing(state.templates[0].id);
    }
  }

  function syncQueuePaneUi() {
    return syncQueuePaneUiView({
      hasQueue: Boolean(state.folder.configured || state.localQueue.length),
      collapsed: state.queueCollapsed,
      getElement: $,
    });
  }

  function syncDetailPaneUi() {
    const showDetail =
      state.stageMode === "graded" && !state.detailPaneCollapsed;
    const pane = $("scoreDetailPane");
    if (pane) pane.hidden = !showDetail;
    $("gradedWrap")?.classList.toggle("detail-collapsed", !showDetail);
    const btn = $("btnToggleDetailPane");
    if (btn) {
      btn.classList.toggle("active", !state.detailPaneCollapsed);
      btn.textContent = state.detailPaneCollapsed ? "展开详情栏" : "详细打分栏";
    }
    scoreOverlay.setDetailCollapsed(state.detailPaneCollapsed);
  }

  function setStageMode(mode) {
    state.stageMode = mode;
    $("previewWrap").hidden = mode !== "preview";
    $("gradedWrap").hidden = mode !== "graded" && mode !== "inline-edit";
    $("paperStage")?.classList.toggle(
      "is-graded",
      mode === "graded" || mode === "inline-edit",
    );

    $("folderControlsBar").hidden = mode !== "preview";
    $("gradedControlsBar").hidden = mode !== "graded";
    $("inlineEditBar").hidden = mode !== "inline-edit";

    $("scoreOverlayLayer").hidden = mode !== "graded";
    $("inlineBoxLayer").hidden = mode !== "inline-edit";
    syncQueuePaneUi();
    syncDetailPaneUi();
    if (mode !== "graded") {
      cancelAutoNext({ silent: true });
      scoreOverlay.closePopover();
    }
    syncAutoNextControlsUi();
  }

  function updatePreviewUi() {
    const hasImage = Boolean(state.paperCanvas && state.paperCanvas.width > 0);
    const queue = getActiveQueueFiles();
    const hasFolder = state.folder.configured;
    const activeIdx = queue.findIndex((f) => f.key === state.activeFileKey);

    $("stageEmptyHint").hidden = hasImage;
    $("previewActionBar").hidden = !hasImage;
    $("btnRotatePaper").disabled = !hasImage;

    $("btnRefreshFolder").hidden = !hasFolder;
    const chip = $("folderPathChip");
    if (hasFolder && state.folder.displayPath) {
      chip.hidden = false;
      chip.textContent = `${state.folder.folderName || state.folder.displayPath}（${state.folder.files.length} 张）`;
      chip.title = state.folder.displayPath;
    } else {
      chip.hidden = true;
    }

    const hasQueueNav = queue.length > 1;
    $("previewNavGroup").hidden = !hasQueueNav;
    $("btnGradedPrev").hidden = !hasQueueNav;
    if (hasQueueNav) {
      $("btnPrevPaper").disabled = activeIdx <= 0;
      $("btnNextPaperPreview").disabled = activeIdx >= queue.length - 1;
      $("btnGradedPrev").disabled = activeIdx <= 0;
    }

    if (hasImage) {
      const rotTxt = state.paperRotation
        ? ` · 旋转 ${state.paperRotation}°`
        : "";
      $("previewFileMeta").textContent =
        `${state.activeFileName || "当前试卷"} · ${state.paperCanvas.width} × ${state.paperCanvas.height}${rotTxt}`;
    }

    const nextBtn = $("btnNextPaper");
    if (nextBtn) {
      if (queue.length > 0) {
        const remaining = queue.filter(
          (f) =>
            !getCachedEntryForQueueItem(f) && f.key !== state.activeFileKey,
        ).length;
        nextBtn.innerHTML =
          remaining > 0
            ? `下一份待评（余 ${remaining}） <kbd>Space</kbd>`
            : `下一份试卷 <kbd>Space</kbd>`;
      } else {
        nextBtn.innerHTML = `下一份试卷 <kbd>Space</kbd>`;
      }
    }

    syncQueuePaneUi();
    updatePaperCounter();
    updateAppStatusBadge();
    renderPaperMetaStrip();
    syncAutoNextControlsUi();
  }

  // ---- Scan sequence + template Meta Strip Rendering ----
  function renderAutoMatchSelectors() {
    const frontSel = $("autoFrontTplSelect");
    const backSel = $("autoBackTplSelect");
    const mode = state.config?.scanner?.firstSide || "front";
    $("scanFirstSide").value = mode;
    if (frontSel.parentElement)
      frontSel.parentElement.hidden = mode === "single-back";
    if (backSel.parentElement) backSel.parentElement.hidden = mode === "single";
    const fillSideSelect = (sel, currentVal, emptyLabel) => {
      sel.replaceChildren();
      const emptyOpt = document.createElement("option");
      emptyOpt.value = "";
      emptyOpt.textContent = emptyLabel;
      sel.appendChild(emptyOpt);
      for (const tpl of state.templates) {
        const opt = document.createElement("option");
        opt.value = tpl.id;
        opt.textContent = tpl.name;
        sel.appendChild(opt);
      }
      if (currentVal && [...sel.options].some((o) => o.value === currentVal)) {
        sel.value = currentVal;
      } else {
        sel.value = "";
      }
    };

    fillSideSelect(
      frontSel,
      state.config?.scanner?.frontTemplateId || "",
      "选择正面模板…",
    );
    fillSideSelect(
      backSel,
      state.config?.scanner?.backTemplateId || "",
      "选择背面模板…",
    );
  }

  function renderPaperMetaStrip() {
    const strip = $("paperMetaStrip");
    if (!strip) return;
    const autoMode = isAutoMatchSelected();
    const hasImage = Boolean(state.paperCanvas && state.paperCanvas.width > 0);
    const autoControls = $("autoMatchControls");
    const activeGroup = $("activePaperMetaGroup");
    const divider = $("metaStripDivider");

    const showAutoNextPill =
      getActiveQueueFiles().length > 1 ||
      (Boolean(state.config?.scanner?.autoNextAfterGrade) &&
        getActiveQueueFiles().length > 0);
    autoControls.hidden = !autoMode;
    activeGroup.hidden = !hasImage;
    if (divider) divider.hidden = !(autoMode && hasImage);
    strip.hidden = !autoMode && !hasImage && !showAutoNextPill;

    renderAutoMatchSelectors();
    const meta = getScanMetaForFile(state.activeFileName);
    const pill = $("activeMatchedTplPill");
    pill.hidden = !meta;
    if (meta)
      pill.textContent =
        "第 " +
        meta.paperNumber +
        " 份 · " +
        formatSideTag(meta.matchedSide) +
        (autoMode
          ? " · " + (getActiveTemplate()?.name || "请选择对应模板")
          : "");
  }

  // ---- Scanned Paper Queue Rendering (Group by scan order or show individual pages) ----
  function renderFolderQueue() {
    const listEl = $("folderQueueList");
    if (!listEl) return;
    const queue = getActiveQueueFiles();
    const model = deriveQueueViewModel({
      queue,
      filter: state.queueFilter,
      viewMode: state.queueViewMode,
      activeFileKey: state.activeFileKey,
      getCached: getCachedEntryForQueueItem,
      getScanMeta: sequenceMeta,
    });
    deps.paperInk?.sync(queue);

    const desk = $("btnReviewDesk");
    if (desk) desk.disabled = !model.gradedCount || state.gradingBusy;
    const pending = $("btnNextPending");
    if (pending) {
      pending.hidden = !model.pendingCount;
      pending.textContent = `下一处待核 · ${model.pendingCount} 页`;
    }
    const viewSwitch = $("queueViewSwitch");
    if (viewSwitch) {
      for (const btn of viewSwitch.querySelectorAll("[data-qview]")) {
        btn.classList.toggle(
          "active",
          btn.dataset.qview === state.queueViewMode,
        );
      }
    }

    renderQueueChrome({
      folderNameEl: $("queueFolderName"),
      watchBadgeEl: $("queueWatchBadge"),
      progressTextEl: $("queueProgressText"),
      filterBarEl: $("queueFilterBar"),
      folder: state.folder,
      autoWatch: state.config?.scanner?.autoWatch !== false,
      model,
      filter: state.queueFilter,
    });

    renderQueueList({
      listEl,
      model,
      viewMode: state.queueViewMode,
      filter: state.queueFilter,
      isMissing: Boolean(state.folder.configured && state.folder.missing),
      folderError: state.folder.error,
      unsupportedCount: state.folder.unsupportedCount,
      activeFileKey: state.activeFileKey,
      gradingBusy: state.gradingBusy,
      onOpenItem: (item) => getQueueController().open(item),
      doc: document,
    });
  }

  return {
    updateAppStatusBadge,
    updatePaperCounter,
    switchView,
    syncQueuePaneUi,
    syncDetailPaneUi,
    setStageMode,
    updatePreviewUi,
    renderAutoMatchSelectors,
    renderPaperMetaStrip,
    renderFolderQueue,
  };
}
