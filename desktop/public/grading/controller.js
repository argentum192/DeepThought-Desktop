// Grading business controller combining A03 queue/session, A04 run-session, A05 stream,
// A07 commit coordination and A08 auto-next scheduling over the shared grading/session.

import { buildGradeRecordFromOverlay as buildRecordFromSnapshot, matchTemplateQuestions } from './record-codec.js';
import { exportLayoutJpeg as defaultExportLayoutJpeg } from '../queue/paper-view.js';
import { formatBaseStatus } from './auto-next.js';
import {
  DEFAULT_MAX_IMAGE_CACHE_PAGES,
  materializeCacheEntryImages,
  enforceImageCacheBudget,
} from './cache-policy.js';

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

export function createGradingController(deps = {}) {
  const {
    session,
    overlay,
    writer,
    runSession = null,
    commitCoordinator = null,
    queueSession = null,
    queueController = null,
    paperView = null,
    getPageSnapshot,
    getTemplate,
    getActiveTemplateKey,
    getActiveScanMeta = () => null,
    getScanMetaForFile = () => null,
    inferTemplateSide = (tpl) => tpl?.pageSide || '',
    isAutoMatchSelected = () => false,
    analyzeActivePaper = () => {},
    buildCacheKey,
    setCacheEntry = () => {},
    getCacheEntry = () => null,
    getCropPadding = () => 0.012,
    setMemoryRecord = () => {},
    cropQuestion = (box, opts) => paperView?.cropQuestion(box, opts) || '',
    postJson = null,
    exportLayoutJpeg = defaultExportLayoutJpeg,
    hooks = {},
  } = deps;

  if (!session || !overlay || !writer) {
    throw new Error('createGradingController requires session, overlay and writer');
  }

  let manualRevision = 0;
  const imageLru = new Map(); // cacheKey -> true (insertion ordered oldest -> newest)

  function snapshotIdentity() {
    return getPageSnapshot();
  }

  function getDefaultPostJson() {
    if (postJson) return postJson;
    return (url, body, opts = {}) =>
      import('../shared/http.js').then(({ apiJson }) =>
        apiJson(url, { method: 'POST', body: JSON.stringify(body), signal: opts.signal }),
      );
  }

  // Manual edits belong to the displayed result. The selector may have been
  // cleared on a fresh import, or changed in preparation for the next scan.
  function displayedTemplate(fileName) {
    const meta = overlay.paperMeta;
    if (meta?.sourceFile === fileName && meta.templateId !== undefined) {
      return { id: meta.templateId, name: meta.templateName, pageSide: meta.pageSide };
    }
    return getTemplate();
  }

  function buildGradeRecord() {
    const snap = snapshotIdentity();
    const rows = session.getRows();
    if (!snap.activeFileName || snap.sourceKind === 'none' || !rows.length) return null;
    const tpl = displayedTemplate(snap.activeFileName);
    const meta = getActiveScanMeta() || getScanMetaForFile(snap.activeFileName);
    return buildRecordFromSnapshot({
      fileName: snap.activeFileName,
      sourceKind: snap.sourceKind,
      mtimeMs: snap.activeFileMtime || 0,
      pageSide: tpl?.pageSide || meta?.matchedSide || inferTemplateSide(tpl) || '',
      template: tpl,
      matchedTemplateId: tpl?.id ?? meta?.matchedTemplateId ?? '',
      paperMeta: overlay.paperMeta,
      items: rows,
    });
  }

  function persistCurrentGradeRecord({ immediate = false } = {}) {
    const record = buildGradeRecord();
    if (!record) return null;
    const frozenRecord = deepFreeze(structuredClone(record));
    setMemoryRecord(record.fileName, { ...frozenRecord, updatedAt: new Date().toISOString() });
    writer.enqueue(snapshotIdentity().folderKey, frozenRecord);
    session.setCommitState?.('pending_write');
    if (immediate) writer.flush().catch(() => {});
    return frozenRecord;
  }

  function saveSnapshotToCache({ persist = true, syncMemoryRecord = true } = {}) {
    if (commitCoordinator?.isUncommittedDraftActive()) return;
    const snap = snapshotIdentity();
    if (!snap.activeFileName || snap.sourceKind === 'none') return;
    const sourceItems = session.getSourceItems();
    if (!sourceItems.length) return;
    const tpl = displayedTemplate(snap.activeFileName);
    const cacheKey = buildCacheKey(snap.sourceKind, snap.activeFileName, snap.activeFileMtime);
    const resultsById = {};
    const manualScoresById = {};
    for (const item of session.getRows()) {
      if (item.result) resultsById[item.id] = item.result;
      if (Number.isFinite(item.manualScore)) manualScoresById[item.id] = item.manualScore;
    }
    const totals = session.computeTotals();
    storeCacheEntry(cacheKey, {
      name: snap.activeFileName,
      mtimeMs: snap.activeFileMtime,
      templateId: tpl?.id || '',
      pageSide: tpl?.pageSide,
      templateName: tpl?.name || 'AI 自动切分试卷',
      questions: session.getQuestions().map((q) => ({ ...q, box: q.box ? { ...q.box } : q.box })),
      items: sourceItems,
      resultsById,
      manualScoresById,
      totals,
      totalMs: overlay.paperMeta?.totalMs || null,
    });
    if (persist) {
      persistCurrentGradeRecord();
    } else if (syncMemoryRecord) {
      const record = buildGradeRecord();
      if (record) setMemoryRecord(record.fileName, { ...record, updatedAt: new Date().toISOString() });
    }
    hooks.renderFolderQueue?.();
    hooks.updateAppStatusBadge?.();
  }

  function prepareWholeItems(run, questions) {
    const items = questions.map((q) => ({
      questionDef: q,
      image: cropQuestion(q.box, { padding: run.padding, canvas: run.paperCanvas }),
    }));
    if (run.templateChoice === getActiveTemplateKey()) {
      // ScoreOverlay delegates to session; session is the single source for current items/questions.
      overlay.setQuestions(items);
      overlay.setPaperMeta({
        templateId: run.templateId || '',
        pageSide: run.pageSide,
        templateName: run.templateName,
        sourceFile: `${run.fileName || ''}`,
        paperIndex: snapshotIdentity().paperIndex,
        totalMs: null,
      });
      hooks.updateTotalsBar?.();
    }
    hooks.renderFolderQueue?.();
    return items;
  }

  function handleStreamEvent(ev) {
    if (!ev) return;
    if (ev.type === 'question_start' || ev.type === 'question_stage' || ev.type === 'question_done') {
      session.applyEvent?.(ev);
      overlay.render();
      if (ev.type === 'question_done') hooks.updateTotalsBar?.();
    } else if (ev.type === 'error') {
      session.applyEvent?.(ev);
      hooks.setStatus?.(ev.error || '评卷出错', 'error');
    }
  }

  function handleSingleFailure(item, prevResult, err, { forceReview = false } = {}) {
    if (prevResult) {
      overlay.setResult(item.id, prevResult);
    } else {
      overlay.setResult(item.id, {
        id: item.id,
        question: item.questionDef.question,
        title: item.questionDef.title || '',
        maxScore: Number(item.questionDef.maxScore),
        scoreStep: Number(item.questionDef.scoreStep || 1),
        score: null,
        status: 'error',
        shortReason: err.message.slice(0, 24),
        fullReason: err.message,
        transcription: '',
        route: 'error',
        resolution: err.message,
        elapsedMs: 0,
      });
    }
    hooks.updateTotalsBar?.();
    hooks.setStatus?.(`${forceReview ? '复核详解' : '重评'}失败：${err.message}`, 'error');
  }

  async function handleWholeComplete(run, completeEvent, { viewMatches = true } = {}) {
    const commitOutcome = await commitCoordinator.handleWholeRunComplete(run, completeEvent, {
      viewMatches,
    });
    if (session.getActiveRun?.()?.runSeq === run.runSeq) {
      session.setActiveRun?.(null);
      session.setCommitState?.(commitOutcome?.dirty ? 'dirty' : 'committed');
    }
    hooks.renderFolderQueue?.();
    hooks.updateAppStatusBadge?.();
    if (commitOutcome?.committed) hooks.onWholeCommitted?.(run);
    if (viewMatches) {
      overlay.setPaperMeta({ totalMs: completeEvent.summary?.totalMs || null });
      hooks.updateTotalsBar?.();
      const totals = session.computeTotals();
      const sec = completeEvent.summary?.totalMs ? (completeEvent.summary.totalMs / 1000).toFixed(1) : '—';
      hooks.setLatencySummary?.(`整卷耗时 ${sec}s`);
      if (!commitOutcome?.dirty) {
        if (totals.unresolved > 0) {
          hooks.setStatus?.(
            `${formatBaseStatus(totals)}可在右侧查看依据并定分。`,
            'info',
          );
        } else {
          hooks.setStatus?.(
            `${formatBaseStatus(totals)}按 Space 进入下一份。`,
            'ok',
          );
        }
      }
    }
    if (!commitOutcome?.dirty && (!queueSession || queueSession.isPageTokenCurrent(run.pageToken))) {
      await hooks.maybeScheduleAutoNext?.(completeEvent, run.pageToken.fileKey, {
        pageToken: run.pageToken,
        completionId: `run-${run.runSeq}`,
      });
    }
  }

  async function handleWholeFailed(run, { reason } = {}) {
    await commitCoordinator.handleWholeRunFailed(run, { reason });
    if (session.getActiveRun?.()?.runSeq === run.runSeq) {
      session.setActiveRun?.(null);
      session.setCommitState?.('failed');
    }
    hooks.renderFolderQueue?.();
    hooks.updateAppStatusBadge?.();
  }

  function overrideScore(id, manualScore) {
    session.override?.(id, manualScore);
    manualRevision += 1;
    runSession?.notifyManualOverride(id);
    hooks.cancelAutoNext?.({ reason: '已手动改分，取消本张自动切换（按 Space 进入下一份）。' });
    hooks.updateTotalsBar?.();
    const draftResult = commitCoordinator
      ? commitCoordinator.handleManualOverride(id, manualScore)
      : { draft: false };
    if (!draftResult.draft) saveSnapshotToCache();
    return draftResult;
  }

  function regradeQuestion(item, { forceReview = false } = {}) {
    hooks.cancelAutoNext?.({ silent: true });
    return runSession.regradeQuestion(item, { forceReview });
  }

  async function startProtectedWholeRun(prepareQuestions, { replace = false } = {}) {
    const prep = await commitCoordinator.prepareRegrade();
    if (!prep.ok) {
      if (prep.reason === 'cancelled') hooks.setStatus?.('已取消重评，原成绩与人工分保持不变。', 'info');
      return { started: false, ok: false, reason: prep.reason };
    }
    return runSession.startWholePaper({
      replace,
      onRunCreated: (run) => {
        session.setActiveRun?.({ runSeq: run.runSeq, fileKey: run.fileKey, templateChoice: run.templateChoice });
        session.setCommitState?.('grading');
        commitCoordinator.bindRunDraft(run, prep.draft);
      },
      prepareQuestions,
    });
  }

  function getActiveTemplateFromState() {
    return getTemplate();
  }

  async function gradeCurrentPaper(options = {}) {
    const replace = options?.replace === true;
    const snap = snapshotIdentity();
    const canvas = hooks.getPaperCanvas?.() || paperView?.getPaperCanvas();
    if (runSession.getActiveWholeRun()) return { started: false, ok: false, reason: 'busy' };
    if (hooks.isGradingBusy?.() || runSession.getActiveWholeRun()) {
      return { started: false, ok: false, reason: 'busy' };
    }
    if (!canvas || !canvas.width) {
      hooks.setStatus?.('请先打开扫描文件夹或导入一张高清试卷图片。', 'error');
      return { started: false, ok: false, reason: 'no_canvas' };
    }

    if (isAutoMatchSelected()) {
      if (!getActiveTemplateFromState()) analyzeActivePaper();
      if (!getActiveTemplateFromState()) {
        hooks.setStatus?.('自动套用模板尚未就绪：请先在上方选择正面/背面模板。', 'error');
        return { started: false, ok: false, reason: 'no_template' };
      }
    }
    const tplAtStart = getTemplate();
    void snap;

    return startProtectedWholeRun(
      async (run) => {
        if (options?.previewQuestions?.length) return options.previewQuestions;
        if (tplAtStart && tplAtStart.questions?.length > 0) {
          return tplAtStart.questions.map((q) => ({ ...q, box: { ...q.box } }));
        }
        hooks.setStatus?.('正在用视觉模型自动识别整卷题目区域…', 'busy');
        hooks.setProgressPill?.('AI 识别题目中…');
        try {
          const fullImg = exportLayoutJpeg(run.paperCanvas, { quality: 0.9 });
          const detected = await getDefaultPostJson()('/api/layout/detect', {
            image: fullImg,
            ...(run.expectedConfigVersion ? { expectedConfigVersion: run.expectedConfigVersion } : {}),
          }, { signal: run.abort.signal });
          if (!runSession.isRunCurrent(run)) return null;
          const questions = detected.questions || [];
          if (questions.length) {
            hooks.setStatus?.(`AI 自动切分出 ${questions.length} 道题，开始并行评分…`, 'busy');
          }
          return questions;
        } catch (err) {
          if (run.abort.signal.aborted || !runSession.isRunCurrent(run)) return null;
          hooks.setStatus?.(`AI 自动切分失败：${err.message}`, 'error');
          hooks.setProgressPill?.('切分失败');
          err.alreadyReported = true;
          throw err;
        }
      },
      { replace },
    );
  }

  async function runGradingOnQuestions(questions) {
    const canvas = hooks.getPaperCanvas?.() || paperView?.getPaperCanvas();
    if (!canvas || !questions?.length) return;
    const captured = questions.map((q) => ({ ...q, box: q.box ? { ...q.box } : q.box }));
    return startProtectedWholeRun(async () => captured, { replace: true });
  }

  async function aiRedetect() {
    const canvas = hooks.getPaperCanvas?.() || paperView?.getPaperCanvas();
    if (!canvas) return { started: false, ok: false, reason: 'no_canvas' };
    hooks.cancelAutoNext?.({ silent: true });
    const templates = hooks.getTemplates?.() || [];
    const hintAtStart =
      templates.find((t) => t.id === runSession.getActiveWholeRun()?.templateId)?.questions ||
      getTemplate()?.questions ||
      session.getQuestions();
    const capturedCanvas = canvas;
    hooks.setStatus?.('正在用视觉模型重新定位本页各题区域…', 'busy');
    return startProtectedWholeRun(
      async (run) => {
        try {
          const fullImg = exportLayoutJpeg(capturedCanvas, { quality: 0.9 });
          const active = templates.find((t) => t.id === run.templateId) || getTemplate();
          const baseList = active?.questions || hintAtStart;
          const detected = await getDefaultPostJson()(
            '/api/layout/detect',
            {
              image: fullImg, hintQuestions: baseList,
              ...(run.expectedConfigVersion ? { expectedConfigVersion: run.expectedConfigVersion } : {}),
            },
            { signal: run.abort.signal },
          );
          if (!runSession.isRunCurrent(run)) return null;
          if (!detected.questions?.length) {
            hooks.setStatus?.('AI 未检测到有效题目框', 'error');
            const err = new Error('AI 未检测到有效题目框');
            err.alreadyReported = true;
            throw err;
          }
          const matches = matchTemplateQuestions(detected.questions, baseList, { byPosition: true });
          return detected.questions.map((dq, i) => matches[i] ? { ...matches[i], box: dq.box } : dq);
        } catch (err) {
          if (run.abort.signal.aborted || !runSession.isRunCurrent(run)) return null;
          if (!err.alreadyReported) {
            hooks.setStatus?.(`AI 重找题目失败：${err.message}`, 'error');
            err.alreadyReported = true;
          }
          throw err;
        }
      },
      { replace: true },
    );
  }

  function nextPaper() {
    return queueController?.nextPaper();
  }

  function isCacheEntryProtected(key, entry) {
    if (!entry) return true;
    const entrySourceKind = entry.sourceKind || snapshotIdentity().sourceKind;
    // Local imports / samples may not be reloadable from a disk path: keep their images (unit-tested).
    if (entrySourceKind !== 'folder') return true;
    // Keep current page images hot; only image strings are ever stripped elsewhere — scores, manual
    // scores and writer's own frozen records are never evicted or modified by image budget enforcement.
    const snap = snapshotIdentity();
    if (entry.name === snap.activeFileName && Number(entry.mtimeMs || 0) === Number(snap.activeFileMtime || 0)) {
      return true;
    }
    return false;
  }

  function enforceCurrentImageBudget() {
    if (commitCoordinator?.isUncommittedDraftActive?.()) {
      return { evictedKeys: [], skipped: 'uncommitted_draft' };
    }
    const recentFirstKeys = [...imageLru.keys()].reverse();
    return enforceImageCacheBudget({
      recentFirstKeys,
      getEntry: (k) => getCacheEntry(k),
      keepCount: DEFAULT_MAX_IMAGE_CACHE_PAGES,
      canEvict: (k, entry) => !isCacheEntryProtected(k, entry),
      replaceEntry: (k, next) => setCacheEntry(k, next),
    });
  }

  function storeCacheEntry(cacheKey, entry, { enforce = true } = {}) {
    if (!cacheKey || !entry) return entry;
    const snap = snapshotIdentity();
    const enriched = {
      ...entry,
      cacheKey,
      sourceKind: entry.sourceKind || snap.sourceKind,
      folderKey: entry.folderKey || snap.folderKey,
      cropPadding: Number(entry.cropPadding ?? getCropPadding()),
    };
    setCacheEntry(cacheKey, enriched);
    imageLru.delete(cacheKey);
    imageLru.set(cacheKey, true);
    if (enforce) enforceCurrentImageBudget();
    return enriched;
  }

  function getRestorableCacheEntry(cached) {
    if (!cached) return cached;
    if (cached.fromPersistedRecord && cached.record?.recordVersion) {
      writer.bindSavedVersion?.(snapshotIdentity().folderKey, cached.name || cached.record.fileName, cached.record.recordVersion);
    }
    const canvas = hooks.getPaperCanvas?.() || null;
    const materialized = materializeCacheEntryImages(cached, {
      canvas,
      cropImage: (box, opts) => cropQuestion(box, { padding: opts?.padding, canvas: opts?.canvas || canvas }),
    });
    if (materialized === cached) return cached;
    const key = materialized.cacheKey ||
      buildCacheKey(materialized.sourceKind || snapshotIdentity().sourceKind, materialized.name, materialized.mtimeMs);
    return storeCacheEntry(key, materialized, { enforce: true });
  }

  return {
    storeCacheEntry,
    getRestorableCacheEntry,
    enforceCurrentImageBudget,
    getDebugCacheState: () => ({
      maxImageCachePages: DEFAULT_MAX_IMAGE_CACHE_PAGES,
      trackedImageLruKeys: imageLru.size,
    }),
    buildGradeRecord,
    persistCurrentGradeRecord,
    saveSnapshotToCache,
    prepareWholeItems,
    handleStreamEvent,
    handleSingleFailure,
    handleWholeComplete,
    handleWholeFailed,
    overrideScore,
    regradeQuestion,
    startProtectedWholeRun,
    gradeCurrentPaper,
    runGradingOnQuestions,
    aiRedetect,
    nextPaper,
    getManualRevision: () => manualRevision,
    dispose: () => runSession?.invalidateActiveRuns?.(),
  };
}
