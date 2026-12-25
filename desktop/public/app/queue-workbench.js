import { createQueueSession } from "../queue/session.js";
import { createQueueController } from "../queue/controller.js";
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
    gradeCurrentPaper,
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
      selectSampleTemplate: () => {
        if (state.templates.some((t) => t.id === "tpl-chemistry-18-4-single")) {
          $("activeTemplateSelect").value = "tpl-chemistry-18-4-single";
        }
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
    isDocumentHidden: () => document.hidden || state.view !== "grade" || state.dailyBusy,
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
