import { createBindingCollector } from '../shell.js';
import { checkSavesBeforeAction } from '../grading/save-check.js';
import { planPaperBatch, runPaperBatch } from '../grading/paper-batch.js';
import { formatSideTag } from '../queue/selectors.js';
import { createPaperBudget } from './paper-budget.js';
import {
  batchSettings, createBatchLedger, createScanMonitor, waitForNextScan,
} from '../grading/scan-batch.js';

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
    warning: conflicts ? `${conflicts} 页的正反面与模板不一致，题框可能对不上。` : '',
  };
}

export function bindPaperBatch(deps) {
  const {
    getElement: $, state, getActiveQueueFiles, getActiveFolderKey,
    getCachedEntryForQueueItem, recordWriter, apiJson, postBatchPaper,
    hydrateFolderPersistentState, restoreCachedGrading, cancelAutoNext, firstPaper,
    confirmTemplateConflict = (text) => globalThis.confirm?.(text) === true,
    scanWait = waitForNextScan,
  } = deps;
  const bindings = createBindingCollector();
  const budget = createPaperBudget(deps);
  const dialog = $('paperBatchDialog');
  const status = $('paperBatchStatus');
  const meter = $('paperBatchMeter');
  const start = $('btnBatchStart');
  const close = $('btnBatchClose');
  const pause = $('btnBatchPause');
  const stop = $('btnBatchStop');
  const resume = $('btnBatchResume');
  const retry = $('btnBatchRetry');
  const slow = $('btnBatchRetrySlow');
  const continuous = $('paperBatchContinuous');
  const concurrency = $('paperBatchConcurrency');
  const pauseOnUnresolved = $('paperBatchPauseOnUnresolved');
  const templateId = () => $('activeTemplateSelect').value;
  const settings = () => batchSettings(state.config, state.templates, templateId());
  const isGraded = (page) => Boolean(state.gradeRecords[page.name]?.questions?.length ||
    getCachedEntryForQueueItem(page));
  const acceptedSides = new Set();

  let plan, initial, ledger, signature, monitor, controller, action;
  let started = false, ended = false, busy = false, disposed = false;
  const hasFolder = () => Boolean(state.folder?.configured && !state.folder.missing);
  const watching = () => started ? Boolean(monitor) : continuous.checked && hasFolder();
  const stopped = () => disposed || Boolean(action) || !dialog.open;

  function context() {
    return JSON.stringify([
      state.view, getActiveFolderKey(), state.activeFileKey, state.activeSourceKind,
      state.activeFileMtime, state.paperRotation, state.pageNeedsRecheck,
      state.stageMode === 'inline-edit', templateId(), settings(),
    ]);
  }

  function changed() {
    if (state.gradingBusy || state.dailyBusy || context() !== signature) return true;
    const queue = getActiveQueueFiles();
    return initial.some((page, index) => {
      const next = queue[index];
      return !next || page.key !== next.key || page.size !== next.size ||
        page.mtimeMs !== next.mtimeMs || page.side !== next.side ||
        (!monitor && page.pairing?.partner !== next.pairing?.partner);
    });
  }

  function message(text, error = false) {
    status.textContent = text;
    status.classList.toggle('error', error);
  }

  function showFailures() {
    const issues = [...ledger.failures.values()];
    const limited = issues.some(issue => issue.rateLimited);
    const list = $('paperBatchFailures');
    $('paperBatchFailurePanel').hidden = !issues.length;
    $('paperBatchFailureTitle').textContent = issues.length + ' 页失败' +
      (limited ? ' · 短时间内请求太多，稍等后可逐页重试' : '');
    const lines = issues.map(issue =>
      issue.name + ' · ' + (issue.rateLimited ? '请求过多（429） · ' : '') + issue.message);
    if (list.ownerDocument) {
      list.replaceChildren(...lines.map(text => {
        const item = list.ownerDocument.createElement('li');
        item.textContent = text;
        return item;
      }));
    } else list.textContent = lines.join('\n');
    return limited;
  }

  function sync() {
    const limited = showFailures();
    const left = ledger.remaining().length;
    const paused = started && !busy && !ended;
    const canStart = plan && (plan.jobs.length || watching());
    close.textContent = busy ? '停止并关闭' : '关闭';
    close.disabled = action === 'close';
    start.hidden = busy || started || !canStart;
    start.textContent = watching() ? '开始持续批阅' : '开始批阅';
    pause.hidden = !busy;
    pause.disabled = Boolean(action);
    stop.hidden = !(busy || paused);
    stop.disabled = action === 'stop' || action === 'close';
    resume.hidden = !paused || (!left && !monitor);
    resume.textContent = !left ? '继续等待新卷' : ledger.failures.size
      ? '继续其余 ' + left + ' 页' : '继续批阅 ' + left + ' 页';
    retry.hidden = !paused || !ledger.failures.size;
    retry.textContent = '仅重试失败 ' + ledger.failures.size + ' 页';
    slow.hidden = retry.hidden || !limited || Number(concurrency.value) <= 1;
    continuous.disabled = !plan || busy || started || !hasFolder();
    pauseOnUnresolved.disabled = concurrency.disabled = busy || ended || !plan;
    budget.setBusy(busy);
    $('paperBatchHint').textContent = watching()
      ? '新卷扫完后会自动批阅，双面卷会等两面扫齐。模型服务可能收费。停止或关闭后不再批新页，正在批的页仍会保存。'
      : '只批当前列表里还没有成绩的页。模型服务可能收费。暂停后不再批新页，正在批的页仍会保存。';
  }

  function buildPlan(queue) {
    const next = planPaperBatch({
      queue,
      folderKey: getActiveFolderKey(),
      config: state.config,
      templates: state.templates,
      templateId: templateId(),
      activeFileKey: state.activeFileKey,
      activeRotation: state.paperRotation,
      isGraded: page => ledger.jobs.has(page.key) || isGraded(page),
    });
    if (firstPaper) {
      for (const job of next.jobs) {
        const questions = firstPaper.questionsFor(job.page);
        if (questions) job.template = { ...job.template, questions };
      }
    }
    return next;
  }

  function preview() {
    const count = plan.jobs.length;
    const { labels, warning } = describeTemplates(plan.jobs);
    meter.max = count || 1;
    $('paperBatchPlan').textContent = [
      plan.folderKey === '__local__' ? '本地导入' : plan.folderKey, labels,
      '切题和评分合计最多同时处理 ' + plan.concurrency + ' 项',
    ].filter(Boolean).join(' · ');
    message(count
      ? '待批 ' + count + ' 页，跳过已有成绩 ' + (initial.length - count) + ' 页。' + warning
      : !initial.length && hasFolder() ? '目录为空。可开启持续批阅，首卷到达后先核对题框。'
        : '没有可批阅的未评页。已有同名成绩的扫描件请在阅卷台单独核对。', Boolean(warning));
    budget.preview(plan, { continuous: continuous.checked });
  }

  async function open() {
    if (busy || dialog.open || disposed) return;
    cancelAutoNext({ silent: true });
    plan = monitor = action = null;
    started = ended = false;
    initial = [];
    ledger = createBatchLedger();
    acceptedSides.clear();
    continuous.checked = false;
    continuous.disabled = false;
    $('paperBatchContinuousRow').hidden = !hasFolder();
    meter.value = 0;
    $('paperBatchPlan').textContent = '';
    budget.reset();
    try {
      if (state.gradingBusy || state.dailyBusy || state.stageMode === 'inline-edit')
        throw new Error('请先完成正在进行的批阅或题框调整。');
      if (state.activeSourceKind === 'sample')
        throw new Error('当前显示的是示例卷。请从队列打开实际试卷，核对模板后再批阅。');
      if (state.pageNeedsRecheck)
        throw new Error('扫描件或配对已变化。请重新打开当前页，核对原图后再批阅。');
      if (firstPaper && getActiveQueueFiles().some(page => !isGraded(page))) {
        if (!await firstPaper.ensure({ batch: true })) return;
        if (disposed || busy || !firstPaper.isApproved()) return;
      }
      initial = getActiveQueueFiles();
      signature = context();
      plan = buildPlan(initial);
      pauseOnUnresolved.checked = plan.pauseOnUnresolved;
      concurrency.value = concurrency.max = String(plan.concurrency);
      preview();
    } catch (err) {
      message(err.message, true);
    }
    sync();
    dialog.showModal();
  }

  function request(next) {
    if (!busy) {
      if (next === 'close') dialog.close();
      if (next === 'stop') {
        ended = true;
        revoke();
        sync();
        message('已停止。' + summary());
      }
      return;
    }
    if (action === 'close' || (action === 'stop' && next === 'pause')) return;
    action = next;
    controller.abort();
    firstPaper?.cancel?.();
    message((next === 'pause' ? '正在暂停' : '正在停止') + '，等正在批的页面保存完就会停下。');
    sync();
  }
  function revoke() {
    continuous.checked = false;
    monitor = null;
  }

  function summary() {
    const { saved, skipped, pending } = ledger.totals;
    return [
      '本批已保存 ' + saved + ' 页',
      skipped && '跳过已有成绩 ' + skipped + ' 页',
      pending && pending + ' 页待核',
      ledger.failures.size && ledger.failures.size + ' 页失败',
    ].filter(Boolean).join(' · ');
  }

  async function preflight() {
    const check = await checkSavesBeforeAction({
      writer: recordWriter,
      getContext: () => ({ signature: context() }),
      hasUnfinishedRun: () => state.gradingBusy || state.dailyBusy,
    });
    if (!check.ok) throw new Error(check.message);
    if (stopped()) return;
    const [features, ready] = await Promise.all([
      apiJson('/api/grade/capabilities').catch(() => null),
      hydrateFolderPersistentState(plan.folderKey),
    ]);
    if (!features?.onlyUngraded || !features.gradingPolicyGuard)
      throw new Error('请重启阅卷服务并刷新页面后再连批。');
    if (!ready) throw new Error('无法读取已有成绩，请重新打开扫描目录。');
    if (changed() || !check.isStillCurrent())
      throw new Error('扫描队列或设置已变化，请关闭窗口后重新核对。');
  }

  function startMonitor() {
    monitor = createScanMonitor({
      apiJson, initial, folderKey: plan.folderKey, templateId: templateId(),
      settings: settings(), now: deps.scanNow,
    });
  }

  // Only publish full, stable pairs to the desk. The first back page may
  // arrive after a single front was reviewed. Never assume its layout.
  async function scan() {
    const observation = await monitor(controller.signal);
    if (stopped()) return observation;
    const { ready, listing } = observation;
    if (ready.length > getActiveQueueFiles().length) {
      const names = new Set(ready.map(page => page.name));
      const files = listing.files.filter(file => names.has(file.name));
      const applied = await deps.applyFolderListing({
        ...listing, files, totalCount: files.length,
      }, { autoOpenFirst: false, announceNew: false });
      if (!applied) throw new Error('扫描目录已切换，请核对后重新开始。');
    }
    if (stopped()) return observation;
    if (changed()) throw new Error('扫描队列或设置已变化，请重新核对。');
    for (const page of ready) {
      const savedTime = state.gradeRecords[page.name]?.mtimeMs;
      if (savedTime && savedTime !== page.mtimeMs)
        throw new Error(page.name + ' 与已有成绩的原图不一致，请关闭后单独核对。');
    }
    if (firstPaper && !firstPaper.isApproved()) {
      if (!ready.some(page => !isGraded(page))) return observation;
      if (!(await firstPaper.ensure({ batch: true })) || !firstPaper.isApproved())
        throw new Error('首卷或模板尚未核对，请在继续批阅时完成核对。');
      if (stopped()) return observation;
      if (changed()) {
        // A fully graded folder can start empty. Its first pending sheet (or
        // the missing second face) is the first chance to pick a layout.
        if (ledger.jobs.size || getActiveFolderKey() !== plan.folderKey)
          throw new Error('扫描队列或设置已变化，请关闭窗口后重新核对。');
        initial = getActiveQueueFiles();
        signature = context();
        plan = buildPlan(initial);
        startMonitor();
        return scan();
      }
    }
    ledger.add(buildPlan(ready));
    return observation;
  }

  async function processPages(jobs, saved) {
    const limit = Number(concurrency.value);
    const current = {
      ...plan, jobs, concurrency: limit,
      pageConcurrency: limit < plan.concurrency ? 1 : limit,
      pauseOnUnresolved: pauseOnUnresolved.checked,
    };
    meter.max = ledger.jobs.size || 1;
    budget.preview(current, { continuous: Boolean(monitor) });
    return runPaperBatch(current, {
      postPaper: postBatchPaper,
      isGraded: page => Object.hasOwn(state.gradeRecords, page.name),
      detect: body => apiJson('/api/layout/detect', { method: 'POST', body }),
      checkSource: monitor ? () => monitor(controller.signal) : undefined,
      shouldStop: () => stopped() || changed(),
      beforePage: budget.beforePage,
      beforeDetectedPage: budget.beforeDetectedPage,
      onPage: event => {
        ledger.record(event);
        if (event.status === 'saved') saved.push(event.page);
      },
      onProgress: ({ active, failure, blocked, pauseForReview }) => {
        if (disposed) return;
        meter.value = ledger.done.size;
        if (stopped()) return;
        if (failure || blocked || pauseForReview) {
          message((failure || blocked || '有题目待核') + '，正在等待其他页面保存。', !!(failure || blocked));
        } else message('已保存 ' + ledger.totals.saved + ' 页 · 正在处理 ' + active + ' 页');
      },
    });
  }

  function confirmTemplates(jobs) {
    const sideKey = ({ page, template }) => JSON.stringify([page.side, page.singleSided, template?.id]);
    const unseen = jobs.filter(job => !acceptedSides.has(sideKey(job)));
    const { warning, labels } = describeTemplates(unseen);
    if (!warning || confirmTemplateConflict(
      warning + '\n' + labels + '\n\n确认仍按以上模板开始批阅？取消后可选择“按扫描顺序套用正反模板”。',
    )) {
      unseen.forEach(job => acceptedSides.add(sideKey(job)));
      return true;
    }
    message('已取消本次批阅。请核对正背面模板。' + warning, true);
    return false;
  }

  async function run(retryOnly = false) {
    if (busy || ended || !plan || disposed || !dialog.open) return;
    const continuousMode = watching();
    if (!started && !plan.jobs.length && !continuousMode) return;
    if ((firstPaper && plan.jobs.length && !firstPaper.isApproved() && !(monitor && !ledger.jobs.size)) || changed()) {
      message('扫描件或模板已变化，请关闭窗口后重新核对首卷。', true);
      return;
    }
    const limit = Number(concurrency.value);
    if (!Number.isInteger(limit) || limit < 1 || limit > plan.concurrency) {
      message('同时处理的数量请填 1 到 ' + plan.concurrency + ' 之间的整数。', true);
      return;
    }
    const jobs = started ? ledger.remaining(retryOnly) : plan.jobs;
    if (!started && !confirmTemplates(jobs)) return;
    if (!budget.start({ ...plan, jobs }, { continuous: continuousMode })) return;
    controller = new AbortController();
    action = null;
    busy = true;
    sync();
    message('正在检查成绩保存状态…');
    let reason = '';
    try {
      await preflight();
      if (stopped()) return;
      if (!started) {
        if (continuousMode) startMonitor();
        else ledger.add(plan);
        started = true;
      }
      while (!stopped()) {
        const snapshot = monitor ? await scan() : null;
        if (stopped()) break;
        const next = ledger.remaining(retryOnly);
        if (next.length) {
          if (!confirmTemplates(next)) {
            reason = '新扫到的这一面还没有核对模板。';
            break;
          }
          if (monitor && !await hydrateFolderPersistentState(plan.folderKey))
            throw new Error('无法核对最新成绩，已暂停。');
          if (stopped()) break;
          const saved = [];
          const result = await processPages(next, saved);
          if (disposed) return;
          if (!await hydrateFolderPersistentState(plan.folderKey))
            throw new Error('成绩列表未更新，请检查后再继续。');
          if (saved.length && !disposed) deps.paperInk?.gradeSaved(plan.folderKey, saved);
          if (stopped()) break;
          reason = result.blocked || result.failure ||
            (changed() ? '扫描队列或设置已变化，请关闭后重新核对。' : '');
          if (result.paused || reason) break;
        }
        if (retryOnly || !monitor) break;
        // The estimate describes work yet to be sent. Retain the session's
        // reserved amount and available balance across idle periods.
        budget.preview({ ...plan, jobs: [] }, { continuous: true });
        $('paperBatchPlan').textContent = plan.folderKey + ' · 持续扫描 · 最多同时处理 ' + limit + ' 项';
        const wait = snapshot.settling ? '正在等新图片保存完成' :
          snapshot.incomplete ? '等待另一面扫描件' : '等待新扫描件';
        message('持续批阅中 · ' + wait + ' · ' + summary());
        await scanWait(controller.signal);
      }
    } catch (err) {
      if (!stopped()) reason = err.message || '批阅中断，请检查后再继续。';
    } finally {
      if (!disposed) {
        busy = false;
        const stoppedByUser = action === 'stop' || action === 'close';
        const complete = started && !monitor && !ledger.remaining().length && !ledger.failures.size;
        ended = stoppedByUser || (complete && !reason && !action);
        if (ended || !dialog.open) revoke();
        if (started && !changed() && state.stageMode === 'preview') {
          const current = ledger.jobs.get(state.activeFileKey)?.page;
          if (current && state.activeSourceKind === current.sourceKind &&
              state.activeFileName === current.name && state.activeFileMtime === current.mtimeMs) {
            const cached = getCachedEntryForQueueItem(current);
            if (cached) restoreCachedGrading(cached);
          }
        }
        const label = stoppedByUser ? '已停止' : ended
          ? ledger.totals.pending ? '本批已评，仍需核分' : '批阅完成' : '已暂停';
        message([label, summary(), reason].filter(Boolean).join(' · '), Boolean(reason));
        if (started && !ended) {
          const rest = ledger.remaining();
          budget.preview({ ...plan, jobs: rest.length ? rest : ledger.remaining(true) }, { continuous: !!monitor });
        }
        sync();
        if (action === 'close' && dialog.open) dialog.close();
      }
    }
  }

  bindings.on($('btnBatchGrade'), 'click', open);
  bindings.on(continuous, 'change', () => {
    if (!started && plan) { preview(); sync(); }
  });
  bindings.on(concurrency, 'change', sync);
  bindings.on(start, 'click', () => run());
  bindings.on(resume, 'click', () => run());
  bindings.on(retry, 'click', () => run(true));
  bindings.on(slow, 'click', () => { concurrency.value = '1'; run(true); });
  bindings.on(pause, 'click', () => request('pause'));
  bindings.on(stop, 'click', () => request('stop'));
  bindings.on(close, 'click', () => request('close'));
  bindings.on(dialog, 'cancel', event => {
    if (!busy) return;
    event.preventDefault();
    request('pause');
  });
  bindings.on(dialog, 'close', () => {
    if (dialog.open) return;
    if (busy) request('close');
    else revoke();
  });
  return () => {
    disposed = true;
    controller?.abort();
    revoke();
    budget.dispose();
    bindings.dispose();
    if (dialog.open) dialog.close();
  };
}
