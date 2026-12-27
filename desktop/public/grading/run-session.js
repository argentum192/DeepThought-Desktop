// Run and single-question request session binding.
// Ensures layout detection, whole-paper grading, AI redetect and single-question regrades
// only affect the page/run/question they started on, with captured persistence identity.
import { hasModelFailure } from '../shared/scores.js';
import { canAdoptTrial, isSingleModelResult } from './trial-record.js';

export function createRunSession({
  getPageContext,
  isPageTokenCurrent,
  getActiveGradeAbort,
  postQuestion,
  postGradePaper,
  getExpectedConfigVersion = () => '',
  hooks = {},
} = {}) {
  let activeWholeRun = null;
  let runSeqCounter = 0;
  const activeSingles = new Map(); // key -> entry
  const singleSeqCounters = new Map();
  const manualVersions = new Map(); // key -> integer

  function singleKeyForContext(ctx, qId) {
    return `${ctx.folderKey}|${ctx.fileKey}|${ctx.mtimeMs}|${qId}`;
  }

  function manualVersionOf(key) {
    return manualVersions.get(key) || 0;
  }

  function notifyManualOverride(qId) {
    const ctx = getPageContext();
    const key = singleKeyForContext(ctx, qId);
    manualVersions.set(key, manualVersionOf(key) + 1);
    const entry = activeSingles.get(key);
    if (entry?.trial) entry.controller.abort();
  }

  function isRunStillApplicable(run) {
    if (!run || run.abort.signal.aborted) return false;
    if (!isPageTokenCurrent(run.pageToken)) return false;
    if (getPageContext().rotation !== run.rotation) return false;
    return true;
  }

  function isRunCurrent(run) {
    return (
      Boolean(run) &&
      activeWholeRun === run &&
      getActiveGradeAbort() === run.abort &&
      isRunStillApplicable(run)
    );
  }

  function isRunViewCurrent(run) {
    return Boolean(
      isRunCurrent(run) &&
        getPageContext().templateChoice === run.templateChoice,
    );
  }

  function finishWholeRun(run) {
    if (activeWholeRun === run) activeWholeRun = null;
    if (getActiveGradeAbort() === run.abort) {
      hooks.setBusy?.(false, run);
    }
  }

  function handleRunStreamEvent(run, ev) {
    if (!ev || !isRunCurrent(run)) return;
    if (ev.type === 'complete') {
      // Stage complete; commit only once stream passes termination checks.
      run.stagedComplete = ev;
      return;
    }
    if (ev.type === 'error') run.streamHadError = true;
    if (ev.type === 'question_done' && ev.result && ev.result.id != null) {
      run.resultsById[ev.result.id] = ev.result;
    }
    if (isRunViewCurrent(run)) {
      hooks.onStreamEvent?.(ev, run);
    }
  }

  function startWholePaper({
    replace = false,
    prepareQuestions,
    onRunCreated,
  } = {}) {
    if (activeWholeRun && getActiveGradeAbort() === activeWholeRun.abort) {
      if (!replace) {
        return Promise.resolve({ started: false, ok: false, reason: 'busy' });
      }
      activeWholeRun.abort.abort();
      activeWholeRun = null;
    }

    const ctx = getPageContext();
    if (!ctx.paperCanvas || !ctx.paperCanvas.width) {
      hooks.setStatus?.('请先打开扫描文件夹或导入一张高清试卷图片。', 'error');
      return Promise.resolve({
        started: false,
        ok: false,
        reason: 'no_canvas',
      });
    }
    if (typeof prepareQuestions !== 'function') {
      return Promise.resolve({
        started: false,
        ok: false,
        reason: 'invalid_prepare',
      });
    }

    const abort = new AbortController();
    const run = {
      kind: 'whole',
      runSeq: ++runSeqCounter,
      abort,
      pageToken: ctx.pageToken,
      folderKey: ctx.folderKey,
      sourceKind: ctx.sourceKind,
      fileKey: ctx.fileKey,
      fileName: ctx.fileName,
      mtimeMs: ctx.mtimeMs,
      templateChoice: ctx.templateChoice,
      templateId: ctx.templateId,
      templateName: ctx.templateName,
      pageSide: ctx.pageSide,
      pairing: ctx.pairing,
      expectedConfigVersion: getExpectedConfigVersion() || '',
      rotation: ctx.rotation,
      padding: ctx.padding,
      paperCanvas: ctx.paperCanvas,
      questions: [],
      items: [],
      resultsById: {},
      stagedComplete: null,
      streamHadError: false,
    };
    activeWholeRun = run;
    if (typeof onRunCreated === 'function') onRunCreated(run);
    hooks.cancelAutoNext?.({ silent: true });
    hooks.setBusy?.(true, run);

    return execWholeRun(run, prepareQuestions);
  }

  async function execWholeRun(run, prepareQuestions) {
    let completeEvent = null;
    let failureReason = null;
    try {
      const questions = await prepareQuestions(run);
      if (!isRunCurrent(run)) failureReason = 'stale';
      else if (!Array.isArray(questions) || questions.length === 0) {
        if (isRunViewCurrent(run)) {
          hooks.setStatus?.(
            '未检测到独立题目区域，请点击“微调切分”手动框选题目。',
            'error',
          );
          hooks.setProgressPill?.('未检测到题框');
        }
        failureReason = 'no_questions';
      } else {
        run.questions = questions.map((q) => ({
          ...q,
          box: q.box ? { ...q.box } : q.box,
        }));
        run.items = hooks.prepareWholeItems?.(run, run.questions) || [];
        if (!isRunCurrent(run)) failureReason = 'stale';
        else {
          if (isRunViewCurrent(run)) {
            hooks.setProgressPill?.(`0 / ${run.items.length} 题完成`);
            hooks.setLatencySummary?.('');
            hooks.setStatus?.(
              `已按高清原图切分 ${run.items.length} 道题，正在并发调用阅卷组件评分…`,
              'busy',
            );
          }
          const cv = run.expectedConfigVersion;
          const body = {
            folderKey: run.folderKey,
            sourceFile: run.fileName,
            sourceMtimeMs: run.mtimeMs,
            pageSide: run.pageSide,
            ...(run.pairing ? { pairing: run.pairing } : {}),
            templateId: run.templateId,
            templateName: run.templateName,
            items: run.items,
            ...(run.recordGuard ? { recordGuard: run.recordGuard } : {}),
            ...(cv ? { expectedConfigVersion: cv } : {}),
          };
          const res = await postGradePaper({
            body,
            run,
            signal: run.abort.signal,
            onEvent: (ev) => handleRunStreamEvent(run, ev),
          });
          completeEvent = run.stagedComplete || res?.completeEvent || null;
          const streamFailed = Boolean(
            res?.streamError || run.streamHadError || run.abort.signal.aborted,
          );
          if (!isRunCurrent(run)) failureReason = 'stale';
          else if (streamFailed || !completeEvent) {
            failureReason = !completeEvent ? 'incomplete' : 'stream_error';
            if (isRunViewCurrent(run)) {
              const msg =
                res?.errorMessage ||
                (!completeEvent
                  ? '评分连接中断或未收到完整结束事件，本次结果未提交。'
                  : '评分过程存在错误事件，本次结果未提交。');
              run.failureMessage = msg;
              run.failureCode = res?.errorCode || '';
              hooks.onStreamError?.(msg, run, {
                reason: res?.reason || failureReason,
              });
            }
          }
        }
      }
    } catch (err) {
      if (isRunCurrent(run) && !err?.alreadyReported) {
        hooks.setStatus?.(`评分出错：${err?.message || err}`, 'error');
        hooks.setProgressPill?.('评分中断');
      }
      failureReason = 'error';
    } finally {
      finishWholeRun(run);
    }

    if (failureReason) {
      await hooks.onWholeFailed?.(run, { reason: failureReason });
      return { started: true, ok: false, reason: failureReason };
    }
    if (!isRunStillApplicable(run)) {
      await hooks.onWholeFailed?.(run, { reason: 'stale' });
      return { started: true, ok: false, reason: 'stale' };
    }
    const viewMatches =
      isPageTokenCurrent(run.pageToken) &&
      getPageContext().templateChoice === run.templateChoice;
    await hooks.onWholeComplete?.(run, completeEvent, { viewMatches });
    return { started: true, ok: true, reason: 'completed' };
  }

  function isSingleCurrent(entry) {
    if (!entry) return false;
    if (
      activeSingles.get(entry.key) !== entry ||
      singleSeqCounters.get(entry.key) !== entry.seq
    ) {
      return false;
    }
    if (entry.controller.signal.aborted) return false;
    if (!isPageTokenCurrent(entry.pageToken)) return false;
    const current = getPageContext();
    if (current.rotation !== entry.rotation) return false;
    if (!hooks.ownsItem(entry.item)) return false;
    if (entry.trial && (
      activeWholeRun || current.canTrial === false ||
      current.templateChoice !== entry.templateChoice ||
      (getExpectedConfigVersion() || '') !== entry.configVersion ||
      manualVersionOf(entry.key) !== entry.startManualVersion ||
      entry.item.manualScore !== entry.prevManual ||
      entry.item.result !== entry.prevResult
    )) return false;
    return true;
  }

  async function regradeQuestion(item, { forceReview = false } = {}) {
    if (!item || !hooks.ownsItem?.(item))
      return { applied: false, reason: 'not_on_page' };
    const ctx = getPageContext();
    const trial = !forceReview && (ctx.singleModel || isSingleModelResult(item.result));
    if (trial && (activeWholeRun || ctx.canTrial === false)) {
      hooks.setStatus?.('请等整卷评分和保存完成后再试判。', 'info');
      return { applied: false, reason: 'busy' };
    }
    const qId = item.id;
    const key = singleKeyForContext(ctx, qId);
    const seq = (singleSeqCounters.get(key) || 0) + 1;
    singleSeqCounters.set(key, seq);

    const prevEntry = activeSingles.get(key);
    if (prevEntry) prevEntry.controller.abort();

    const controller = new AbortController();
    const entry = {
      key,
      qId,
      seq,
      controller,
      item,
      pageToken: ctx.pageToken,
      rotation: ctx.rotation,
      folderKey: ctx.folderKey,
      fileName: ctx.fileName,
      mtimeMs: ctx.mtimeMs,
      sourceKind: ctx.sourceKind,
      templateId: ctx.templateId,
      templateName: ctx.templateName,
      pageSide: ctx.pageSide,
      questionDef: item.questionDef,
      cropImage: hooks.hasCropImage?.(item) ?? item.cropPng,
      forceReview: Boolean(forceReview),
      trial,
      templateChoice: ctx.templateChoice,
      configVersion: getExpectedConfigVersion() || '',
      prevManual: item.manualScore,
      prevResult: item.result,
      startManualVersion: manualVersionOf(key),
    };
    activeSingles.set(key, entry);

    // Trial progress belongs to the status bar, never the scored row.
    if (!trial) hooks.updateStage?.(
      item.id,
      entry.forceReview ? '复核详解中…' : '重评中…',
      entry.forceReview ? 'review' : 'decision',
    );
    hooks.setStatus?.(
      trial
        ? `正在试判第 ${item.questionDef?.question} 题，原成绩保持不变…`
        : entry.forceReview
        ? `正在为第 ${item.questionDef?.question} 题调用独立复核模型生成详细评语与作答识别…`
        : `正在重新评分第 ${item.questionDef?.question} 题…`,
      'busy',
    );

    try {
      const cv = entry.configVersion;
      const res = await postQuestion(
        {
          questionDef: item.questionDef,
          image: entry.cropImage,
          forceReview: entry.forceReview,
          ...(cv ? { expectedConfigVersion: cv } : {}),
        },
        { signal: controller.signal },
      );
      if (!isSingleCurrent(entry)) return { applied: false, reason: 'stale' };

      // Older local services can still return a failed review with HTTP 200.
      if (res?.ok === false || hasModelFailure(res?.result)) {
        throw new Error('模型请求失败，已保留原成绩、评分依据和人工分。');
      }
      if (trial) {
        if (res.result.id !== entry.qId) throw new Error('试判结果与题目不匹配。');
        const adopt = await hooks.previewSingleTrial?.(item, res.result, controller.signal);
        if (!isSingleCurrent(entry)) return { applied: false, reason: 'stale' };
        if (adopt !== true || !canAdoptTrial(item, res.result)) {
          hooks.setStatus?.('未采用试判结果，原成绩保持不变。', 'info');
          return { applied: false, reason: 'discarded' };
        }
        await hooks.saveSingleTrial({
          entry, result: res.result, isCurrent: () => isSingleCurrent(entry),
        });
        if (!isSingleCurrent(entry)) return { applied: false, reason: 'stale' };
        hooks.clearManualScore?.(item.id);
        hooks.setResult?.(item.id, res.result);
        hooks.updateTotalsBar?.();
        hooks.cacheSavedTrial?.();
        hooks.setStatus?.(`第 ${item.questionDef.question} 题已采用试判结果并保存。`, 'ok');
        return { applied: true };
      }
      const keepManual = entry.forceReview || manualVersionOf(key) !== entry.startManualVersion;
      if (!keepManual) hooks.clearManualScore?.(item.id);
      hooks.setResult?.(item.id, res.result);
      hooks.updateTotalsBar?.();
      hooks.saveSnapshot?.({
        folderKey: entry.folderKey,
        sourceKind: entry.sourceKind,
        fileKey: entry.fileKey,
        fileName: entry.fileName,
        mtimeMs: entry.mtimeMs,
        templateId: entry.templateId,
        templateName: entry.templateName,
        pageSide: entry.pageSide,
      });
      hooks.setStatus?.(
        entry.forceReview
          ? `第 ${item.questionDef?.question} 题已完成独立复核，详细依据已更新`
          : `第 ${item.questionDef?.question} 题已重新评分`,
        'ok',
      );
      return { applied: true };
    } catch (err) {
      if (!isSingleCurrent(entry)) return { applied: false, reason: 'stale' };
      if (trial) {
        hooks.setStatus?.('试判结果未应用。' + err.message, 'error');
        return { applied: false, reason: 'error' };
      }
      hooks.onSingleFailure?.(item, entry.prevResult, err, {
        forceReview: entry.forceReview,
        manualScore: item.manualScore,
      });
      return { applied: false, reason: 'error' };
    } finally {
      if (activeSingles.get(key) === entry) activeSingles.delete(key);
    }
  }

  function invalidateActiveRuns() {
    if (activeWholeRun) {
      const run = activeWholeRun;
      activeWholeRun = null;
      run.abort.abort();
      if (getActiveGradeAbort() === run.abort) hooks.setBusy?.(false, run);
    }
    for (const entry of activeSingles.values()) entry.controller.abort();
    activeSingles.clear();
  }

  return {
    startWholePaper,
    regradeQuestion,
    notifyManualOverride,
    invalidateActiveRuns,
    isRunCurrent,
    getActiveWholeRun: () => activeWholeRun,
  };
}
