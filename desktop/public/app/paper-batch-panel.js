import { createBindingCollector } from '../shell.js';
import { checkSavesBeforeAction } from '../grading/save-check.js';
import { planPaperBatch, runPaperBatch } from '../grading/paper-batch.js';
import { formatSideTag } from '../queue/selectors.js';

function describeTemplates(jobs) {
  const assignments = new Map();
  let conflicts = 0;
  for (const { page, template } of jobs) {
    const side = template?.pageSide;
    const mismatch = side === 'single'
      ? !page.singleSided
      : (side === 'front' || side === 'back') && side !== page.side;
    if (mismatch) conflicts++;
    const label = formatSideTag(page.side) + '用「' + (template?.name || 'AI 自动切题') + '」' +
      (mismatch ? '（标为' + formatSideTag(side) + '）' : '');
    assignments.set(label, (assignments.get(label) || 0) + 1);
  }
  return {
    labels: [...assignments].map(([label, count]) => label + ' ' + count + ' 页').join('、'),
    warning: conflicts ? `${conflicts} 页的面次与模板标注不符，可能套用错误题框。` : '',
  };
}

export function bindPaperBatch(deps) {
  const {
    getElement: $,
    state,
    getActiveQueueFiles,
    getActiveFolderKey,
    getCachedEntryForQueueItem,
    recordWriter,
    apiJson,
    postBatchPaper,
    hydrateFolderPersistentState,
    restoreCachedGrading,
    cancelAutoNext,
    confirmTemplateConflict = (text) => globalThis.confirm?.(text) === true,
  } = deps;
  const bindings = createBindingCollector();
  const dialog = $('paperBatchDialog');
  const status = $('paperBatchStatus');
  const start = $('btnBatchStart');
  const close = $('btnBatchClose');
  const pause = $('btnBatchPause');
  const pauseOnUnresolved = $('paperBatchPauseOnUnresolved');
  const meter = $('paperBatchMeter');
  let plan,
    signature,
    busy = false,
    stop = false,
    disposed = false;

  function context() {
    const scanner = state.config?.scanner || {};
    return JSON.stringify([
      state.view,
      state.stageMode,
      getActiveFolderKey(),
      state.activeFileKey,
      state.activeSourceKind,
      state.activeFileMtime,
      state.paperRotation,
      state.pageNeedsRecheck,
      $('activeTemplateSelect').value,
      scanner.frontTemplateId,
      scanner.backTemplateId,
      scanner.firstSide,
      scanner.rotation,
      scanner.cropPadding,
      state.config?.configVersion,
      state.config?.grading,
      getActiveQueueFiles().map((p) => [p.key, p.mtimeMs, p.size]),
    ]);
  }
  function message(text, error = false) {
    status.textContent = text;
    status.classList.toggle('error', error);
  }
  function setBusy(value) {
    busy = value;
    close.disabled = value;
    start.hidden = value || !plan?.jobs.length;
    pause.hidden = !value;
    pause.disabled = false;
    if (pauseOnUnresolved) pauseOnUnresolved.disabled = value || !plan?.jobs.length;
  }
  async function open() {
    if (busy || dialog.open) return;
    cancelAutoNext({ silent: true });
    plan = null;
    meter.value = 0;
    $('paperBatchPlan').textContent = '';
    try {
      if (
        state.gradingBusy ||
        state.dailyBusy ||
        state.stageMode === 'inline-edit'
      ) {
        throw new Error('请先完成正在进行的批阅或题框调整。');
      }
      if (state.activeSourceKind === 'sample') {
        throw new Error(
          '当前显示的是示例卷。请从队列打开实际试卷，核对模板后再批阅。',
        );
      }
      if (state.pageNeedsRecheck) {
        throw new Error(
          '扫描件或配对已变化。请重新打开当前页，核对原图后再批阅。',
        );
      }
      if (deps.firstPaper && getActiveQueueFiles().some(page =>
        !state.gradeRecords[page.name]?.questions?.length && !getCachedEntryForQueueItem(page)
      )) {
        if (!await deps.firstPaper.ensure({ batch: true })) return;
        if (disposed || busy || !deps.firstPaper.isApproved()) return;
      }
      signature = context();
      const queue = getActiveQueueFiles();
      plan = planPaperBatch({
        queue,
        folderKey: getActiveFolderKey(),
        config: state.config,
        templates: state.templates,
        templateId: $('activeTemplateSelect').value,
        activeFileKey: state.activeFileKey,
        activeRotation: state.paperRotation,
        isGraded: (page) =>
          Boolean(
            state.gradeRecords[page.name]?.questions?.length ||
              getCachedEntryForQueueItem(page),
          ),
      });
      if (pauseOnUnresolved) pauseOnUnresolved.checked = plan.pauseOnUnresolved;
      if (deps.firstPaper) {
        for (const job of plan.jobs) {
          const questions = deps.firstPaper.questionsFor(job.page);
          if (questions) job.template = { ...job.template, questions };
        }
      }
      const count = plan.jobs.length;
      const templates = describeTemplates(plan.jobs);
      meter.max = count || 1;
      const source =
        plan.folderKey === '__local__' ? '本地导入' : plan.folderKey;
      $('paperBatchPlan').textContent = [
        source,
        templates.labels,
        count && '切题和评分合计最多并发 ' + plan.concurrency + ' 项',
      ]
        .filter(Boolean)
        .join(' · ');
      message(
        count
          ? '待批 ' +
              count +
              ' 页，跳过已有成绩 ' +
              (queue.length - count) +
              ' 页。' +
              templates.warning
          : '没有可批阅的未评页。已有同名成绩的扫描件请在阅卷台单独核对。',
        Boolean(templates.warning),
      );
    } catch (err) {
      message(err.message, true);
    }
    setBusy(false);
    dialog.showModal();
  }
  function requestPause() {
    stop = true;
    pause.disabled = true;
    message('正在暂停，等待已提交的页面完成保存。');
  }
  async function run() {
    if (busy || !plan?.jobs.length) return;
    if (deps.firstPaper && !deps.firstPaper.isApproved()) {
      message('扫描件或模板已变化，请关闭窗口后重新核对首卷。', true);
      return;
    }
    if (pauseOnUnresolved) plan.pauseOnUnresolved = pauseOnUnresolved.checked;
    const { labels, warning } = describeTemplates(plan.jobs);
    if (warning && !confirmTemplateConflict(
      `${warning}\n${labels}\n\n确认仍按以上模板开始批阅？取消后可选择“按扫描顺序套用正反模板”。`,
    )) {
      message('已取消本次批阅。请核对正背面模板。' + warning, true);
      return;
    }
    stop = false;
    setBusy(true);
    message('正在检查成绩保存状态…');
    const { folderKey } = plan;
    let started = false;
    try {
      const check = await checkSavesBeforeAction({
        writer: recordWriter,
        getContext: () => ({ signature: context() }),
        hasUnfinishedRun: () => state.gradingBusy || state.dailyBusy,
      });
      if (!check.ok) throw new Error(check.message);
      // Older local services can serve updated JS but ignore the write guard.
      const [features, ready] = await Promise.all([
        apiJson('/api/grade/capabilities').catch(() => null),
        hydrateFolderPersistentState(folderKey),
      ]);
      if (!features?.onlyUngraded || !features.gradingPolicyGuard)
        throw new Error('请重启阅卷服务并刷新页面后再连批。');
      if (!ready) throw new Error('无法读取已有成绩，请重新打开扫描目录。');
      if (context() !== signature || !check.isStillCurrent()) {
        throw new Error('扫描队列或设置已变化，请重新打开连批窗口。');
      }
      const current = plan.jobs.find(
        ({ page }) => page.key === state.activeFileKey,
      );
      let changed = false;
      started = true;
      const result = await runPaperBatch(plan, {
        postPaper: postBatchPaper,
        isGraded: (page) => Object.hasOwn(state.gradeRecords, page.name),
        detect: (body) =>
          apiJson('/api/layout/detect', { method: 'POST', body }),
        shouldStop: () => {
          if (disposed || stop) return true;
          changed ||=
            context() !== signature || state.gradingBusy || state.dailyBusy;
          return changed;
        },
        onProgress: ({ saved, skipped, active, failure, pauseForReview }) => {
          if (disposed) return;
          meter.value = saved + skipped;
          if (failure || pauseForReview) {
            message(
              (failure || '有题目待核') + '，正在等待其他页面保存。',
              !!failure,
            );
          } else if (!stop) {
            message('已保存 ' + saved + ' 页 · 正在处理 ' + active + ' 页');
          }
        },
      });
      if (disposed) return;
      const refreshed = await hydrateFolderPersistentState(folderKey);
      if (disposed) return;
      if (
        refreshed &&
        current &&
        signature === context() &&
        state.stageMode === 'preview' &&
        state.activeSourceKind === current.page.sourceKind &&
        state.activeFileName === current.page.name &&
        state.activeFileMtime === current.page.mtimeMs
      ) {
        const cached = getCachedEntryForQueueItem(current.page);
        if (cached) restoreCachedGrading(cached);
      }
      const reason = result.failure || (changed ? '队列或设置已变化' : '');
      message(
        [
          result.paused ? '已暂停' : result.pending ? '本批已评，仍需核分' : '批阅完成',
          '本批已保存 ' + result.saved + ' 页',
          result.skipped && '跳过已有成绩 ' + result.skipped + ' 页',
          result.pending && result.pending + ' 页待核',
          reason,
          !refreshed && '成绩列表未更新，请刷新页面',
        ]
          .filter(Boolean)
          .join(' · '),
        Boolean(reason || !refreshed),
      );
    } catch (err) {
      if (!disposed) message(err.message, true);
    } finally {
      if (started) plan = null;
      if (!disposed) setBusy(false);
    }
  }
  bindings.on($('btnBatchGrade'), 'click', open);
  bindings.on(start, 'click', run);
  bindings.on(pause, 'click', requestPause);
  bindings.on(close, 'click', () => dialog.close());
  bindings.on(dialog, 'cancel', (event) => {
    if (!busy) return;
    event.preventDefault();
    requestPause();
  });
  return () => {
    disposed = true;
    bindings.dispose();
    if (dialog?.open) dialog.close();
  };
}
