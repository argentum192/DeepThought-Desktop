import { apiJson } from '../shared/http.js';
import { createDailyRepository } from './repository.js';
import {
  INK_ENDPOINT, INK_SIDES, activeInkHints, inkEvidence, inkJobs, inkKey, inkLayout, mergeInkEvidence,
} from './ink-plan.js';

function readImport(page, signal) {
  if (!page.file || page.file.size !== page.size || page.size > 24 * 1024 * 1024)
    throw new Error('导入图像已变化或超过 24 MB，请从扫描目录打开。');
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    const cancel = () => reader.abort();
    signal.addEventListener('abort', cancel, { once: true });
    reader.onloadend = () => {
      signal.removeEventListener('abort', cancel);
      if (typeof reader.result !== 'string') reject(new Error('导入图像读取失败。'));
      else resolve(reader.result.split(',')[1]);
    };
    reader.readAsDataURL(page.file);
  });
}

async function sendJob(request, job, signal) {
  const { body, scans } = job;
  if (scans[0].sourceKind !== 'local') return request(INK_ENDPOINT, { method: 'POST', body, signal });
  const pages = await Promise.all(scans.map(async (page, i) =>
    ({ ...body.pages[i], data: await readImport(page, signal) })));
  signal.throwIfAborted();
  return request('/api/eduocr/import', { method: 'POST', body: { ...body, pages }, signal });
}

// Both grading views share one local inference process. Queue by transport so
// that switching views cannot make the other view lose a batch to a busy 409.
const queues = new WeakMap();
async function enqueueJob(request, job, signal) {
  const previous = queues.get(request);
  let release;
  const current = new Promise(resolve => { release = resolve; });
  queues.set(request, current);
  try {
    if (previous) await previous;
    signal.throwIfAborted();
    return await sendJob(request, job, signal);
  } finally {
    release();
    if (queues.get(request) === current) queues.delete(request);
  }
}

// This repository has its own database. It cannot write to the grading store.
// Never hold the grading lock while loading, running or dismissing a suggestion.
export function createInkReview({
  context, changed, request = apiJson,
  repository = createDailyRepository({ dbName: 'paper-grader-ink' }),
}) {
  let settings = { enabled: false, layouts: {} };
  let generation = 0, controller, restoring, automatic = false;
  let saved = new Map(), ready = false, status = '', warning = '';
  const pending = new Set();

  const layout = (side, ctx = context()) => ctx.paper ? [] : inkLayout(settings, side, ctx.rules[side]);
  const identity = (ctx, p) => JSON.stringify(inkKey(ctx, p, layout(p.side, ctx)));
  function hints() {
    const visible = new Map();
    if (!settings.enabled) return visible;
    const ctx = context();
    for (const page of ctx.pages) {
      const entry = saved.get(page.name);
      if (!entry || entry.key !== identity(ctx, page)) continue;
      const rows = entry.rows;
      const current = activeInkHints(ctx.records.get(page.name), rows);
      if (current.size) visible.set(page.name, current);
    }
    return visible;
  }

  function stop(message = '已停止检查，之前的提示仍可查看。') {
    generation++;
    pending.clear();
    controller?.abort();
    controller = undefined;
    restoring = undefined;
    status = message;
  }

  async function load(epoch, ctx, signal) {
    const pages = [];
    for (const side of INK_SIDES) {
      const boxes = layout(side, ctx);
      for (const p of ctx.pages) {
        if (p.side === side && (ctx.paper || ctx.records.has(p.name)))
          pages.push([p, inkKey(ctx, p, boxes)]);
      }
    }
    try {
      const data = await Promise.all(pages.map(async ([p, key]) =>
        [p.name, { key: JSON.stringify(key), rows: await repository.loadRecord(key) }]));
      if (generation !== epoch) return;
      saved = new Map(data.filter(([, entry]) => Array.isArray(entry.rows) && entry.rows.length));
    } catch {
      if (generation !== epoch) return;
      warning = '历史提示读取失败，可重新检查。';
    }
    const state = await request(INK_ENDPOINT, { signal });
    if (generation !== epoch) return;
    automatic = state?.automatic === true;
    ready = state?.ready === true && (automatic || (!ctx.paper && INK_SIDES.some(side => layout(side, ctx).length)));
    status = !state?.ready ? state?.message || '没有找到 EduOCR，请检查程序目录里的 EduOCR 文件夹。'
      : automatic ? '本机可以检查笔迹了' : '自动定位需要新版 EduOCR。请更新程序旁边的 EduOCR 文件夹。';
  }

  function reset(value = settings) {
    stop('');
    const epoch = generation;
    saved.clear();
    ready = automatic = false;
    warning = '';
    settings = { enabled: value?.enabled === true, layouts: { ...value?.layouts },
      preferAuto: value?.preferAuto === true };
    if (!settings.enabled) {
      changed();
      return;
    }
    status = '正在检查本机能否识别笔迹…';
    controller = new AbortController();
    restoring = load(epoch, context(), controller.signal).catch(() => {
      if (generation === epoch) status = '无法连接本地笔迹复核服务，请检查组件并重启阅卷服务。';
    }).finally(() => {
      if (generation !== epoch) return;
      controller = restoring = undefined;
      changed();
    });
    changed();
    return restoring;
  }

  async function storeEvidence(ctx, job, response, epoch) {
    const updates = Array.from(inkEvidence(job, response));
    const changes = updates.map(([page, values]) => ({
      key: inkKey(ctx, page, job.layout),
      update: current => mergeInkEvidence(current, values),
    }));
    let result;
    try {
      result = await repository.updateRecords(changes);
    } catch {
      if (generation !== epoch) return;
      warning = '提示没能保存，关闭页面后可能需要重新检查。';
      result = updates.map(([page, values]) => mergeInkEvidence(saved.get(page.name)?.rows, values));
    }
    if (generation !== epoch) return;
    updates.forEach(([page], i) =>
      saved.set(page.name, { key: JSON.stringify(changes[i].key), rows: result[i] }));
  }

  async function run(selection) {
    if (!settings.enabled) return;
    const epoch = generation;
    if (restoring) await restoring;
    if (epoch !== generation || !ready) return;
    for (const p of selection || context().pages) pending.add(p.name || p);
    if (controller) return;
    controller = new AbortController();
    const signal = controller.signal;
    let done = 0, total = 0, skipped = 0, failed = 0, error = '';
    try {
      while (pending.size && generation === epoch) {
        const ctx = context();
        const jobs = inkJobs(ctx, { ...settings, automatic }, pending);
        pending.clear();
        total += jobs.reduce((n, job) => n + job.items.length, 0);
        for (const job of jobs) {
          status = '正在核对笔迹 ' + done + ' / ' + total + ' 空';
          changed();
          try {
            const response = await enqueueJob(request, job, signal);
            if (generation !== epoch) return;
            await storeEvidence(ctx, job, response, epoch);
            skipped += response.rows.filter(row => row === null).length;
          } catch (err) {
            failed += job.items.length;
            error = err.message || '本地识别失败。';
          }
          if (generation !== epoch) return;
          done += job.items.length;
        }
      }
      status = done ? [
        '本次已检查 ' + (done - skipped - failed) + ' 空',
        skipped && skipped + ' 空没找到清晰笔迹，已跳过',
        failed && failed + ' 空未完成。' + error + ' 可重新检查，原分数保留。',
      ].filter(Boolean).join(' · ') : '没有可检查的满分中文填空。人工定过分或没有读出原文的空会跳过。';
    } catch (err) {
      if (generation === epoch)
        status = (err.message || '本地笔迹复核失败') + ' 可重新检查，原分数保留。';
    } finally {
      if (generation === epoch) {
        controller = undefined;
        pending.clear();
        changed();
      }
    }
  }

  async function dismiss(page, hint) {
    const epoch = generation;
    const ctx = context();
    const key = inkKey(ctx, page, layout(page.side, ctx));
    function update(rows) {
      return (Array.isArray(rows) ? rows : []).map(h =>
        h.id === hint.id && h.base === hint.base && h.ssm === hint.ssm && h.pph === hint.pph
          && h.binding === hint.binding ? { ...h, reviewed: true } : h);
    }
    let result;
    try {
      [result] = await repository.updateRecords([{ key, update }]);
    } catch {
      if (generation !== epoch) return;
      warning = '核对标记未能保存，仅在本次查看时有效。';
      result = update(saved.get(page.name)?.rows);
    }
    if (generation !== epoch) return;
    saved.set(page.name, { key: JSON.stringify(key), rows: result });
    changed();
  }

  return {
    get settings() { return settings; },
    get state() {
      return { ready, automatic, checking: Boolean(restoring), running: Boolean(controller && !restoring),
        status: [status, warning].filter(Boolean).join(' · ') };
    },
    reset, run, layout, hints, dismiss,
    cancel() { stop(); changed(); },
    dispose() { stop(''); saved.clear(); },
  };
}
