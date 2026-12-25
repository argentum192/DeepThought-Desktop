// Detail card & fallback popover HTML builders and DOM event wiring.
// Receives all state and callbacks through `ctx`; every model text field goes through escapeHtml.

import {
  escapeHtml,
  formatScore,
  formatPercent,
  formatDuration,
  buildScoreOptions,
  describeRoute,
  parseProbabilities,
  resolvePointBreakdown,
  collectQualityFlags,
  buildFastPassSummary,
  pointStatusMeta,
  markMiniText,
  hasDetailedTextReason,
} from './format.js';

export function buildPendingBodyHtml(item) {
  const stages = [
    { id: 'decision', label: '1. 快判' },
    { id: 'review', label: '2. 独立复核' },
    { id: 'carbon', label: '3. 终审' },
  ];
  const order = { queued: -1, decision: 0, review: 1, carbon: 2, done: 3 };
  const cur = order[item.activeStage] ?? -1;
  return `
      <div class="qd-pipeline">
        ${stages
          .map((st, idx) => {
            const cls = idx < cur ? 'done' : idx === cur ? 'active' : 'wait';
            return `<span class="qd-pipe-step ${cls}">${escapeHtml(st.label)}</span>`;
          })
          .join('<span class="qd-pipe-arrow">→</span>')}
      </div>
      <p class="qd-muted-note">${escapeHtml(item.stageText || '等待进入评分队列…')}</p>
    `;
}

export function buildCompactBodyHtml(item, breakdown) {
  const r = item.result;
  const textReason = hasDetailedTextReason(r)
    ? r.fullReason
    : buildFastPassSummary(item, breakdown);
  const ptsHtml = breakdown.length
    ? `<div class="qd-compact-pts">${breakdown
        .map((pt) => {
          const m = pointStatusMeta(pt.status);
          return `<span class="pt-pill pt-${m.cls}" title="${escapeHtml(pt.note || pt.instruction)}">${m.sym} ${escapeHtml(pt.label)}</span>`;
        })
        .join('')}</div>`
    : '';
  return `
      ${ptsHtml}
      <p class="qd-compact-reason">${escapeHtml(textReason || r?.resolution || '')}</p>
    `;
}

export function buildStageRowHtml({
  stageName,
  modelLabel,
  data,
  kindLabel,
  error = '',
  skippedText = '未触发',
}) {
  if (error) {
    return `
        <div class="qd-stage-row is-error">
          <span class="qd-st-name">${escapeHtml(stageName)}<small>${escapeHtml(modelLabel)}</small></span>
          <span class="qd-st-val">调用失败</span>
        </div>
      `;
  }
  if (!data) {
    return `
        <div class="qd-stage-row is-skipped">
          <span class="qd-st-name">${escapeHtml(stageName)}<small>${escapeHtml(modelLabel)}</small></span>
          <span class="qd-st-val">${escapeHtml(skippedText)}</span>
        </div>
      `;
  }
  const scoreTxt = Number.isFinite(data.score)
    ? `${formatScore(data.score)} 分`
    : '无法确定';
  const confTxt = Number.isFinite(data.confidence)
    ? `${kindLabel} ${formatPercent(data.confidence, 1)}`
    : '';
  const durTxt = formatDuration(data.elapsedMs);
  return `
      <div class="qd-stage-row">
        <span class="qd-st-name">${escapeHtml(stageName)}<small>${escapeHtml(modelLabel)}</small></span>
        <span class="qd-st-val">
          <strong>${escapeHtml(scoreTxt)}</strong>
          ${confTxt ? `<span class="qd-st-conf">${escapeHtml(confTxt)}</span>` : ''}
          ${durTxt ? `<span class="qd-st-dur">${escapeHtml(durTxt)}</span>` : ''}
        </span>
      </div>
    `;
}

export function buildDetailedBodyHtml(
  item,
  breakdown,
  openDetails = new Set(),
) {
  const r = item.result;
  const isSingleModel =
    r?.executionStrategy === 'single-model' || r?.route === 'single_model';
  const sections = [];

  const flags = collectQualityFlags(r);
  if (flags.length) {
    sections.push(`
        <div class="qd-alerts">
          ${flags
            .map(
              (f) =>
                `<div class="qd-alert alert-${f.tone}">${escapeHtml(f.text)}</div>`,
            )
            .join('')}
        </div>
      `);
  }

  const hasText = hasDetailedTextReason(r);
  const primaryReason = hasText
    ? r.fullReason
    : buildFastPassSummary(item, breakdown);
  const routeNotes = [];
  if (r?.routingReason) routeNotes.push(r.routingReason);
  if (
    r?.resolution &&
    r.resolution !== r.routingReason &&
    r.resolution !== primaryReason
  ) {
    routeNotes.push(r.resolution);
  }
  const showFastPassNudge =
    r &&
    !isSingleModel &&
    !r.review &&
    !r.carbon &&
    r.route === 'decision' &&
    !hasText;

  sections.push(`
      <div class="qd-section">
        <div class="qd-sec-head">
          <span class="qd-sec-title">判分依据</span>
          ${showFastPassNudge ? `<button type="button" class="link-btn" data-action="deep-review">调用复核生成文字详解 →</button>` : ''}
        </div>
        <p class="qd-reason-text">${escapeHtml(primaryReason || '暂无判分说明')}</p>
        ${routeNotes.length ? `<p class="qd-route-note">路由轨迹：${escapeHtml(routeNotes.join('；'))}</p>` : ''}
      </div>
    `);

  if (breakdown.length) {
    const earnedCnt = breakdown.filter((p) => p.status === 'earned').length;
    const disputedCnt = breakdown.filter((p) => p.status === 'disputed').length;
    const hasMultiStagePoints = breakdown.some(
      (p) =>
        [p.decisionMark, p.reviewMark, p.carbonMark].filter(Boolean).length > 1,
    );

    sections.push(`
        <div class="qd-section">
          <div class="qd-sec-head">
            <span class="qd-sec-title">得分点明细</span>
            <span class="qd-sec-badge">已得 ${earnedCnt}/${breakdown.length} 项${disputedCnt ? ` · ${disputedCnt} 项分歧` : ''}</span>
          </div>
          ${r?.pointComparison?.summary ? `<p class="qd-point-summary">${escapeHtml(r.pointComparison.summary)}</p>` : ''}
          <ul class="qd-point-list">
            ${breakdown
              .map((pt) => {
                const m = pointStatusMeta(pt.status);
                const stageTags = [];
                if (hasMultiStagePoints) {
                  if (pt.decisionMark)
                    stageTags.push(`快判 ${markMiniText(pt.decisionMark)}`);
                  if (pt.reviewMark)
                    stageTags.push(`复核 ${markMiniText(pt.reviewMark)}`);
                  if (pt.carbonMark)
                    stageTags.push(`终审 ${markMiniText(pt.carbonMark)}`);
                }
                const noteBlocks = [];
                if (
                  pt.reviewNote &&
                  pt.carbonNote &&
                  pt.reviewNote !== pt.carbonNote
                ) {
                  noteBlocks.push(
                    `<div class="qd-pt-note"><strong>复核：</strong>${escapeHtml(pt.reviewNote)}</div>`,
                  );
                  noteBlocks.push(
                    `<div class="qd-pt-note"><strong>终审：</strong>${escapeHtml(pt.carbonNote)}</div>`,
                  );
                } else if (pt.note) {
                  noteBlocks.push(
                    `<div class="qd-pt-note">${escapeHtml(pt.note)}</div>`,
                  );
                } else if (pt.instruction) {
                  noteBlocks.push(
                    `<div class="qd-pt-hint">细则：${escapeHtml(pt.instruction)}</div>`,
                  );
                }
                return `
                  <li class="qd-point-row pt-row-${m.cls}">
                    <span class="pt-pill pt-${m.cls} qd-pt-badge">${m.sym} ${m.text}</span>
                    <div class="qd-pt-main">
                      <div class="qd-pt-top">
                        <strong class="qd-pt-label">${escapeHtml(pt.label)}</strong>
                        ${stageTags.length ? `<span class="qd-pt-votes">${escapeHtml(stageTags.join(' · '))}</span>` : ''}
                      </div>
                      ${noteBlocks.join('')}
                    </div>
                  </li>
                `;
              })
              .join('')}
          </ul>
        </div>
      `);
  }

  if (r?.transcription) {
    const sourceLabel = isSingleModel
      ? '主评识别'
      : r.carbon?.transcription
        ? '终审识别'
        : r.review?.transcription
          ? '复核识别'
          : '快判识别';
    sections.push(`
        <div class="qd-section">
          <div class="qd-sec-head">
            <span class="qd-sec-title">学生作答识别</span>
            <span class="qd-sec-badge">${escapeHtml(sourceLabel)}</span>
          </div>
          <div class="qd-trans-box">${escapeHtml(r.transcription)}</div>
        </div>
      `);
  }

  if (r?.decision || r?.review || r?.carbon) {
    const labels = r.modelLabels || {
      decision: 'Decisions',
      review: 'Hydrogen',
      carbon: 'Carbon',
    };
    const stageRowsHtml = isSingleModel
      ? [
          buildStageRowHtml({
            stageName: '单模型主评',
            modelLabel: r.modelIds?.decision || labels.review || '主评模型',
            data: r.decision,
            kindLabel: '模型自评',
          }),
          buildStageRowHtml({
            stageName: '二轮复核',
            modelLabel: '需另配复核模型',
            data: null,
            skippedText: '单模型配置：无独立复核',
          }),
          buildStageRowHtml({
            stageName: '三轮终审',
            modelLabel: '无自动终审',
            data: null,
            skippedText: '单模型配置：分歧交教师',
          }),
        ].join('')
      : [
          buildStageRowHtml({
            stageName: '一轮快判',
            modelLabel: labels.decision || r.modelIds?.decision || '快判模型',
            data: r.decision,
            kindLabel:
              r.decision?.confidenceKind === 'self' ? '自评' : '置信度',
            skippedText: '未执行',
          }),
          buildStageRowHtml({
            stageName: '二轮复核',
            modelLabel: labels.review || r.modelIds?.review || '复核模型',
            data: r.review,
            kindLabel: '自评',
            error: r.reviewError,
            skippedText:
              r.route === 'decision' ? '未触发（快判达标跳过）' : '未触发',
          }),
          buildStageRowHtml({
            stageName: '三轮终审',
            modelLabel: labels.carbon || r.modelIds?.carbon || '终审模型',
            data: r.carbon,
            kindLabel: '自评',
            error: r.carbonError,
            skippedText: '未触发',
          }),
        ].join('');

    const probs = parseProbabilities(r.decision?.probabilities);
    const probHtml = probs.length
      ? `
          <div class="qd-prob-box">
            <div class="qd-prob-title">快判分档概率分布</div>
            <div class="qd-prob-bars">
              ${probs
                .map((p) => {
                  const pct = Math.max(0, Math.min(100, p.prob * 100));
                  return `
                    <div class="qd-prob-item ${p.isTop ? 'is-top' : ''} ${p.isReview ? 'is-review' : ''}">
                      <span class="qd-prob-lbl">${escapeHtml(p.label)}</span>
                      <span class="qd-prob-track"><span class="qd-prob-fill" style="width:${pct.toFixed(1)}%"></span></span>
                      <span class="qd-prob-val">${pct.toFixed(1)}%</span>
                    </div>
                  `;
                })
                .join('')}
            </div>
          </div>
        `
      : '';

    const textStages = [
      isSingleModel && (r.decision?.reason || r.decision?.transcription)
        ? {
            title: `单模型主评（${formatScore(Number.isFinite(r.candidateScore) ? r.candidateScore : r.decision.score)} 分，模型自评）`,
            ...r.decision,
          }
        : !isSingleModel &&
            r.decision?.confidenceKind === 'self' &&
            (r.decision.reason || r.decision.transcription)
          ? {
              title: `一轮快判（${formatScore(r.decision.score)} 分）`,
              ...r.decision,
            }
          : null,
      r.review && (r.review.reason || r.review.transcription)
        ? {
            title: `二轮复核（${formatScore(r.review.score)} 分）`,
            ...r.review,
          }
        : null,
      r.carbon && (r.carbon.reason || r.carbon.transcription)
        ? {
            title: `三轮终审（${formatScore(r.carbon.score)} 分）`,
            ...r.carbon,
          }
        : null,
    ].filter(Boolean);

    const cmpKey = `cmp:${item.id}`;
    const multiStageCompareHtml =
      textStages.length >= 2
        ? `
            <details class="qd-details" data-detail-key="${escapeHtml(cmpKey)}" ${openDetails.has(cmpKey) ? 'open' : ''}>
              <summary>对照各阶段完整评语与转录（${textStages.length} 轮）</summary>
              <div class="qd-stage-compare">
                ${textStages
                  .map(
                    (st) => `
                      <div class="qd-stage-cmp-item">
                        <strong>${escapeHtml(st.title)}</strong>
                        ${st.transcription ? `<p class="qd-cmp-trans">识别：${escapeHtml(st.transcription)}</p>` : ''}
                        ${st.reason ? `<p class="qd-cmp-reason">${escapeHtml(st.reason)}</p>` : ''}
                      </div>
                    `,
                  )
                  .join('')}
              </div>
            </details>
          `
        : '';

    sections.push(`
        <div class="qd-section">
          <div class="qd-sec-head">
            <span class="qd-sec-title">模型评分轨迹</span>
          </div>
          <div class="qd-stage-list">${stageRowsHtml}</div>
          ${probHtml}
          ${multiStageCompareHtml}
        </div>
      `);
  }

  const rubricText = r?.rubric || item.questionDef?.rubric || '';
  if (rubricText) {
    const rubKey = `rubric:${item.id}`;
    sections.push(`
        <details class="qd-details qd-rubric-details" data-detail-key="${escapeHtml(rubKey)}" ${openDetails.has(rubKey) ? 'open' : ''}>
          <summary>查看本题参考评分细则</summary>
          <div class="qd-rubric-box">${escapeHtml(rubricText)}</div>
        </details>
      `);
  }

  return sections.join('');
}

export function buildCardFooterHtml(item, ctx) {
  const r = item.result;
  const currentScore = ctx.effectiveScore(item);
  const aiScore = Number.isFinite(r?.score) ? r.score : null;
  const scoreOpts = buildScoreOptions(
    Number(item.questionDef.maxScore),
    Number(item.questionDef.scoreStep || 1),
  );
  const isSingleModel =
    r?.executionStrategy === 'single-model' || r?.route === 'single_model';
  const canDeepReview =
    !isSingleModel &&
    item.state === 'done' &&
    r &&
    r.route !== 'error' &&
    !r.review &&
    !r.carbon;
  const singleCompareHintHtml = isSingleModel
    ? `<button type="button" class="btn secondary btn-xs" disabled title="需另配复核模型（当前为单模型，每题只主评 1 次）">需另配复核模型</button>`
    : '';
  const regradeLabel = isSingleModel ? '主评试判' : '重评';
  const regradeTitle = isSingleModel
    ? ' title="只运行本次主评（每题 1 次），不做独立复核"'
    : '';
  const isBusy = item.state === 'grading';

  let scorePickerHtml = '';
  if (scoreOpts.length <= 12) {
    scorePickerHtml = `
        <div class="qd-score-btns">
          ${scoreOpts
            .map((val) => {
              const isActive = currentScore === val;
              const isAiMark =
                Number.isFinite(item.manualScore) && aiScore === val;
              return `<button type="button" class="qd-score-btn${isActive ? ' active' : ''}${isAiMark ? ' ai-orig' : ''}" data-score="${val}" title="${isAiMark ? 'AI 原判分数' : `定为 ${val} 分`}">${val}</button>`;
            })
            .join('')}
        </div>
      `;
  } else {
    scorePickerHtml = `
        <select class="qd-score-select" aria-label="手动改分">
          <option value="" ${currentScore === null ? 'selected' : ''}>选择分数…</option>
          ${scoreOpts
            .map(
              (val) =>
                `<option value="${val}" ${currentScore === val ? 'selected' : ''}>${val} 分${aiScore === val ? '（AI 原判）' : ''}</option>`,
            )
            .join('')}
        </select>
      `;
  }

  return `
      <div class="qd-controls">
        <div class="qd-override-row">
          <span class="qd-override-lbl">快捷定分</span>
          ${scorePickerHtml}
        </div>
        <div class="qd-action-btns">
          <button type="button" class="btn ghost btn-xs" data-action="preview-crop" ${item.cropPng ? '' : 'disabled'}>看切图</button>
          ${canDeepReview ? `<button type="button" class="btn secondary btn-xs" data-action="deep-review" ${isBusy ? 'disabled' : ''}>复核详解</button>` : ''}
          ${singleCompareHintHtml}
          <button type="button" class="btn ghost btn-xs" data-action="regrade"${regradeTitle} ${isBusy ? 'disabled' : ''}>${regradeLabel}</button>
        </div>
      </div>
    `;
}

export function buildQuestionCard(item, ctx, doc = globalThis.document) {
  const r = item.result;
  const score = ctx.effectiveScore(item);
  const max = Number(item.questionDef.maxScore);
  const isManual = Number.isFinite(item.manualScore);
  const tone = ctx.questionTone(item);
  const breakdown = resolvePointBreakdown(item);
  const routeInfo = describeRoute(r, isManual);

  const card = doc.createElement('article');
  card.className = `q-detail-card tone-${tone}${ctx.selectedId === item.id ? ' selected' : ''}${ctx.compact ? ' is-compact' : ''}`;
  card.dataset.qid = item.id;

  let scoreValueHtml = '';
  if (item.state !== 'done' && !isManual) {
    scoreValueHtml = `<span class="qd-score-pending">${escapeHtml(item.state === 'grading' ? item.stageText : '排队中')}</span>`;
  } else if (!Number.isFinite(score)) {
    scoreValueHtml = `<strong class="qd-score-num is-warn">待核</strong><span class="qd-score-max">/ ${formatScore(max)} 分</span>`;
  } else {
    const lost = Math.round((max - score) * 10) / 10;
    const deltaHtml =
      lost > 0
        ? `<span class="qd-score-delta is-loss">−${formatScore(lost)}</span>`
        : `<span class="qd-score-delta is-full">满分</span>`;
    scoreValueHtml = `
        <strong class="qd-score-num">${formatScore(score)}</strong>
        <span class="qd-score-max">/ ${formatScore(max)} 分</span>
        ${deltaHtml}
      `;
  }

  const headBadgesHtml =
    item.state === 'done' || isManual
      ? `<span class="qd-route-pill route-${routeInfo.tone}">${escapeHtml(routeInfo.label)}</span>` +
        (r?.elapsedMs
          ? `<span class="qd-time">${formatDuration(r.elapsedMs)}</span>`
          : '')
      : '';

  const manualDiffHtml = isManual
    ? `<div class="qd-manual-banner">
            <span>已由教师定为 <strong>${formatScore(item.manualScore)} 分</strong>（AI 原判：${Number.isFinite(r?.score) ? `${formatScore(r.score)} 分` : '待核'}）</span>
            <button type="button" class="link-btn" data-action="restore-ai">恢复 AI 分</button>
          </div>`
    : '';

  let bodyHtml = '';
  if (item.state !== 'done' && !isManual) {
    bodyHtml = buildPendingBodyHtml(item);
  } else if (ctx.compact) {
    bodyHtml = buildCompactBodyHtml(item, breakdown);
  } else {
    bodyHtml = buildDetailedBodyHtml(item, breakdown, ctx.openDetails);
  }

  card.innerHTML = `
      <header class="qd-head">
        <div class="qd-title-group">
          <div class="qd-title-line">
            <span class="qd-num">第 ${escapeHtml(item.questionDef.question)} 题</span>
            ${item.questionDef.title ? `<span class="qd-title" title="${escapeHtml(item.questionDef.title)}">${escapeHtml(item.questionDef.title)}</span>` : ''}
          </div>
          <div class="qd-meta-line">${headBadgesHtml}</div>
        </div>
        <div class="qd-score-box">${scoreValueHtml}</div>
      </header>
      ${manualDiffHtml}
      ${buildCardFooterHtml(item, ctx)}
      <div class="qd-body">${bodyHtml}</div>
    `;

  card.addEventListener('pointerenter', () => ctx.highlightHover(item.id));
  card.addEventListener('pointerleave', () => ctx.highlightHover(null));
  card.addEventListener('click', (e) => {
    if (e.target.closest('button, select, summary, input, a')) return;
    ctx.selectQuestion(item.id, { scrollCard: false });
  });

  for (const btn of card.querySelectorAll('.qd-score-btn')) {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      ctx.setManualScore(item.id, Number(btn.dataset.score));
    });
  }
  const scoreSel = card.querySelector('.qd-score-select');
  if (scoreSel) {
    scoreSel.addEventListener('change', (e) => {
      const val = Number(e.target.value);
      if (Number.isFinite(val)) ctx.setManualScore(item.id, val);
    });
  }

  card
    .querySelector('[data-action="restore-ai"]')
    ?.addEventListener('click', (e) => {
      e.stopPropagation();
      ctx.clearManualScore(item.id);
    });
  card
    .querySelector('[data-action="preview-crop"]')
    ?.addEventListener('click', (e) => {
      e.stopPropagation();
      ctx.onPreviewCrop(item);
    });
  for (const btn of card.querySelectorAll('[data-action="deep-review"]')) {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      ctx.onDeepReview(item);
    });
  }
  card
    .querySelector('[data-action="regrade"]')
    ?.addEventListener('click', (e) => {
      e.stopPropagation();
      ctx.onRegrade(item);
    });

  for (const det of card.querySelectorAll('details[data-detail-key]')) {
    det.addEventListener('toggle', () => {
      const key = det.dataset.detailKey;
      ctx.setDetailOpen(key, Boolean(det.open));
    });
  }

  return card;
}

export function renderPopoverCard(
  popoverEl,
  item,
  ctx,
  doc = globalThis.document,
) {
  void doc;
  if (!popoverEl) return;
  const r = item.result;
  const currentScore = ctx.effectiveScore(item);
  const scoreOpts = buildScoreOptions(
    Number(item.questionDef.maxScore),
    Number(item.questionDef.scoreStep || 1),
  );
  const breakdown = resolvePointBreakdown(item);
  const isSingleModel =
    r?.executionStrategy === 'single-model' || r?.route === 'single_model';
  const canDeepReview =
    !isSingleModel &&
    item.state === 'done' &&
    r &&
    r.route !== 'error' &&
    !r.review &&
    !r.carbon;
  const singleCompareHintHtml = isSingleModel
    ? `<button type="button" class="btn-mini secondary" disabled title="需另配复核模型">需另配复核模型</button>`
    : '';

  const stageRows = [];
  if (r?.decision) {
    const conf = Number.isFinite(r.decision.confidence)
      ? formatPercent(r.decision.confidence, 1)
      : '—';
    stageRows.push(`快判：${formatScore(r.decision.score)} 分（${conf}）`);
  }
  if (r?.review) {
    stageRows.push(
      `复核：${formatScore(r.review.score)} 分（${formatPercent(r.review.confidence, 1)}）`,
    );
  }
  if (r?.carbon) {
    stageRows.push(
      `终审：${formatScore(r.carbon.score)} 分（${formatPercent(r.carbon.confidence, 1)}）`,
    );
  }

  const pointHtml = breakdown.length
    ? `<div class="pop-points-detail">${breakdown
        .map((row) => {
          const m = pointStatusMeta(row.status);
          return `<div class="pop-pt-row">
              <span class="pt-pill pt-${m.cls}">${m.sym} ${escapeHtml(row.label)}</span>
              ${row.note ? `<span class="pop-pt-note">${escapeHtml(row.note)}</span>` : ''}
            </div>`;
        })
        .join('')}</div>`
    : '';

  const reasonText = hasDetailedTextReason(r)
    ? r.fullReason
    : buildFastPassSummary(item, breakdown);
  const popScoreControl =
    scoreOpts.length <= 12
      ? `<div class="pop-score-btns">
          ${scoreOpts
            .map(
              (val) =>
                `<button type="button" class="pop-score-btn ${currentScore === val ? 'active' : ''}" data-score="${val}">${val}</button>`,
            )
            .join('')}
        </div>`
      : `<select class="qd-score-select pop-score-select" aria-label="快速改分">
          <option value="" ${currentScore === null ? 'selected' : ''}>选择分数…</option>
          ${scoreOpts
            .map(
              (val) =>
                `<option value="${val}" ${currentScore === val ? 'selected' : ''}>${val} 分</option>`,
            )
            .join('')}
        </select>`;

  popoverEl.innerHTML = `
      <div class="pop-head">
        <div>
          <strong>第 ${escapeHtml(item.questionDef.question)} 题</strong>
          ${item.questionDef.title ? `<span class="pop-sub">${escapeHtml(item.questionDef.title)}</span>` : ''}
        </div>
        <button type="button" class="pop-close" aria-label="关闭">✕</button>
      </div>
      <div class="pop-scores">
        <span class="pop-label">快速改分</span>
        ${popScoreControl}
      </div>
      ${pointHtml}
      <p class="pop-reason ${reasonText ? '' : 'muted'}">${escapeHtml(reasonText || r?.resolution || item.stageText)}</p>
      ${r?.transcription ? `<p class="pop-trans"><strong>识别：</strong>${escapeHtml(r.transcription)}</p>` : ''}
      ${stageRows.length ? `<p class="pop-stages">${escapeHtml(stageRows.join(' · '))}</p>` : ''}
      <div class="pop-foot">
        <div class="pop-foot-actions">
          <button type="button" class="btn-mini ghost" data-action="preview-crop">看切图</button>
          ${canDeepReview ? `<button type="button" class="btn-mini secondary" data-action="deep-review">复核详解</button>` : ''}
          ${singleCompareHintHtml}
          <button type="button" class="btn-mini secondary" data-action="regrade">${isSingleModel ? '主评试判' : '重评'}</button>
        </div>
        ${r?.elapsedMs ? `<span class="pop-ms">${formatDuration(r.elapsedMs)}</span>` : ''}
      </div>
    `;

  popoverEl.hidden = false;
  const bx = item.box.x + item.box.w;
  const by = item.box.y;
  const alignRight = bx > 0.62;
  popoverEl.style.left = alignRight
    ? 'auto'
    : `${Math.min(58, (item.box.x + item.box.w) * 100 + 1)}%`;
  popoverEl.style.right = alignRight
    ? `${Math.max(2, (1 - item.box.x) * 100 + 1)}%`
    : 'auto';
  popoverEl.style.top = `${Math.max(2, Math.min(58, by * 100))}%`;

  popoverEl
    .querySelector('.pop-close')
    ?.addEventListener('click', () => ctx.closePopover());
  for (const btn of popoverEl.querySelectorAll('.pop-score-btn')) {
    btn.addEventListener('click', () => {
      ctx.setManualScore(item.id, Number(btn.dataset.score));
    });
  }
  popoverEl
    .querySelector('.pop-score-select')
    ?.addEventListener('change', (e) => {
      const val = Number(e.target.value);
      if (Number.isFinite(val)) ctx.setManualScore(item.id, val);
    });
  popoverEl
    .querySelector('[data-action="preview-crop"]')
    ?.addEventListener('click', () => {
      ctx.onPreviewCrop(item);
    });
  popoverEl
    .querySelector('[data-action="deep-review"]')
    ?.addEventListener('click', () => {
      ctx.onDeepReview(item);
    });
  popoverEl
    .querySelector('[data-action="regrade"]')
    ?.addEventListener('click', () => {
      ctx.onRegrade(item);
    });
}
