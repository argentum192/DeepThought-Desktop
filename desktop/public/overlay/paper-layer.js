// Paper annotation layer rendering and hover highlight sync.

import {
  escapeHtml,
  formatScore,
  describeRoute,
  resolvePointBreakdown,
  pointStatusMeta,
} from './format.js';

export function renderPaperLayer({
  layerEl,
  items,
  selectedId = null,
  openId = null,
  effectiveScore,
  questionTone,
  onHighlight = () => {},
  onSelect = () => {},
  doc = globalThis.document,
}) {
  if (!layerEl) return;
  layerEl.replaceChildren();
  for (const item of items) {
    const { x, y, w, h } = item.box;
    const boxEl = doc.createElement('div');
    boxEl.className = 'q-region';
    boxEl.dataset.qid = item.id;
    boxEl.style.left = `${x * 100}%`;
    boxEl.style.top = `${y * 100}%`;
    boxEl.style.width = `${w * 100}%`;
    boxEl.style.height = `${h * 100}%`;

    const score = effectiveScore(item);
    const max = Number(item.questionDef.maxScore);
    const isManual = Number.isFinite(item.manualScore);
    const rawTone = questionTone(item);
    const cssTone = rawTone === 'zero' ? 'deduct' : rawTone;

    let scoreMain = item.state === 'grading' ? item.stageText : '排队中';
    let metaTag = '';
    let reasonChip = '';
    let miniPointsHtml = '';

    if (item.state === 'done' || isManual) {
      const routeInfo = describeRoute(item.result, isManual);
      metaTag = routeInfo.shortLabel;
      const breakdown = resolvePointBreakdown(item);

      if (!Number.isFinite(score)) {
        scoreMain = `待核 /${formatScore(max)}`;
        reasonChip = item.result?.shortReason || '需人工核对';
      } else if (score >= max) {
        scoreMain = `${formatScore(score)}/${formatScore(max)}`;
        reasonChip = isManual ? '教师已改分' : '';
      } else {
        scoreMain = `${formatScore(score)}/${formatScore(max)}`;
        if (isManual) {
          reasonChip = '教师已改分';
        } else if (breakdown.length > 0 && breakdown.length <= 5) {
          miniPointsHtml = `<span class="q-badge-points">${breakdown
            .map((pt) => {
              const m = pointStatusMeta(pt.status);
              return `<span class="q-mini-pt pt-${m.cls}">${m.sym}${escapeHtml(pt.label)}</span>`;
            })
            .join('')}</span>`;
        } else {
          reasonChip = item.result?.shortReason || '';
        }
      }
    }

    boxEl.dataset.tone = cssTone;
    if (selectedId === item.id || openId === item.id) boxEl.classList.add('selected');

    boxEl.addEventListener('pointerenter', () => onHighlight(item.id));
    boxEl.addEventListener('pointerleave', () => onHighlight(null));
    boxEl.addEventListener('click', () => {
      onSelect(item.id, { scrollCard: true, openPopoverIfCollapsed: true });
    });

    const badge = doc.createElement('button');
    badge.type = 'button';
    badge.className = `q-badge tone-${cssTone}`;
    badge.dataset.qid = item.id;
    badge.title = '点击定位右侧详细打分卡（收起详情栏时弹出浮层）';
    if (y < 0.05) badge.classList.add('dock-inside');

    badge.innerHTML = `
        <span class="q-badge-top">
          <span class="q-badge-num">${escapeHtml(item.questionDef.question)}</span>
          <strong class="q-badge-score">${escapeHtml(scoreMain)}</strong>
          ${metaTag ? `<span class="q-badge-meta">${escapeHtml(metaTag)}</span>` : ''}
        </span>
        ${miniPointsHtml}
        ${reasonChip ? `<span class="q-badge-reason">${escapeHtml(reasonChip)}</span>` : ''}
      `;

    badge.addEventListener('click', (e) => {
      e.stopPropagation();
      onSelect(item.id, { scrollCard: true, openPopoverIfCollapsed: true });
    });

    boxEl.appendChild(badge);
    layerEl.appendChild(boxEl);
  }
}

export function setHoverHighlight({ layerEl, detailListEl, id }) {
  if (layerEl) {
    for (const el of layerEl.querySelectorAll('.q-region')) {
      el.classList.toggle('hovered', Boolean(id) && el.dataset.qid === id);
    }
  }
  if (detailListEl) {
    for (const card of detailListEl.querySelectorAll('.q-detail-card')) {
      card.classList.toggle('hovered', Boolean(id) && card.dataset.qid === id);
    }
  }
}
