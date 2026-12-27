import { createBindingCollector, handleShellKeydown } from "../shell.js";
import { normalizeAutoNextDelaySec } from "../auto-switch.js";
import { bindPaperBatch } from "./paper-batch-panel.js";
import { bindWorkbenchControls } from "./workbench-controls.js";
import { bindReviewDesk } from "./review-desk.js";

export function createShellGroups(deps) {
  const {
    analyzeActivePaper,
    autoSwitch,
    cancelAutoNext,
    configClient,
    exportController,
    getActiveQueueFiles,
    getGradingController,
    getQueueController,
    getTemplatesController,
    goNextPaper,
    gradeCurrentPaper,
    gradingSession,
    handleBeforeUnloadBeacon,
    inlineEditor,
    loadLocalPaperFiles,
    loadSamplePaper,
    navigateQueueByOffset,
    openFolderByPath,
    paperView,
    persistScannerAutoNextPatch,
    pickFolderViaDialog,
    refreshFolderFiles,
    renderFolderQueue,
    renderPaperMetaStrip,
    renderSettingsForm,
    runGradingOnQuestions,
    runSession,
    scoreOverlay,
    setStageMode,
    setStatus,
    settingsController,
    state,
    navigation,
    syncAutoNextControlsUi,
    syncDetailPaneUi,
    updateAppStatusBadge,
  } = deps;
  const $ = deps.getElement;

  function buildShellGroups() {
    return [
      {
        name: "navigation",
        bind: ({ win, doc }) => navigation.bind(win, doc),
      },
      {
        name: "workbench-controls",
        bind: ({ win }) => bindWorkbenchControls(deps, win),
      },
      {
        name: "review-desk",
        bind: ({ win }) => bindReviewDesk(deps, win),
      },
      {
        name: "paper-ink",
        bind: () => deps.paperInk?.bind(),
      },
      {
        name: "queue-templates-select",
        bind: () => {
          const c = createBindingCollector();
          c.on($("activeTemplateSelect"), "change", async () => {
            const id = $("activeTemplateSelect").value;
            try {
              await deps.firstPaper.saveSelection({ activeTemplateId: id });
            } catch (err) {
              setStatus("保存模板选择失败，请重新核对。" + err.message, "error");
            }
            renderPaperMetaStrip();
            if (id === "__auto_match__" && state.paperCanvas)
              analyzeActivePaper();
            renderFolderQueue();
            updateAppStatusBadge();
          });
          const persistAutoMatchSettings = async (patch) => {
            try {
              await deps.firstPaper.saveSelection({ scanner: patch });
            } catch (err) {
              setStatus("扫描设置未保存，已恢复原设置。" + err.message, "error");
            }
            renderPaperMetaStrip();
            if (state.paperCanvas) analyzeActivePaper();
            renderFolderQueue();
          };
          c.on($("scanFirstSide"), "change", () =>
            persistAutoMatchSettings({ firstSide: $("scanFirstSide").value }),
          );
          c.on($("autoFrontTplSelect"), "change", () => {
            persistAutoMatchSettings({
              frontTemplateId: $("autoFrontTplSelect").value,
            }).catch((err) => setStatus(err.message, "error"));
          });
          c.on($("autoBackTplSelect"), "change", () => {
            persistAutoMatchSettings({
              backTemplateId: $("autoBackTplSelect").value,
            }).catch((err) => setStatus(err.message, "error"));
          });
          c.on($("queueViewSwitch"), "click", (e) => {
            const btn = e.target.closest?.("[data-qview]");
            if (!btn) return;
            getQueueController().setViewMode(
              btn.dataset.qview === "flat" ? "flat" : "grouped",
              { persist: true },
            );
          });
          return () => c.dispose();
        },
      },
      {
        name: "folder-queue-controls",
        bind: () => {
          const c = createBindingCollector();
          c.on($("btnPickFolder"), "click", () =>
            pickFolderViaDialog({ autoOpenFirst: true }),
          );
          c.on($("btnEmptyPickFolder"), "click", () =>
            pickFolderViaDialog({ autoOpenFirst: true }),
          );
          c.on($("btnEmptyOpenPath"), "click", () =>
            openFolderByPath($("emptyFolderPathInput").value, {
              autoOpenFirst: true,
            }),
          );
          c.on($("emptyFolderPathInput"), "keydown", (e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              openFolderByPath($("emptyFolderPathInput").value, {
                autoOpenFirst: true,
              });
            }
          });
          c.on($("btnEmptyImportFile"), "click", () =>
            $("inputPaperFile")?.click(),
          );
          c.on($("btnEmptySample"), "click", () => loadSamplePaper());
          c.on($("btnLoadSample"), "click", () => loadSamplePaper());
          c.on($("btnRefreshFolder"), "click", () =>
            refreshFolderFiles({ silent: false, autoOpenFirst: false }),
          );
          const toggleQueuePane = () => getQueueController().toggleCollapsed();
          c.on($("btnToggleQueuePane"), "click", toggleQueuePane);
          c.on($("btnToggleQueuePaneGraded"), "click", toggleQueuePane);
          c.on($("queueFilterBar"), "click", (e) => {
            const btn = e.target.closest?.("[data-qfilter]");
            if (!btn) return;
            getQueueController().setFilter(btn.dataset.qfilter);
          });
          c.on($("chkAutoGradeOnOpen"), "change", async () => {
            const autoGradeOnOpen = Boolean($("chkAutoGradeOnOpen").checked);
            await configClient.patch({ scanner: { autoGradeOnOpen } });
            renderSettingsForm();
          });
          c.on($("btnPrevPaper"), "click", () => navigateQueueByOffset(-1));
          c.on($("btnNextPaperPreview"), "click", () =>
            navigateQueueByOffset(1),
          );
          c.on($("btnGradedPrev"), "click", () => navigateQueueByOffset(-1));
          c.on($("inputPaperFile"), "change", (e) => {
            loadLocalPaperFiles(e.target.files);
            e.target.value = "";
          });
          const stage = $("paperStage");
          c.on(stage, "dragover", (e) => {
            e.preventDefault();
            if (e.dataTransfer?.types.includes("Files"))
              stage.classList.add("dragging");
          });
          c.on(stage, "dragleave", (e) => {
            if (!stage.contains(e.relatedTarget))
              stage.classList.remove("dragging");
          });
          c.on(stage, "drop", (e) => {
            e.preventDefault();
            stage.classList.remove("dragging");
            if (e.dataTransfer?.files?.length)
              loadLocalPaperFiles(e.dataTransfer.files);
          });
          return () => c.dispose();
        },
      },
      {
        name: "auto-next-controls",
        bind: () => {
          const c = createBindingCollector();
          c.on($("chkAutoNextAfterGrade"), "change", () => {
            persistScannerAutoNextPatch(
              {
                autoNextAfterGrade: Boolean($("chkAutoNextAfterGrade").checked),
              },
              { announce: true },
            );
          });
          c.on($("selAutoNextDelay"), "change", () => {
            persistScannerAutoNextPatch({
              autoNextDelaySec: normalizeAutoNextDelaySec(
                $("selAutoNextDelay").value,
              ),
            });
          });
          c.on($("btnToggleAutoNextPill"), "click", () => {
            persistScannerAutoNextPatch(
              {
                autoNextAfterGrade: !state.config?.scanner?.autoNextAfterGrade,
              },
              { announce: true },
            );
          });
          c.on($("btnCancelAutoNext"), "click", () => {
            if (autoSwitch.isActive()) {
              cancelAutoNext({
                reason:
                  "已取消本张自动切换，可继续核分（按 Space 进入下一份）。",
              });
              return;
            }
            if (state.gradingBusy) {
              state.autoNextSuppressedForRun = true;
              syncAutoNextControlsUi();
              setStatus(
                "已设为批完后停留在本页，当前试卷评分将继续完成。",
                "info",
              );
            }
          });
          for (const inspectElId of ["scoreDetailList", "scoreOverlayLayer"]) {
            c.on($(inspectElId), "pointerdown", () => {
              if (autoSwitch.isActive()) {
                cancelAutoNext({
                  reason:
                    "检测到正在核对本张打分详情，已取消自动切换（按 Space 进入下一份）。",
                });
              }
            });
          }
          return () => c.dispose();
        },
      },
      {
        name: "grading-stage-controls",
        bind: () => {
          const c = createBindingCollector();
          c.on($("btnRotatePaper"), "click", async () => {
            if (!state.rawBitmap) return;
            runSession.invalidateActiveRuns();
            paperView.rotateBy(90);
            if (state.activeSourceKind === "folder") {
              await configClient.patch({
                scanner: { rotation: state.paperRotation },
              });
              renderSettingsForm();
            }
            analyzeActivePaper();
            setStatus(`已旋转原图至 ${state.paperRotation}° 并重新识别`, "ok");
          });
          c.on($("btnStartGrading"), "click", () => gradeCurrentPaper());
          c.on($("btnToggleDetailPane"), "click", () => {
            state.detailPaneCollapsed = !state.detailPaneCollapsed;
            syncDetailPaneUi();
          });
          c.on($("btnToggleDetailDensity"), "click", () => {
            const nextCompact = !scoreOverlay.compact;
            scoreOverlay.setCompact(nextCompact);
            $("btnToggleDetailDensity").textContent = nextCompact
              ? "详细展开"
              : "紧凑视图";
          });
          c.on($("btnCloseCropDialog"), "click", () =>
            $("cropPreviewDialog")?.close(),
          );
          c.on($("cropZoomSelect"), "change", () => {
            const z = Number($("cropZoomSelect").value) || 1;
            $("cropDialogImg").style.width = `${z * 100}%`;
          });
          c.on($("cropPreviewDialog"), "click", (e) => {
            if (e.target === $("cropPreviewDialog"))
              $("cropPreviewDialog").close();
          });
          c.on($("btnNextPaper"), "click", () => goNextPaper());
          c.on($("btnRegradePaper"), "click", async () => {
            if (!state.paperCanvas) return;
            cancelAutoNext({ silent: true });
            await gradeCurrentPaper({ replace: true });
          });
          c.on($("btnAdjustBoxes"), "click", () => {
            inlineEditor.setQuestions(gradingSession.getQuestions());
            setStageMode("inline-edit");
          });
          c.on($("btnInlineCancel"), "click", () => setStageMode("graded"));
          c.on($("btnInlineRegrade"), "click", async () => {
            const updated = inlineEditor.questions.map((q) => ({ ...q }));
            setStageMode("graded");
            await runGradingOnQuestions(updated);
          });
          c.on($("btnInlineSaveTpl"), "click", () =>
            getTemplatesController().saveInlineTemplate(),
          );
          c.on($("btnAiRedetect"), "click", () =>
            getGradingController().aiRedetect(),
          );
          return () => c.dispose();
        },
      },
      {
        name: "batch-grading",
        bind: () => {
          const c = createBindingCollector();
          c.add(bindPaperBatch(deps));
          c.on($("btnCheckFirstPaper"), "click", () => deps.firstPaper.ensure({ force: true }));
          c.add(() => deps.firstPaper?.cancel());
          return () => c.dispose();
        },
      },
      {
        name: "keyboard-shortcuts",
        bind: ({ doc }) => {
          const c = createBindingCollector();
          c.on(doc, "keydown", (e) => {
            handleShellKeydown(e, {
              view: state.view,
              stageMode: state.stageMode,
              hasPaperCanvas: Boolean(state.paperCanvas),
              queueLength: getActiveQueueFiles().length,
              dialogsOpen: Boolean(
                $("cropPreviewDialog")?.open || $("exportScoreDialog")?.open ||
                $("reviewDeskDialog")?.open ||
                $("paperBatchDialog")?.open || $("firstPaperDialog")?.open,
              ),
              activeElementTag: doc.activeElement?.tagName,
              targetTag: e.target?.tagName,
              onGradeCurrent: () => gradeCurrentPaper(),
              onNextPaper: () => goNextPaper(),
              onNavigate: (d) => navigateQueueByOffset(d),
              onCancelAutoNext: (opts) => cancelAutoNext(opts),
              onClosePopover: () => scoreOverlay.closePopover(),
              onExitInlineEdit: () => setStageMode("graded"),
            });
          });
          return () => c.dispose();
        },
      },
      {
        name: "window-lifecycle",
        bind: ({ win }) => {
          const c = createBindingCollector();
          c.on(win, "beforeunload", handleBeforeUnloadBeacon);
          return () => c.dispose();
        },
      },
      {
        name: "overlay-global-listeners",
        bind: () => {
          scoreOverlay.bindGlobalListeners();
          return () => scoreOverlay.disposeGlobalListeners();
        },
      },
      {
        name: "export-dialog-events",
        bind: () => {
          const binding = exportController.bindEvents({ getElement: $ });
          return () => binding.dispose();
        },
      },
      {
        name: "templates-events",
        bind: () => {
          const binding = getTemplatesController().bindEvents({
            getElement: $,
          });
          return () => binding.dispose();
        },
      },
      {
        name: "settings-events",
        bind: () => {
          const binding = settingsController.bindEvents({ getElement: $ });
          return () => binding.dispose();
        },
      },
      {
        name: "folder-watch-lifecycle",
        bind: () => () => getQueueController().stopWatch(),
      },
    ];
  }

  return buildShellGroups();
}
