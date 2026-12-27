import { createQueueSession } from "../queue/session.js";
import { createQueueController } from "../queue/controller.js";
import { SAMPLE_PAGE_TEMPLATE, realTemplatePreference } from "../templates/choice.js";
import { createFirstPaper } from "./first-paper.js";
import { buildExecutionPlan } from "../shared/execution-plan.js";
import { createExportView } from "../export/view.js";
import { createExportController } from "../export/controller.js";
import {
  apiJson as sharedApiJson,
  apiBlob as sharedApiBlob,
} from "../shared/http.js";

export function createQueueWorkbench(deps) {
  const {
    analyzeActivePaper,
    apiJson,
    cancelAutoNext,
    configClient,
    getActiveFolderKey,
    getActiveQueueFiles,
    getActiveTemplate,
    getCachedEntryForQueueItem,
    isAutoMatchSelected,
    recordWriter,
    renderFolderDiagnostics,
    renderFolderQueue,
    renderPaperMetaStrip,
    renderSettingsForm,
    restoreCachedGrading,
    sequenceMeta,
    setLoadedBitmap,
    setStageMode,
    setStatus,
    state,
    syncQueuePaneUi,
    updateAppStatusBadge,
    updatePaperCounter,
    updatePreviewUi,
  } = deps;
  const $ = deps.getElement;

  let queueController = null;
  const firstPaper = createFirstPaper(deps);

  async function gradeCurrentPaper(options = {}) {
    if (state.activeSourceKind === "sample" && !buildExecutionPlan(state.config).paper.available) {
      deps.navigation.navigate("settings", "provider");
      return { started: false, reason: "not_configured" };
    }
    if (!await firstPaper.ensure()) return { started: false, reason: "not_checked" };
    const sample = state.activeSourceKind === "sample";
    const current = getActiveQueueFiles().find((page) => page.key === state.activeFileKey);
    if (!sample && (!firstPaper.isApproved() || !current ||
      Number(current.mtimeMs || 0) !== Number(state.activeFileMtime || 0))) {
      setStatus("当前扫描页已变化，请重新打开并核对。", "error");
      return { started: false, reason: "page_changed" };
    }
    const { paper } = buildExecutionPlan(state.config);
    if (!paper.available) {
      setStatus(paper.reason, "error");
      return { started: false, reason: "not_configured" };
    }
    return deps.getGradingController().gradeCurrentPaper({
      ...options,
      previewQuestions: sample ? undefined : firstPaper.questionsFor(current),
    });
  }

  const queueSession = createQueueSession({
    state,
    writer: recordWriter,
    fetchImpl: (url, opts) => fetch(url, opts),
    getJson: (url) => apiJson(url),
    postJson: (url, body) =>
      apiJson(url, { method: "POST", body: JSON.stringify(body) }),
    createBitmap: (blob) => createImageBitmap(blob),
    hooks: {
      onStatus: (message, kind) => setStatus(message, kind),
      cancelAutoNext: (opts) => cancelAutoNext(opts),
      abortActiveGrade: () => {
        if (state.gradeAbort) {
          state.gradeAbort.abort();
          state.gradeAbort = null;
        }
        state.gradingBusy = false;
      },
      onFolderListing: (listing) => deps.navigation.acceptListing(listing),
      acceptConfig: (res, opts) => configClient.acceptPublicConfig(res, opts),
      getActiveFolderKey,
      getActiveQueueFiles,
      getScanMetaForItem: (item) => sequenceMeta(item),
      getCachedEntryForQueueItem,
      setLoadedBitmap,
      analyzeActivePaper,
      restoreCachedGrading,
      setStageMode,
      updatePreviewUi,
      renderFolderQueue,
      renderPaperMetaStrip,
      renderSettingsForm,
      updateAppStatusBadge,
      renderFolderDiagnostics,
      scrollActiveQueueIntoView: () => {
        const activeQueueEl = $("folderQueueList")?.querySelector(
          ".queue-item.active, .qpc-side-btn.active",
        );
        activeQueueEl?.scrollIntoView?.({ block: "nearest" });
      },
      setFolderInputValue: (val) => {
        const input = $("emptyFolderPathInput");
        if (input) input.value = val;
      },
      gradeCurrentPaper: () => gradeCurrentPaper(),
      canAutoGrade: () => state.view === "grade",
      getAutoTemplateHint: () =>
        isAutoMatchSelected() && getActiveTemplate()
          ? ` · 自动套用「${getActiveTemplate().name}」`
          : "",
      prepareRealTemplates: () => {
        firstPaper.forgetDemo();
        const select = $("activeTemplateSelect");
        const { scanner, activeTemplateId } = state.config || {};
        select.value = realTemplatePreference(select.value, scanner) ||
          realTemplatePreference(activeTemplateId, scanner);
      },
      selectSampleTemplate: () => {
        $("activeTemplateSelect").value = SAMPLE_PAGE_TEMPLATE;
      },
      onPageNeedsRecheck: (message) => {
        setStatus(message, "error");
      },
    },
  });

  queueController = createQueueController({
    state,
    session: queueSession,
    getActiveQueueFiles,
    getCachedEntryForQueueItem,
    isDocumentHidden: () => document.hidden || state.view !== "grade" || state.dailyBusy ||
      Boolean($("paperBatchDialog")?.open && $("paperBatchContinuous")?.checked),
    hooks: {
      renderQueue: () => renderFolderQueue(),
      syncPaneUi: () => syncQueuePaneUi(),
      setStatus,
      getAutoGradeOnOpen: () => Boolean(state.config?.scanner?.autoGradeOnOpen),
      getAutoWatch: () => state.config?.scanner?.autoWatch !== false,
      abortActiveGrade: () => {
        if (state.gradeAbort) {
          state.gradeAbort.abort();
          state.gradeAbort = null;
        }
        state.gradingBusy = false;
      },
      cancelAutoNext: (opts) => cancelAutoNext(opts),
      setStageMode,
      updatePreviewUi,
      updatePaperCounter,
      persistViewMode: (mode) =>
        configClient
          .patch({ scanner: { queueViewMode: mode } }, { optimistic: true })
          .catch(() => configClient.get()),
    },
  });

  async function hydrateFolderPersistentState(
    folderKey = getActiveFolderKey(),
  ) {
    return queueController.hydrate(folderKey);
  }

  function captureSaveActionContext() {
    const queue = getActiveQueueFiles();
    return {
      folderKey: getActiveFolderKey(),
      queueSignature: queue.map((f) => `${f.name}:${f.mtimeMs || 0}`).join("|"),
      activeFileKey: state.activeFileKey,
      view: state.view,
      stageMode: state.stageMode,
    };
  }

  const exportView = createExportView({ getElement: $, doc: document });
  const exportController = createExportController({
    writer: recordWriter,
    getContext: () => captureSaveActionContext(),
    hasUnfinishedRun: () => state.gradingBusy,
    getFolderKey: getActiveFolderKey,
    getLocalFiles: () =>
      getActiveQueueFiles().map(({ name, mtimeMs }) => ({ name, mtimeMs })),
    getFolderName: () => state.folder.folderName,
    getQueueFiles: getActiveQueueFiles,
    openQueueItem: (item) => queueController.open(item),
    apiJsonImpl: (url, opts) => sharedApiJson(url, opts),
    apiBlobImpl: (url, opts) => sharedApiBlob(url, opts),
    cancelAutoNext: (opts) => cancelAutoNext(opts),
    setStatus,
    view: exportView,
  });

  // ---- Folder API Actions & Watch Loop ----
  async function applyFolderListing(listing, opts = {}) {
    return queueController.applyListing(listing, opts);
  }

  async function refreshFolderFiles(opts = {}) {
    return queueController.refresh(opts);
  }

  async function openFolderByPath(folderPath, opts = {}) {
    return queueController.select(folderPath, opts);
  }

  async function pickFolderViaDialog(opts = {}) {
    return queueController.pick(opts);
  }

  function startFolderWatchLoop() {
    queueController.startWatch();
  }

  async function openQueueItem(item, opts = {}) {
    return queueController.open(item, opts);
  }

  async function loadLocalPaperFiles(fileList) {
    return queueController.openLocalFiles(fileList);
  }

  async function loadSamplePaper() {
    return queueController.openSample();
  }

  async function navigateQueueByOffset(delta, opts = {}) {
    return queueController.navigateByOffset(delta, opts);
  }

  async function goNextPaper() {
    return queueController.nextPaper();
  }

  return {
    firstPaper,
    gradeCurrentPaper,
    queueSession,
    queueController,
    exportView,
    exportController,
    captureSaveActionContext,
    hydrateFolderPersistentState,
    applyFolderListing,
    refreshFolderFiles,
    openFolderByPath,
    pickFolderViaDialog,
    startFolderWatchLoop,
    openQueueItem,
    loadLocalPaperFiles,
    loadSamplePaper,
    navigateQueueByOffset,
    goNextPaper,
  };
}
