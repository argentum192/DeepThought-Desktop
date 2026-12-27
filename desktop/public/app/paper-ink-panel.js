import { createInkReview } from '../daily/ink-review.js';
import { inkSummary } from '../daily/ink-rules.js';
import { inkReadingDetails } from '../daily/ink-note.js';
import { paperInkBlanks, splitInkTranscription } from '../grading/paper-ink.js';
import { createBindingCollector } from '../shell.js';

// Use the already displayed, oriented scan. Rebuilding the score card here
// could discard an in-progress manual edit.
function noteFor(doc, paper, hint, keep) {
  const note = doc.createElement('aside');
  note.className = 'paper-ink-note';
  note.dataset.inkId = hint.id;
  const title = doc.createElement('strong');
  title.textContent = '笔迹分歧 · ' + (hint.count > 1 ? '第 ' + (hint.part + 1) + ' 空 · ' : '') + '原分保留';
  const text = doc.createElement('div');
  text.textContent = inkSummary(hint);
  const canvas = doc.createElement('canvas');
  canvas.setAttribute('aria-label', '自动定位的原卷笔迹');
  const [l, t, r, b] = hint.rect;
  const x = Math.floor(l * paper.width), y = Math.floor(t * paper.height);
  const w = Math.ceil(r * paper.width) - x, h = Math.ceil(b * paper.height) - y;
  const scale = Math.min(1, 1000 / w, 320 / h);
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  // Text and acknowledgement are still usable if the canvas is unavailable.
  try {
    const ctx = canvas.getContext('2d');
    if (ctx) ctx.drawImage(paper, x, y, w, h, 0, 0, canvas.width, canvas.height);
    else canvas.hidden = true;
  } catch { canvas.hidden = true; }
  const button = doc.createElement('button');
  button.type = 'button';
  button.className = 'btn secondary btn-xs';
  button.textContent = '已核对，保留原分';
  button.onclick = keep;
  note.append(title, canvas, text, inkReadingDetails(doc, hint), button);
  return note;
}

export function createPaperInkPanel(deps, options = {}) {
  const { state, getElement: $, scoreOverlay, getActiveFolderKey, getActiveQueueFiles,
    getCachedEntryForQueueItem, getQueueController } = deps;
  let ctx = { paper: true, folder: '', pages: [], records: new Map() };
  let scope, prefKey, available = false, warning = '', disposed = false;
  let visible = new Map();
  const review = createInkReview({ ...options, context: () => ctx, changed: render });
  const storage = () => options.storage || globalThis.localStorage;

  function annotate(clear = false) {
    if (!visible.size && !clear) return;
    const list = scoreOverlay?.detailListEl;
    if (!list?.querySelectorAll) return;
    const page = ctx.pages.find(p => p.key === state.activeFileKey && p.mtimeMs === state.activeFileMtime);
    const hints = page && !state.pageNeedsRecheck && !state.gradingBusy &&
      state.stageMode === 'graded' && page.rotation === state.paperRotation && state.paperCanvas?.width
      ? visible.get(page.name) : null;
    const items = new Map(hints ? scoreOverlay.items.map(item => [item.id, item]) : []);
    for (const card of list.querySelectorAll('.q-detail-card')) {
      const id = card.dataset.qid;
      const item = items.get(id);
      const parts = item && scoreOverlay.questionTone(item) === 'full' && !Number.isFinite(item.manualScore)
        ? splitInkTranscription(item.result?.transcription) : [];
      const rows = parts.length ? [...hints.values()].filter(h => h.questionId === id &&
        h.count === parts.length && h.base === parts[h.part]) : [];
      const old = [...card.querySelectorAll('.paper-ink-note')];
      if (old.length === rows.length && old.every((el, i) => el.inkEvidence === rows[i])) continue;
      for (const note of old) note.remove();
      for (const hint of rows) {
        const note = noteFor(card.ownerDocument, state.paperCanvas, hint, () => {
          if (visible.get(page.name)?.get(hint.id) === hint) return review.dismiss(page, hint);
        });
        note.inkEvidence = hint;
        card.append(note);
      }
    }
  }

  function render() {
    if (disposed || !$('paperInkEnabled')) return;
    const { enabled } = review.settings;
    const { checking, ready, running, status } = review.state;
    const wasVisible = visible.size;
    visible = review.hints();
    const count = [...visible.values()].reduce((n, m) => n + m.size, 0);
    for (const id of ['paperInkEnabled', 'paperBatchInkEnabled']) {
      $(id).checked = enabled;
      $(id).disabled = !available;
    }
    $('paperInkOptions').hidden = $('paperBatchInkStatus').hidden = !enabled;
    $('paperInkRun').hidden = running || !ready;
    $('paperInkRun').disabled = state.gradingBusy || !ctx.records.size;
    $('paperInkCheck').hidden = ready || checking;
    $('paperInkStop').hidden = !running;
    $('paperInkQueue').hidden = !count;
    $('paperInkQueue').disabled = state.gradingBusy;
    $('paperInkQueue').textContent = '笔迹分歧 ' + count + ' 空';
    const next = ready && !running && !ctx.records.size
      ? '批完后会自动检查，已人工定分的题会跳过。' : '';
    const label = [status, next, count && count + ' 空建议复核', warning].filter(Boolean).join(' · ');
    $('paperInkStatus').textContent = label;
    $('paperBatchInkStatus').textContent = label;
    if (wasVisible || count) annotate(Boolean(wasVisible));
  }

  function snapshot(queue, enabled) {
    const pages = [], records = new Map();
    if (enabled) {
      const pending = deps.recordWriter?.pendingForFolder?.(getActiveFolderKey()) || {};
      for (const page of queue) {
        const rotation = page.key === state.activeFileKey ? state.paperRotation : state.config?.scanner?.rotation;
        pages.push({ ...page, rotation: rotation || 0 });
        if (pending[page.name] || deps.recordWriter?.hasConflict?.(getActiveFolderKey(), page.name)) continue;
        const cached = getCachedEntryForQueueItem(page);
        const blanks = paperInkBlanks(page, cached, state.templates);
        if (blanks.length) records.set(page.name, blanks);
      }
    }
    ctx = { paper: true, pages, records, folder: getActiveFolderKey() };
  }

  // Queue selectors produce fresh objects. Keep a stable job across listing
  // refreshes and appends, but cancel on folder replacement (even same path).
  function sync(queue = getActiveQueueFiles()) {
    if (disposed || !$('paperInkEnabled')) return;
    const folder = getActiveFolderKey();
    const imported = folder === '__local__';
    available = imported ? queue.length > 0 && queue[0].sourceKind === 'local' : true;
    const next = JSON.stringify([folder, getQueueController()?.makePageToken().folderEpoch,
      state.config?.scanner?.firstSide, state.config?.scanner?.rotation]);
    if (scope !== next) {
      scope = next;
      warning = '';
      prefKey = imported ? null : 'paper:ink:' + folder;
      let enabled = false;
      try { enabled = Boolean(prefKey && storage().getItem(prefKey) === 'true'); } catch { /* off */ }
      snapshot(queue, enabled);
      review.reset({ enabled });
    } else {
      snapshot(queue, review.settings.enabled);
      render();
    }
  }

  function toggle(enabled) {
    warning = '';
    if (prefKey) {
      try { storage().setItem(prefKey, String(enabled)); }
      catch { warning = '开关仅在本次有效。'; }
    }
    snapshot(getActiveQueueFiles(), enabled);
    review.reset({ enabled });
  }

  function gradeSaved(folder, pages) {
    if (disposed || !review.settings.enabled || folder !== ctx.folder || !pages.length) return;
    // Match the committed file revision, never just the filename.
    sync();
    const selected = ctx.pages.filter(p => pages.some(other => p.name === other.name &&
      p.mtimeMs === other.mtimeMs && (!other.key || p.key === other.key) &&
      (!other.size || p.size === other.size)));
    if (selected.length) return review.run(selected);
  }

  function bind() {
    disposed = false;
    scope = undefined;
    const c = createBindingCollector();
    for (const id of ['paperInkEnabled', 'paperBatchInkEnabled']) {
      c.on($(id), 'change', () => toggle($(id).checked));
    }
    c.on($('paperInkRun'), 'click', () => { sync(); return review.run(); });
    c.on($('paperInkCheck'), 'click', () => review.reset());
    c.on($('paperInkStop'), 'click', review.cancel);
    return () => {
      disposed = true;
      review.dispose();
      visible.clear();
      c.dispose();
    };
  }
  return { sync, bind, gradeSaved, annotate, hints: page => visible.get(page.name) };
}
