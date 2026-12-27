// Detailed Score Overlay & Right-Hand Grading Breakdown Controller.
// Thin orchestrator over grading/session, overlay/format, overlay/detail-card and overlay/paper-layer.

import { createGradingSession } from './grading/session.js';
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
  normalizeDetailFilter,
  loadSavedDetailFilter,
  saveDetailFilter,
} from './overlay/format.js';
export {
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
  DETAIL_FILTER_STORAGE_KEY,
  VALID_DETAIL_FILTERS,
  normalizeDetailFilter,
  loadSavedDetailFilter,
  saveDetailFilter,
} from './overlay/format.js';
import {
  buildQuestionCard as buildQuestionCardView,
  buildPendingBodyHtml as buildPendingBodyHtmlView,
  buildCompactBodyHtml as buildCompactBodyHtmlView,
  buildDetailedBodyHtml as buildDetailedBodyHtmlView,
  buildStageRowHtml as buildStageRowHtmlView,
  buildCardFooterHtml as buildCardFooterHtmlView,
  renderPopoverCard,
} from './overlay/detail-card.js';
import {
  renderPaperLayer as renderPaperLayerView,
  setHoverHighlight,
} from './overlay/paper-layer.js';

export class ScoreOverlay {
  constructor({
    layerEl,
    popoverEl,
    detailPaneEl = null,
    detailListEl = null,
    detailOverviewEl = null,
    detailMetaEl = null,
    detailFilterEl = null,
    initialFilter = null,
    storage = globalThis?.localStorage ?? null,
    onFilterChange = () => {},
    onOverrideScore = () => {},
    onRegrade = () => {},
    isSingleModel = () => false,
    onDeepReview = () => {},
    onPreviewCrop = () => {},
    onDetailsRendered = () => {},
    onSelectChange = () => {},
    session = null,
  }) {
    this.layerEl = layerEl;
    this.popoverEl = popoverEl;
    this.detailPaneEl = detailPaneEl;
    this.detailListEl = detailListEl;
    this.detailOverviewEl = detailOverviewEl;
    this.detailMetaEl = detailMetaEl;
    this.detailFilterEl = detailFilterEl;
    this.storage = storage;

    this.onFilterChange = onFilterChange;
    this.onOverrideScore = onOverrideScore;
    this.onRegrade = onRegrade;
    this.isSingleModel = isSingleModel;
    this.onDeepReview = onDeepReview;
    this.onPreviewCrop = onPreviewCrop;
    this.onDetailsRendered = onDetailsRendered;
    this.onSelectChange = onSelectChange;

    this.session = session || createGradingSession();
    this.openId = null; // fallback floating popover when detail pane is collapsed
    this.selectedId = null;
    this.preferredFilter =
      initialFilter !== null
        ? normalizeDetailFilter(initialFilter)
        : loadSavedDetailFilter(this.storage);
    this.filter = this.preferredFilter; // 'all' | 'attention' | 'unresolved'
    this.compact = false; // default: detailed expanded cards
    this.detailCollapsed = false;
    this.openDetails = new Set();
    this.paperMeta = { templateName: '', sourceFile: '', paperIndex: 1, totalMs: null };

    // Close popover when clicking outside
    this._docPointerHandler = null;
    this._onFilterClick = null;
    this._globalBound = false;
    this._filterBound = false;
    this.bindGlobalListeners();
  }

  setPaperMeta(meta = {}) {
    this.paperMeta = { ...this.paperMeta, ...meta };
    this.renderDetailHeaderMeta();
  }

  setDetailCollapsed(collapsed) {
    this.detailCollapsed = Boolean(collapsed);
    if (!this.detailCollapsed) this.closePopover();
  }

  setCompact(compact) {
    this.compact = Boolean(compact);
    this.renderDetailPane();
  }

  syncFilterChips(counts = null) {
    if (!this.detailFilterEl) return;
    const baseLabels = {
      all: '全部',
      attention: '扣分/待核',
      unresolved: '仅待核',
    };
    for (const btn of this.detailFilterEl.querySelectorAll('[data-filter]')) {
      const key = btn.dataset.filter;
      const isActive = this.filter === key;
      btn.classList.toggle('active', isActive);
      btn.setAttribute?.('aria-selected', String(isActive));
      if (counts) {
        btn.textContent = `${baseLabels[key]} (${counts[key] ?? 0})`;
      }
    }
  }

  setFilter(filter, { persist = true, notify = true } = {}) {
    const normalized = normalizeDetailFilter(filter, '');
    if (!normalized) return;
    const changed = this.filter !== normalized || (persist && this.preferredFilter !== normalized);
    this.filter = normalized;
    if (persist) {
      this.preferredFilter = normalized;
      saveDetailFilter(normalized, this.storage);
    }
    this.syncFilterChips();
    this.renderDetailPane();
    if (notify && persist && changed) {
      this.onFilterChange(normalized);
    }
  }

  get items() {
    return this.session.getRows();
  }

  setQuestions(items) {
    this.closePopover();
    this.selectedId = items[0]?.questionDef?.id || null;
    this.openDetails.clear();
    this.filter = this.preferredFilter;
    this.paperMeta.totalMs = null;
    this.session.setQuestions(items);
    this.render();
  }

  updateStage(id, stageText, stage = 'decision') {
    if (this.session.updateStage(id, stageText, stage)) this.render();
  }

  setResult(id, result) {
    if (!this.session.setResult(id, result)) return;
    this.render();
    if (this.openId === id) this.openPopover(id);
  }

  setManualScore(id, score) {
    if (!this.session.setManualScore(id, score)) return;
    this.render();
    const item = this.session.findRow(id);
    this.onOverrideScore(id, item.manualScore, this.computeTotals());
    if (this.openId === id) this.openPopover(id);
  }

  clearManualScore(id) {
    this.setManualScore(id, null);
  }

  restoreBatch({ items = [], resultsById = {}, manualScoresById = {}, paperMeta = {} } = {}) {
    this.session.restore({ items, resultsById, manualScoresById });
    const rows = this.session.getRows();
    this.selectedId = rows[0]?.questionDef?.id || null;
    this.openDetails.clear();
    this.filter = this.preferredFilter;
    this.openId = null;
    if (this.popoverEl) this.popoverEl.hidden = true;
    this.paperMeta = { ...this.paperMeta, ...paperMeta };
    this.render();
  }

  effectiveScore(item) {
    return this.session.effectiveScore(item);
  }

  computeTotals() {
    return this.session.computeTotals();
  }

  questionTone(item) {
    const isManual = Number.isFinite(item.manualScore);
    if (item.state !== 'done' && !isManual) return 'pending';
    const score = this.effectiveScore(item);
    const max = Number(item.questionDef.maxScore);
    if (!Number.isFinite(score)) return 'warn';
    if (score >= max) return 'full';
    if (score === 0) return 'zero';
    return 'deduct';
  }

  highlightHover(id) {
    setHoverHighlight({ layerEl: this.layerEl, detailListEl: this.detailListEl, id });
  }

  selectQuestion(id, { scrollCard = false, openPopoverIfCollapsed = false } = {}) {
    this.selectedId = id;
    if (this.layerEl) {
      for (const el of this.layerEl.querySelectorAll('.q-region')) {
        el.classList.toggle('selected', el.dataset.qid === id);
      }
    }
    if (this.detailListEl) {
      const escapedId =
        typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
          ? CSS.escape(id)
          : String(id).replace(/"/g, '\\"');
      let targetCard = this.detailListEl.querySelector(`.q-detail-card[data-qid="${escapedId}"]`);
      if (!targetCard && this.filter !== 'all') {
        // Temporarily widen the current paper view so the clicked question can be revealed
        // without overwriting the user's remembered preferredFilter.
        this.filter = 'all';
        this.renderDetailPane();
        targetCard = this.detailListEl.querySelector(`.q-detail-card[data-qid="${escapedId}"]`);
      }
      for (const card of this.detailListEl.querySelectorAll('.q-detail-card')) {
        card.classList.toggle('selected', card.dataset.qid === id);
      }
      if (scrollCard && targetCard && !this.detailCollapsed) {
        targetCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    }
    if (this.detailCollapsed && openPopoverIfCollapsed) {
      if (this.openId === id) this.closePopover();
      else this.openPopover(id);
    }
    this.onSelectChange(id);
  }

  render() {
    this.renderPaperLayer();
    this.renderDetailPane();
  }

  renderPaperLayer() {
    renderPaperLayerView({
      layerEl: this.layerEl,
      items: this.session.getRows(),
      selectedId: this.selectedId,
      openId: this.openId,
      effectiveScore: (it) => this.effectiveScore(it),
      questionTone: (it) => this.questionTone(it),
      onHighlight: (id) => this.highlightHover(id),
      onSelect: (id, opts) => this.selectQuestion(id, opts),
      doc: globalThis.document,
    });
  }

  renderDetailHeaderMeta() {
    if (!this.detailMetaEl) return;
    const parts = [];
    if (this.paperMeta.templateName) parts.push(this.paperMeta.templateName);
    if (this.paperMeta.sourceFile) parts.push(this.paperMeta.sourceFile);
    else if (this.paperMeta.paperIndex) parts.push(`第 ${this.paperMeta.paperIndex} 份`);
    if (this.items.length) parts.push(`共 ${this.items.length} 题`);
    if (this.paperMeta.totalMs) parts.push(`耗时 ${(this.paperMeta.totalMs / 1000).toFixed(1)}s`);
    this.detailMetaEl.textContent = parts.join(' · ') || '等待评分结果…';
  }

  renderDetailPane() {
    if (!this.detailListEl) return;
    const prevScroll = this.detailListEl.scrollTop;

    this.renderDetailHeaderMeta();

    const totals = this.computeTotals();
    const attentionCount = totals.partialCount + totals.zeroCount + totals.unresolved;

    // 1. Overview Bar
    if (this.detailOverviewEl) {
      const donePct = totals.totalCount
        ? Math.round((totals.doneCount / totals.totalCount) * 100)
        : 0;
      const earnedPct = totals.max > 0 ? Math.min(100, (totals.earned / totals.max) * 100) : 0;
      const deductedPct =
        totals.max > 0 ? Math.min(100 - earnedPct, (totals.deducted / totals.max) * 100) : 0;
      const unresolvedMax = this.items.reduce(
        (s, it) =>
          it.state === 'done' && !Number.isFinite(this.effectiveScore(it))
            ? s + (Number(it.questionDef.maxScore) || 0)
            : s,
        0,
      );
      const unresolvedPct =
        totals.max > 0
          ? Math.min(100 - earnedPct - deductedPct, (unresolvedMax / totals.max) * 100)
          : 0;

      const rateText = totals.rate !== null ? `得分率 ${totals.rate.toFixed(1)}%`
        : totals.unresolved ? '尚未定分' : `评分进度 ${donePct}%`;
      const deductSummary =
        totals.doneCount === 0
          ? '正在评分…'
          : totals.unresolved > 0
            ? `${totals.unresolved} 题待核`
            : totals.deducted === 0 && totals.doneCount === totals.totalCount
              ? '全部满分'
              : `共扣 ${formatScore(totals.deducted)} 分`;

      this.detailOverviewEl.innerHTML = `
        <div class="overview-score-line">
          <span class="overview-big">
            ${totals.rate === null ? '<small>已得</small>' : ''}
            <strong>${totals.doneCount > totals.unresolved ? formatScore(totals.earned) : '--'}</strong>
            <small>${totals.rate === null ? '' : '/ ' + formatScore(totals.max)} 分</small>
          </span>
          <span class="overview-sub">${escapeHtml(rateText)} · ${escapeHtml(deductSummary)}</span>
        </div>
        <div class="overview-bar" aria-hidden="true">
          <span class="ov-seg ov-earned" style="width:${earnedPct.toFixed(1)}%"></span>
          <span class="ov-seg ov-deduct" style="width:${deductedPct.toFixed(1)}%"></span>
          <span class="ov-seg ov-warn" style="width:${unresolvedPct.toFixed(1)}%"></span>
        </div>
        <div class="overview-pills">
          <span class="ov-pill tone-full">满分 ${totals.fullCount}</span>
          <span class="ov-pill tone-partial">部分 ${totals.partialCount}</span>
          <span class="ov-pill tone-zero">零分 ${totals.zeroCount}</span>
          <span class="ov-pill tone-warn ${totals.unresolved > 0 ? 'has-alert' : ''}">待核 ${totals.unresolved}</span>
          ${totals.manualCount > 0 ? `<span class="ov-pill tone-manual">已改分 ${totals.manualCount}</span>` : ''}
        </div>
      `;
    }

    // 2. Update Filter Chips
    this.syncFilterChips({
      all: totals.totalCount,
      attention: attentionCount,
      unresolved: totals.unresolved,
    });

    // 3. Filter items & render cards
    const visibleItems = this.items.filter((item) => {
      if (this.filter === 'all') return true;
      const tone = this.questionTone(item);
      if (this.filter === 'unresolved') return tone === 'warn';
      if (this.filter === 'attention')
        return tone === 'deduct' || tone === 'zero' || tone === 'warn';
      return true;
    });

    this.detailListEl.replaceChildren();

    if (!this.items.length) {
      this.detailListEl.innerHTML = `<div class="detail-empty">打开扫描文件夹或导入试卷图片后，此处将展示逐题详细打分依据、得分点明细与模型评分轨迹。</div>`;
      return;
    }

    if (!visibleItems.length) {
      const empty = document.createElement('div');
      empty.className = 'detail-empty';
      const isGrading = totals.doneCount < totals.totalCount;
      const targetLabel = this.filter === 'unresolved' ? '待人工核对' : '扣分或待核';
      const emptyMsg = isGrading
        ? `正在评分（已完成 ${totals.doneCount}/${totals.totalCount} 题），检出${targetLabel}题目后将自动显示在此处。`
        : this.filter === 'unresolved'
          ? '当前没有待人工核对的题目。'
          : '当前筛选条件下没有扣分或待核题目。';
      empty.innerHTML = `
        <p>${emptyMsg}</p>
        <button type="button" class="btn secondary btn-xs" data-action="reset-filter">查看全部 ${this.items.length} 道题</button>
      `;
      empty
        .querySelector('[data-action="reset-filter"]')
        ?.addEventListener('click', () => this.setFilter('all'));
      this.detailListEl.appendChild(empty);
      return;
    }

    for (const item of visibleItems) {
      this.detailListEl.appendChild(this.buildQuestionCard(item));
    }

    this.onDetailsRendered();
    this.detailListEl.scrollTop = prevScroll;
  }

  _cardContext() {
    return {
      singleModel: this.isSingleModel(),
      selectedId: this.selectedId,
      compact: this.compact,
      openDetails: this.openDetails,
      effectiveScore: (it) => this.effectiveScore(it),
      questionTone: (it) => this.questionTone(it),
      highlightHover: (id) => this.highlightHover(id),
      selectQuestion: (id, opts) => this.selectQuestion(id, opts),
      setManualScore: (id, score) => this.setManualScore(id, score),
      clearManualScore: (id) => this.clearManualScore(id),
      onPreviewCrop: (item) => this.onPreviewCrop(item),
      onDeepReview: (item) => this.onDeepReview(item),
      onRegrade: (item) => this.onRegrade(item),
      setDetailOpen: (key, open) => {
        if (open) this.openDetails.add(key);
        else this.openDetails.delete(key);
      },
      closePopover: () => this.closePopover(),
    };
  }

  buildQuestionCard(item) {
    return buildQuestionCardView(item, this._cardContext(), globalThis.document);
  }

  buildPendingBodyHtml(item) {
    return buildPendingBodyHtmlView(item);
  }

  buildCompactBodyHtml(item, breakdown) {
    return buildCompactBodyHtmlView(item, breakdown);
  }

  buildDetailedBodyHtml(item, breakdown) {
    return buildDetailedBodyHtmlView(item, breakdown, this.openDetails);
  }

  buildStageRowHtml(opts) {
    return buildStageRowHtmlView(opts);
  }

  buildCardFooterHtml(item) {
    return buildCardFooterHtmlView(item, this._cardContext());
  }

  // Fallback floating popover used when the teacher collapses the right detail pane
  openPopover(id) {
    const item = this.session.findRow(id);
    if (!item) return;
    this.openId = id;
    this.selectedId = id;
    this.renderPaperLayer();
    renderPopoverCard(this.popoverEl, item, this._cardContext(), globalThis.document);
  }

  closePopover() {
    if (!this.popoverEl) return;
    if (!this.openId && this.popoverEl.hidden) return;
    this.openId = null;
    this.popoverEl.hidden = true;
    this.renderPaperLayer();
  }

  bindGlobalListeners() {
    if (!this._globalBound && typeof document !== 'undefined') {
      this._docPointerHandler = (e) => {
        if (!this.openId) return;
        if (this.popoverEl?.contains(e.target)) return;
        if (e.target.closest?.('.q-badge') || e.target.closest?.('.q-region')) return;
        this.closePopover();
      };
      document.addEventListener('pointerdown', this._docPointerHandler);
      this._globalBound = true;
    }
    if (!this._filterBound && this.detailFilterEl) {
      this._onFilterClick = (e) => {
        const btn = e.target.closest?.('[data-filter]');
        if (!btn) return;
        this.setFilter(btn.dataset.filter);
      };
      this.detailFilterEl.addEventListener('click', this._onFilterClick);
      this._filterBound = true;
      this.syncFilterChips();
    }
  }

  disposeGlobalListeners() {
    if (this._globalBound && this._docPointerHandler && typeof document !== 'undefined' && document.removeEventListener) {
      document.removeEventListener('pointerdown', this._docPointerHandler);
    }
    if (this._filterBound && this.detailFilterEl?.removeEventListener && this._onFilterClick) {
      this.detailFilterEl.removeEventListener('click', this._onFilterClick);
    }
    this._docPointerHandler = null;
    this._onFilterClick = null;
    this._globalBound = false;
    this._filterBound = false;
  }

  dispose() {
    this.disposeGlobalListeners();
    this.openId = null;
    if (this.popoverEl) this.popoverEl.hidden = true;
  }
}
