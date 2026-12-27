import { createRunSession } from '../grading/run-session.js';
import { readGradeStream } from '../grading/grade-stream.js';
import { createCommitCoordinator } from '../grading/commit.js';
import { saveSingleTrial } from '../grading/trial-record.js';
import { previewSingleTrial } from '../overlay/single-trial.js';

export function createGradingPipeline(deps) {
  const {
    apiJson,
    buildCacheKey,
    cancelAutoNext,
    getActiveFolderKey,
    getActiveTemplate,
    getActiveTemplateKey,
    getGradingController,
    getQueueController,
    getScanMetaForFile,
    gradingSession,
    hydrateFolderPersistentState,
    inferTemplateSide,
    queueController,
    recordWriter,
    renderFolderQueue,
    restoreCachedGrading,
    saveCurrentGradedSnapshotToCache,
    scoreOverlay,
    setStageMode,
    setStatus,
    state,
    syncAutoNextControlsUi,
    updatePreviewUi,
    updateTotalsBar,
  } = deps;
  const $ = deps.getElement;

  async function fetchGradePaperStream({ body, signal, onEvent }) {
    const res = await fetch('/api/grade/paper', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    const out = await readGradeStream(res, { signal, onEvent });
    return {
      completeEvent: out.ok ? out.completeEvent : null,
      streamError: !out.ok,
      reason: out.reason,
      status: out.status,
      errorMessage: out.errorMessage || '',
      errorCode: out.errorCode,
    };
  }

  const runSession = createRunSession({
    getPageContext: () => {
      const tpl = getActiveTemplate();
      const meta =
        state.activeScanMeta || getScanMetaForFile(state.activeFileName);
      return {
        pageToken: getQueueController().makePageToken(),
        singleModel: state.config?.executionPlan?.paper?.strategy === 'single-model',
        canTrial: state.view === 'grade' && state.stageMode === 'graded' &&
          !state.gradingBusy && !gradingSession.getActiveRun(),
        folderKey: getActiveFolderKey(),
        sourceKind: state.activeSourceKind,
        fileKey: state.activeFileKey,
        fileName: state.activeFileName,
        mtimeMs: state.activeFileMtime,
        templateChoice: getActiveTemplateKey(),
        templateId: tpl?.id || state.activeScanMeta?.matchedTemplateId || '',
        templateName: tpl?.name || 'AI 自动切分试卷',
        pageSide: meta?.matchedSide || inferTemplateSide(tpl) || '',
        pairing: meta?.pairing,
        rotation: state.paperRotation,
        padding: Number(state.config?.scanner?.cropPadding ?? 0.012),
        paperCanvas: state.paperCanvas,
      };
    },
    isPageTokenCurrent: (token) =>
      getQueueController().isPageTokenCurrent(token),
    getActiveGradeAbort: () => state.gradeAbort,
    postQuestion: (body, { signal } = {}) =>
      apiJson('/api/grade/question', {
        method: 'POST',
        body: JSON.stringify(body),
        signal,
      }),
    postGradePaper: ({ body, signal, onEvent }) =>
      fetchGradePaperStream({ body, signal, onEvent }),
    getExpectedConfigVersion: () => state.config?.configVersion || '',
    hooks: {
      ownsItem: (item) => gradingSession.getRows().includes(item),
      clearManualScore: (id) => gradingSession.clearManualScore(id),
      hasCropImage: (item) => item.cropPng || item.image || '',
      updateStage: (id, text, stage) =>
        scoreOverlay.updateStage(id, text, stage),
      setResult: (id, result) => scoreOverlay.setResult(id, result),
      updateTotalsBar: () => updateTotalsBar(),
      saveSnapshot: () => saveCurrentGradedSnapshotToCache(),
      previewSingleTrial,
      saveSingleTrial: async (args) => {
        const record = await saveSingleTrial({
          ...args, rows: gradingSession.getRows(), writer: recordWriter, apiJson,
        });
        if (record && args.isCurrent()) state.gradeRecords[record.fileName] = record;
      },
      cacheSavedTrial: () => saveCurrentGradedSnapshotToCache({ persist: false, syncMemoryRecord: false }),
      setStatus: (message, kind) => setStatus(message, kind),
      setProgressPill: (text) => {
        $('gradeProgressPill').textContent = text;
      },
      setLatencySummary: (text) => {
        $('latencySummary').textContent = text;
      },
      cancelAutoNext: (opts) => cancelAutoNext(opts),
      setBusy: (busy, run) => {
        state.gradingBusy = busy;
        if (busy) {
          state.gradeAbort = run.abort;
          setStageMode('graded');
        } else if (state.gradeAbort === run.abort) {
          state.gradeAbort = null;
        }
        renderFolderQueue();
        updatePreviewUi();
        syncAutoNextControlsUi();
      },
      prepareWholeItems: (run, questions) =>
        getGradingController().prepareWholeItems(run, questions),
      onStreamEvent: (ev) => getGradingController().handleStreamEvent(ev),
      onStreamError: (message, run, { reason } = {}) => {
        setStatus(message, 'error');
        $('gradeProgressPill').textContent = '评分中断';
        // Server may have already persisted; query current record once without re-calling model.
        if (
          run &&
          reason !== 'aborted' &&
          getQueueController().isPageTokenCurrent(run.pageToken)
        ) {
          if (run.failureCode === 'GRADE_RECORD_CHANGED') {
            const prefix = buildCacheKey(run.sourceKind, run.fileName, run.mtimeMs, '');
            for (const key of state.gradedCache.keys()) {
              if (key.startsWith(prefix)) state.gradedCache.delete(key);
            }
            delete state.gradeRecords[run.fileName];
          }
          hydrateFolderPersistentState(run.folderKey).catch(() => {});
        }
      },
      onSingleFailure: (item, prevResult, err, opts) =>
        getGradingController().handleSingleFailure(item, prevResult, err, opts),
      onWholeComplete: (run, completeEvent, opts) =>
        getGradingController().handleWholeComplete(run, completeEvent, opts),
      onWholeFailed: (run, opts) =>
        getGradingController().handleWholeFailed(run, opts),
    },
  });

  const commitCoordinator = createCommitCoordinator({
    writer: recordWriter,
    getContextIdentity: () => {
      const tpl = getActiveTemplate();
      const meta =
        state.activeScanMeta || getScanMetaForFile(state.activeFileName);
      return {
        folderKey: getActiveFolderKey(),
        sourceKind: state.activeSourceKind,
        fileKey: state.activeFileKey,
        fileName: state.activeFileName,
        mtimeMs: state.activeFileMtime,
        templateChoice: getActiveTemplateKey(),
        templateId: tpl?.id || '',
        templateName: tpl?.name || 'AI 自动切分试卷',
        pageSide: meta?.matchedSide || inferTemplateSide(tpl) || '',
        pageToken: queueController.makePageToken(),
        rotation: state.paperRotation,
      };
    },
    isPageTokenCurrent: (token) => queueController.isPageTokenCurrent(token),
    getCommitted: () => {
      const key = buildCacheKey(
        state.activeSourceKind,
        state.activeFileName,
        state.activeFileMtime,
        getActiveTemplateKey(),
      );
      const memCache = state.gradedCache.get(key) || null;
      const rec = state.gradeRecords[state.activeFileName] || null;
      return {
        cacheEntry:
          memCache ||
          (rec
            ? {
                fromPersistedRecord: true,
                record: rec,
                templateName: rec.templateName || '已存记录',
                totalMs: rec.totalMs || null,
              }
            : null),
        record: rec,
      };
    },
    fetchServerRecord: async (folderKey, fileName) => {
      const res = await apiJson(
        '/api/folder/records?folderKey=' + encodeURIComponent(folderKey),
      );
      return res?.records?.[fileName] || null;
    },
    fetchRegradeSnapshot: (folderKey, fileName) =>
      apiJson('/api/folder/records?' + new URLSearchParams({ folderKey, fileName })),
    hooks: {
      confirmManualOverwrite: (count) =>
        typeof window?.confirm === 'function'
          ? window.confirm(
              `本张试卷有 ${count} 道题包含人工改分。重评成功后将以新成绩替换这些人工分（若重评失败，旧成绩与人工分会原样保留）。是否继续重评？`,
            )
          : true,
      setCacheEntry: (key, entry) => {
        getGradingController().storeCacheEntry(key, entry);
      },
      setMemoryRecord: (folderKey, fileName, record) => {
        if (getActiveFolderKey() === folderKey)
          state.gradeRecords[fileName] = record;
      },
      buildCacheKey: (run) =>
        `${run.folderKey}:${run.sourceKind}:${run.fileName}:${run.mtimeMs || 0}:${run.templateChoice || run.templateId}`,
      restoreSnapshot: (entry) => {
        // Read-only restore: never calls onOverrideScore or enqueues writer
        restoreCachedGrading(entry);
      },
      restorePreviewMode: () => {
        setStageMode('preview');
        updatePreviewUi();
      },
      setStatus: (message, kind) => setStatus(message, kind),
      onDirtyChange: () => {
        renderFolderQueue();
      },
    },
  });

  return { runSession, commitCoordinator, fetchGradePaperStream };
}
