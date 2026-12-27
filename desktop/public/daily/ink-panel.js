import { createInkEditor } from './ink-editor.js';
import { createInkReview } from './ink-review.js';
import { inkSummary } from './ink-rules.js';
import { inkReadingDetails } from './ink-note.js';
import { cropFromScan } from './crop-settings.js';

export function createInkPanel({
  $, bind, signal, context, fields, savePrefs, imageUrl, download, notice, el, refresh,
}) {
  const review = createInkReview({ context, changed: render });
  const editor = createInkEditor({ $, bind, signal, context, imageUrl, download, review, commit });

  function commit(settings) {
    if (settings.enabled) savePrefs({ inkReview: settings });
    review.reset(settings);
    refresh();
    if (!settings.enabled) savePrefs({ inkReview: settings });
  }
  bind('inkEnabled', 'change', () => {
    try {
      commit({ ...review.settings, enabled: $('inkEnabled').checked });
    } catch (e) {
      render();
      throw e;
    }
  });
  bind('inkEdit', 'click', editor.open);
  bind('inkAuto', 'click', () =>
    commit({ ...review.settings, preferAuto: !review.settings.preferAuto }));
  bind('inkCheck', 'click', () => review.reset());
  bind('inkRun', 'click', () => review.run());
  for (const id of ['inkStop', 'inkCancel']) bind(id, 'click', review.cancel);

  async function preview(page, hint) {
    const [x, y, right, bottom] = hint.rect;
    try {
      const src = await cropFromScan(imageUrl(page), page, {
        box: { x, y, w: right - x, h: bottom - y }, padding: 0,
      });
      if (context().current !== page || !review.settings.enabled || signal.aborted) return;
      $('cropPreview').src = src;
      $('cropPreview').classList.add('ink-preview');
      $('cropDialog').addEventListener('close', () => {
        $('cropPreview').classList.remove('ink-preview');
        $('cropPreview').removeAttribute('src');
      }, { once: true, signal });
      $('cropTitle').textContent = page.name + ' · ' + hint.id + ' · ' + inkSummary(hint);
      $('cropDialog').showModal();
    } catch (e) { notice(e.message, true); }
  }

  // Update only the hint. Rebuilding the score controls in this async callback
  // could throw away a teacher's in-progress edit or move keyboard focus.
  function annotate(page, hints, blocked) {
    for (const [id, field] of fields) {
      const hint = hints?.get(id);
      if (field.inkHint === hint && field.inkBlocked === blocked) continue;
      field.inkNote?.remove();
      field.inkHint = hint;
      field.inkBlocked = blocked;
      if (!hint) continue;
      const note = el('div', undefined, 'ink-note');
      const buttons = el('div', undefined, 'row');
      const view = el('button', '查看笔迹');
      const keep = el('button', '已核对，保留原分');
      view.disabled = keep.disabled = blocked;
      view.onclick = () => preview(page, hint);
      keep.onclick = () => review.dismiss(page, hint);
      buttons.append(view, keep);
      note.append(el('strong', '笔迹分歧 · 原分保留'),
        el('div', inkSummary(hint)), inkReadingDetails(note.ownerDocument || document, hint), buttons);
      field.inkNote = note;
      field.inkView = view;
      field.row.append(note);
    }
  }

  function render() {
    const { folder, current, busy, pages, records, trial } = context();
    const { enabled } = review.settings;
    $('inkEnabled').checked = enabled;
    $('inkEnabled').disabled = !folder || busy;
    $('inkOptions').hidden = !enabled;
    $('inkStrip').hidden = !enabled || !pages.length || trial;
    if (!enabled) {
      annotate(current, null, busy);
      return;
    }
    const { ready, automatic, checking, running, status } = review.state;
    const sides = new Set(pages.map(p => p.side));
    const counts = Array.from(sides, s => [s === 'front' ? '正面' : '背面', review.layout(s).length]);
    const configured = counts.some(([, count]) => count);
    const hints = review.hints();
    const count = Array.from(hints.values()).reduce((n, m) => n + m.size, 0);
    $('inkLayoutCount').textContent = counts.map(([s, n]) =>
      s + (n ? '自定义 ' + n + ' 空' : automatic ? '自动定位' : '')).join(' · ');
    $('inkRun').disabled = busy || !ready || running || (!configured && !automatic) || !records.size;
    $('inkEdit').disabled = busy || running || !pages.length;
    $('inkAuto').hidden = !review.settings.preferAuto && (!automatic || !configured);
    $('inkAuto').disabled = busy || running;
    $('inkAuto').textContent = review.settings.preferAuto ? '使用已存裁框' : '改用自动定位';
    $('inkCheck').hidden = checking || ready;
    $('inkCancel').hidden = $('inkStop').hidden = !running;
    $('inkQueue').hidden = !count;
    $('inkQueue').disabled = busy;
    $('inkQueue').textContent = '笔迹分歧 ' + count + ' 空';
    const next = ready && !running && !records.size ? '先批阅一页，保存后会自动检查。' : '';
    $('inkStatus').textContent = [status, next, count && count + ' 空建议查看原图'].filter(Boolean).join(' · ');
    $('inkProgress').textContent = '笔迹复核 · ' + status;
    annotate(current, hints.get(current?.name), busy);
  }

  return {
    render,
    get enabled() { return review.settings.enabled; },
    reload: settings => review.reset(settings ?? {}),
    hints: review.hints,
    gradeSaved(pages) {
      if (pages.size && review.settings.enabled)
        void review.run(pages).catch(() => notice('本地笔迹复核未完成，原成绩保留。', true));
    },
    dispose: review.dispose,
  };
}
