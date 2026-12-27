import { AUTO_MATCH_TEMPLATE, buildQueueFiles } from '../queue/selectors.js';
import { gradingPolicySnapshot } from '../shared/grading-policy.js';

export const SCAN_INTERVAL_MS = 2000;

// A scanner may expose a file before it has finished writing it. Admit only
// a stable prefix. In particular a later page must never take the wrong side
// because the previous page is still being written.
export function createScanTracker(initial, interval = SCAN_INTERVAL_MS, start = Date.now()) {
  const seen = initial.map(page => ({
    page, original: true, since: start,
    stable: !page.mtimeMs || start - page.mtimeMs >= interval,
  }));
  function observe(queue, now = Date.now()) {
    for (const [index, entry] of seen.entries()) {
      const old = entry.page;
      const page = queue[index];
      if (!page || page.key !== old.key || page.name !== old.name || page.side !== old.side) {
        throw new Error('扫描顺序变化，可能有插页或删页。请关闭后核对配对。');
      }
      if (page.mtimeMs !== old.mtimeMs || page.size !== old.size) {
        if (entry.original || entry.stable) throw new Error(old.name + ' 原图已替换，请关闭后重新核对。');
        entry.since = now;
      } else if (now - entry.since >= interval) {
        entry.stable = true;
      }
      entry.page = page;
    }
    for (const page of queue.slice(seen.length)) {
      seen.push({ page, since: now, stable: false });
    }
    const firstUnstable = seen.findIndex(entry => !entry.stable);
    const stable = queue.slice(0, firstUnstable < 0 ? queue.length : firstUnstable);
    const incomplete = !stable[0]?.singleSided && stable.length % 2 === 1;
    return {
      ready: incomplete ? stable.slice(0, -1) : stable,
      incomplete,
      settling: queue.length - stable.length,
    };
  }
  return { observe };
}

export function batchSettings(config, templates, templateId) {
  const scanner = config?.scanner || {};
  const ids = templateId === AUTO_MATCH_TEMPLATE
    ? [scanner.frontTemplateId, scanner.backTemplateId] : [templateId];
  return JSON.stringify([
    config?.configVersion, gradingPolicySnapshot(config || {}), config?.activeTemplateId,
    scanner.firstSide, scanner.frontTemplateId, scanner.backTemplateId,
    scanner.rotation, scanner.cropPadding,
    ...ids.map(id => templates?.find(template => template.id === id)),
  ]);
}

export function waitForNextScan(signal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const wake = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', wake);
      resolve();
    };
    const timer = setTimeout(wake, SCAN_INTERVAL_MS);
    signal.addEventListener('abort', wake, { once: true });
  });
}

// Coalesce source checks from workers that finish reading at the same time.
// Do not apply a listing from a different folder to the interactive desk.
export function createScanMonitor({ apiJson, initial, folderKey, templateId, settings, now = Date.now }) {
  const tracker = createScanTracker(initial, SCAN_INTERVAL_MS, now());
  let inFlight;
  async function read(signal) {
    const [listing, config, catalog] = await Promise.all([
      apiJson('/api/folder/files?sort=name-asc', { signal }),
      apiJson('/api/config', { signal }),
      apiJson('/api/templates', { signal }),
    ]);
    signal.throwIfAborted();
    if (!listing.configured || listing.missing || listing.displayPath !== folderKey) {
      throw new Error('扫描目录不可用或已切换，请关闭后核对。');
    }
    if (batchSettings(config, catalog.templates, templateId) !== settings) {
      throw new Error('扫描方式、模板、模型或评分策略已变化，请刷新后重新核对。');
    }
    const queue = buildQueueFiles({ folder: listing, firstSide: config.scanner.firstSide });
    return { ...tracker.observe(queue, now()), listing };
  }
  return (signal) => {
    if (!inFlight) inFlight = read(signal).finally(() => { inFlight = null; });
    return inFlight;
  };
}

// Lives only as long as this open dialog. The disk-side onlyUngraded check
// remains authoritative if a response was lost or another window saved first.
export function createBatchLedger() {
  const jobs = new Map();
  const done = new Set();
  const failures = new Map();
  const totals = { saved: 0, skipped: 0, pending: 0 };
  function add(plan) {
    for (const job of plan.jobs) {
      if (!jobs.has(job.page.key)) jobs.set(job.page.key, job);
    }
  }
  function remaining(retryOnly = false) {
    return [...jobs.values()].filter(({ page }) =>
      !done.has(page.key) && failures.has(page.key) === retryOnly);
  }
  function record({ page, status, issue, pending }) {
    if (done.has(page.key)) return;
    if (status === 'failed') {
      failures.set(page.key, issue);
      return;
    }
    failures.delete(page.key);
    done.add(page.key);
    totals[status]++;
    if (pending) totals.pending++;
  }
  return { add, remaining, record, jobs, done, failures, totals };
}
