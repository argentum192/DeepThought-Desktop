import { createPaperView, exportLayoutJpeg } from "./queue/paper-view.js";
import { createGradingSession } from "./grading/session.js";
import { ScoreOverlay } from "./overlay.js";
import { BoxCanvasEditor } from "./template-editor.js";
import { createRecordWriter } from "./grading/record-writer.js";
import { createConfigClient } from "./settings/config-client.js";
import { createGradingController } from "./grading/controller.js";
import { createShell } from "./shell.js";
import { apiJson as sharedApiJson } from "./shared/http.js";
import { createInitialState } from "./app/state.js";
import { createAppSelectors } from "./app/selectors.js";
import { createAutoNextPanel } from "./app/auto-next-panel.js";
import { createStageUi } from "./app/stage-ui.js";
import { createQueueWorkbench } from "./app/queue-workbench.js";
import { createGradingPipeline } from "./app/grading-pipeline.js";
import { createGradeView } from "./app/grade-view.js";
import { createTemplatesWiring } from "./app/templates-wiring.js";
import { createSettingsWiring } from "./app/settings-wiring.js";
import { createShellGroups } from "./app/shell-groups.js";
import { createWorkspaces } from "./app/workspaces.js";
import { createAppBoot } from "./app/bootstrap.js";
import { createPaperInkPanel } from "./app/paper-ink-panel.js";

const $ = (id) => document.getElementById(id);
const apiJson = (url, options = {}) => sharedApiJson(url, options);
const state = createInitialState();
let queueController = null;
let gradingController = null;

const configClient = createConfigClient({
  getJson: (url) => apiJson(url),
  postJson: (url, body) =>
    apiJson(url, { method: "POST", body: JSON.stringify(body) }),
  onChange: (cfg) =>
    queueController?.syncQueueViewModeFromConfig(cfg?.scanner?.queueViewMode),
});
Object.defineProperty(state, "config", {
  enumerable: true,
  configurable: false,
  get: () => configClient.get(),
});

function setStatus(message, kind = "info") {
  $("appFooter").dataset.messageView = state.view;
  $("statusMessage").textContent = message;
  const dot = $("statusDot");
  dot.className =
    "dot" +
    (kind === "ok"
      ? " ok"
      : kind === "error"
        ? " error"
        : kind === "busy"
          ? " busy"
          : "");
}

const recordWriter = createRecordWriter({
  post: (url, body) =>
    apiJson(url, { method: "POST", body: JSON.stringify(body) }),
  onError: (err, info) => {
    if (!info?.folderKey) return;
    if (err?.data?.code === "GRADE_RECORD_CHANGED") {
      setStatus(`「${info.records[0].fileName}」已在其他窗口修改，本页改分未保存。请记下改动，刷新页面核对后重新录入。`, "error");
      return;
    }
    setStatus(
      `⚠ 评分记录写入磁盘失败（${err?.message || "请稍后重试"}），数据暂存于页面内存，请勿关闭页面。`,
      "error",
    );
  },
});

function handleBeforeUnloadBeacon() {
  if (!recordWriter.hasPending() || typeof navigator?.sendBeacon !== "function")
    return;
  for (const { folderKey, records } of recordWriter.pendingGroups()) {
    const payload =
      records.length === 1
        ? JSON.stringify({ folderKey, record: records[0] })
        : JSON.stringify({ folderKey, records });
    navigator.sendBeacon(
      "/api/folder/records",
      new Blob([payload], { type: "application/json" }),
    );
  }
}

const gradingSession = createGradingSession();
const scoreOverlay = new ScoreOverlay({
  session: gradingSession,
  isSingleModel: () => state.config?.executionPlan?.paper?.strategy === "single-model",
  layerEl: $("scoreOverlayLayer"),
  popoverEl: $("questionPopover"),
  detailPaneEl: $("scoreDetailPane"),
  detailListEl: $("scoreDetailList"),
  detailOverviewEl: $("detailOverviewBar"),
  detailMetaEl: $("detailPaperMeta"),
  detailFilterEl: $("detailFilterBar"),
  onFilterChange: (filter) =>
    configClient.setDetailFilter(filter, { persist: true }).catch(() => {}),
  onOverrideScore: (id, manualScore) =>
    gradingController.overrideScore(id, manualScore),
  onRegrade: (item) => gradeCurrentItemRegrade(item, false),
  onDeepReview: (item) => gradeCurrentItemRegrade(item, true),
  onPreviewCrop: (item) => gradeView.openCropPreviewDialog(item),
  onDetailsRendered: () => sharedDeps.paperInk.annotate(),
});

const inlineEditor = new BoxCanvasEditor({ overlayEl: $("inlineBoxLayer") });
const tplEditor = new BoxCanvasEditor({
  overlayEl: $("tplBoxLayer"),
  onChange: (qs) => {
    if (state.editingTemplate) state.editingTemplate.questions = qs;
  },
  onSelect: (q) => templatesWiring.renderQuestionInspector(q),
});

const selectors = createAppSelectors({ state, getElement: $ });
const {
  getActiveTemplate,
  getActiveTemplateKey,
  getActiveFolderKey,
  getScanMetaForFile,
  inferTemplateSide,
  isAutoMatchSelected,
  buildCacheKey,
} = selectors;

const paperView = createPaperView({
  getMirrorCanvases: () =>
    [$("previewCanvas"), $("scannedCanvas")].filter(Boolean),
  onRendered: () => {
    $("previewCanvasPane").scrollTo(0, 0);
    $("gradedCanvasPane").scrollTo(0, 0);
    stageUi.updatePreviewUi();
  },
});
Object.defineProperties(state, {
  rawBitmap: { configurable: true, get: () => paperView.getRawBitmap() },
  paperRotation: { configurable: true, get: () => paperView.getRotation() },
  paperCanvas: { configurable: true, get: () => paperView.getPaperCanvas() },
});

function analyzeActivePaper() {
  state.activeScanMeta = getScanMetaForFile(state.activeFileName);
  state.activeResolvedTemplateId =
    state.activeScanMeta?.matchedTemplateId || "";
  stageUi.renderPaperMetaStrip();
}
function saveCurrentGradedSnapshotToCache(opts = {}) {
  return gradingController.saveSnapshotToCache(opts);
}
let activeQuestionRequests = 0;
async function gradeCurrentItemRegrade(item, forceReview) {
  activeQuestionRequests++;
  try {
    return await gradingController.regradeQuestion(item, { forceReview });
  } finally {
    activeQuestionRequests--;
  }
}

const sharedDeps = {
  get questionBusy() { return activeQuestionRequests > 0; },
  get navigation() { return navigation; },
  getElement: $,
  analyzeActivePaper,
  apiJson,
  applyFolderListing: (...args) => queueWorkbench.applyFolderListing(...args),
  get autoSwitch() {
    return autoNext.autoSwitch;
  },
  buildCacheKey: (...args) => selectors.buildCacheKey(...args),
  cancelAutoNext: (...args) => autoNext.cancelAutoNext(...args),
  configClient,
  get exportController() {
    return queueWorkbench.exportController;
  },
  formatSideTag: (...args) => selectors.formatSideTag(...args),
  getActiveFolderKey: (...args) => selectors.getActiveFolderKey(...args),
  getActiveQueueFiles: (...args) => selectors.getActiveQueueFiles(...args),
  getActiveTemplate: (...args) => selectors.getActiveTemplate(...args),
  getActiveTemplateKey: (...args) => selectors.getActiveTemplateKey(...args),
  getCachedEntryForQueueItem: (...args) =>
    selectors.getCachedEntryForQueueItem(...args),
  getGradingController: () => gradingController,
  getQueueController: () => queueController,
  getScanMetaForFile: (...args) => selectors.getScanMetaForFile(...args),
  getTemplatesController: () => templatesWiring.templatesController,
  goNextPaper: (...args) => queueWorkbench.goNextPaper(...args),
  get firstPaper() {
    return queueWorkbench.firstPaper;
  },
  gradeCurrentPaper: (options = {}) => queueWorkbench.gradeCurrentPaper(options),
  gradingSession,
  handleBeforeUnloadBeacon,
  hasConfiguredProviderKey: (...args) =>
    selectors.hasConfiguredProviderKey(...args),
  hydrateFolderPersistentState: (...args) =>
    queueWorkbench.hydrateFolderPersistentState(...args),
  inferTemplateSide: (...args) => selectors.inferTemplateSide(...args),
  inlineEditor,
  isAutoMatchSelected: (...args) => selectors.isAutoMatchSelected(...args),
  loadLocalPaperFiles: (...args) => queueWorkbench.loadLocalPaperFiles(...args),
  loadSamplePaper: (...args) => queueWorkbench.loadSamplePaper(...args),
  navigateQueueByOffset: (...args) =>
    queueWorkbench.navigateQueueByOffset(...args),
  openFolderByPath: (...args) => queueWorkbench.openFolderByPath(...args),
  paperView,
  postBatchPaper: (request) => gradingPipeline.fetchGradePaperStream(request),
  persistScannerAutoNextPatch: (...args) =>
    autoNext.persistScannerAutoNextPatch(...args),
  pickFolderViaDialog: (...args) => queueWorkbench.pickFolderViaDialog(...args),
  get queueController() {
    return queueController;
  },
  recordWriter,
  refreshFolderFiles: (...args) => queueWorkbench.refreshFolderFiles(...args),
  renderFolderDiagnostics: (...args) =>
    settingsWiring.renderFolderDiagnostics(...args),
  renderFolderQueue: (...args) => stageUi.renderFolderQueue(...args),
  renderPaperMetaStrip: (...args) => stageUi.renderPaperMetaStrip(...args),
  renderSettingsForm: (...args) => settingsWiring.renderSettingsForm(...args),
  renderTemplateSelectors: (...args) =>
    templatesWiring.renderTemplateSelectors(...args),
  restoreCachedGrading: (...args) => gradeView.restoreCachedGrading(...args),
  runGradingOnQuestions: (questions) =>
    gradingController.runGradingOnQuestions(questions),
  get runSession() {
    return gradingPipeline.runSession;
  },
  saveCurrentGradedSnapshotToCache,
  scoreOverlay,
  selectTemplateForEditing: (...args) =>
    templatesWiring.selectTemplateForEditing(...args),
  sequenceMeta: (...args) => selectors.sequenceMeta(...args),
  setLoadedBitmap: (...args) => gradeView.setLoadedBitmap(...args),
  setStageMode: (...args) => stageUi.setStageMode(...args),
  setStatus,
  get settingsController() {
    return settingsWiring.settingsController;
  },
  startFolderWatchLoop: (...args) =>
    queueWorkbench.startFolderWatchLoop(...args),
  state,
  switchView: (...args) => stageUi.switchView(...args),
  syncAutoNextControlsUi: (...args) => autoNext.syncAutoNextControlsUi(...args),
  syncDetailPaneUi: (...args) => stageUi.syncDetailPaneUi(...args),
  syncQueuePaneUi: (...args) => stageUi.syncQueuePaneUi(...args),
  get templatesController() {
    return templatesWiring.templatesController;
  },
  tplEditor,
  updateAppStatusBadge: (...args) => stageUi.updateAppStatusBadge(...args),
  updatePaperCounter: (...args) => stageUi.updatePaperCounter(...args),
  updatePreviewUi: (...args) => stageUi.updatePreviewUi(...args),
  updateTotalsBar: (...args) => gradeView.updateTotalsBar(...args),
};

sharedDeps.paperInk = createPaperInkPanel(sharedDeps);
const autoNext = createAutoNextPanel(sharedDeps);
const stageUi = createStageUi(sharedDeps);
const gradeView = createGradeView(sharedDeps);
const settingsWiring = createSettingsWiring(sharedDeps);
const queueWorkbench = createQueueWorkbench(sharedDeps);
queueController = queueWorkbench.queueController;
const gradingPipeline = createGradingPipeline(sharedDeps);

gradingController = createGradingController({
  session: gradingSession,
  overlay: scoreOverlay,
  writer: recordWriter,
  runSession: gradingPipeline.runSession,
  commitCoordinator: gradingPipeline.commitCoordinator,
  queueSession: queueWorkbench.queueSession,
  queueController,
  paperView,
  getPageSnapshot: () => ({
    folderKey: getActiveFolderKey(),
    sourceKind: state.activeSourceKind,
    activeFileName: state.activeFileName,
    activeFileMtime: state.activeFileMtime,
    paperIndex: state.paperIndex,
  }),
  getTemplate: getActiveTemplate,
  getActiveTemplateKey,
  getActiveScanMeta: () => state.activeScanMeta,
  getScanMetaForFile,
  inferTemplateSide,
  isAutoMatchSelected,
  analyzeActivePaper,
  buildCacheKey,
  getCropPadding: () => Number(state.config?.scanner?.cropPadding ?? 0.012),
  setCacheEntry: (k, v) => state.gradedCache.set(k, v),
  getCacheEntry: (k) => state.gradedCache.get(k),
  setMemoryRecord: (fn, rec) => {
    state.gradeRecords[fn] = rec;
  },
  cropQuestion: (box, opts) => paperView.cropQuestion(box, opts),
  postJson: (url, body, opts = {}) =>
    apiJson(url, {
      method: "POST",
      body: JSON.stringify(body),
      signal: opts.signal,
    }),
  exportLayoutJpeg: (canvas, opts) => exportLayoutJpeg(canvas, opts),
  hooks: {
    setStatus,
    setProgressPill: (t) => {
      $("gradeProgressPill").textContent = t;
    },
    setLatencySummary: (t) => {
      $("latencySummary").textContent = t;
    },
    updateTotalsBar: gradeView.updateTotalsBar,
    renderFolderQueue: stageUi.renderFolderQueue,
    onWholeCommitted: run => sharedDeps.paperInk.gradeSaved(run.folderKey, [{
      name: run.fileName, key: run.fileKey, mtimeMs: run.mtimeMs,
    }]),
    updateAppStatusBadge: stageUi.updateAppStatusBadge,
    cancelAutoNext: autoNext.cancelAutoNext,
    getPaperCanvas: () => paperView.getPaperCanvas(),
    isGradingBusy: () => state.gradingBusy,
    getTemplates: () => state.templates,
    maybeScheduleAutoNext: autoNext.maybeScheduleAutoNext,
  },
});

const templatesWiring = createTemplatesWiring(sharedDeps);

const navigation = createWorkspaces(sharedDeps);
const appShell = createShell({
  getElement: $,
  doc: document,
  win: window,
  groups: createShellGroups(sharedDeps),
  boot: createAppBoot(sharedDeps),
  onCleanup: [
    () => autoNext.cancelAutoNext({ silent: true }),
    () => gradingPipeline.runSession.invalidateActiveRuns(),
    () => queueWorkbench.exportController.close(),
    () => scoreOverlay.closePopover(),
    () => queueController.stopWatch(),
  ],
});

function init() {
  return appShell.init();
}

function dispose() {
  return appShell.dispose();
}

init();

export { appShell, init, dispose };
