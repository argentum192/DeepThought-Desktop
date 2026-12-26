// Export dialog view: renders ONLY fields supplied by the server report; never derives
// front/back pairing or class averages locally, and performs no network or persistence I/O.

import { escapeHtml, formatScore } from '../overlay/format.js';

export function createExportView({ getElement, doc = null } = {}) {
  const subEl = () => getElement('exportDialogSub');
  const statsEl = () => getElement('exportStatsRow');
  const wrapEl = () => getElement('exportTableWrap');
  const getDoc = () => doc || globalThis.document;

  function setLoading(message) {
    const el = subEl();
    if (el) el.textContent = message;
  }

  function setMessage(message) {
    const el = subEl();
    if (el) el.textContent = message;
  }

  function showSaveFailed() {
    statsEl()?.replaceChildren?.();
    const wrap = wrapEl();
    if (wrap) {
      wrap.innerHTML = '<div class="detail-empty">成绩尚未保存，请重试（旧汇总已隐藏，可点击“刷新汇总”重试）。</div>';
    }
  }

  function renderError(message) {
    statsEl()?.replaceChildren?.();
    const el = subEl();
    if (el) el.textContent = `汇总失败：${message}`;
    const wrap = wrapEl();
    if (wrap) wrap.innerHTML = `<div class="detail-empty">${escapeHtml(message)}</div>`;
  }

  function renderReport({ report, folderName = '当前目录', onJumpFile = () => {} }) {
    const sub = subEl();
    const stats = statsEl();
    const wrap = wrapEl();
    if (!wrap || !report) return;
    const s = report.stats;
    const completed = s.fullGradedPapers ?? s.gradedPapers;

    if (sub) {
      sub.textContent = `${folderName || '当前目录'} · 共 ${s.totalFiles} 页 · 已完成 ${completed} 份 · 待核 ${s.pendingPapers || 0} 份 · 部分已评 ${s.partialPapers || 0} 份 · 未评 ${s.totalPapers - s.gradedPapers} 份。班级统计仅计已完成试卷，其他行显示已得分。`;
    }

    const chips = [
      { label: '试卷份数', value: `${s.totalPapers} 份` },
      { label: report.isPairedMode === false ? '单面完整' : '正反齐全', value: `${s.completePapers} 份`, accent: s.completePapers > 0 },
      { label: '已完成', value: `${completed} 份`, accent: completed > 0 },
      { label: '平均总分', value: Number.isFinite(s.avgTotal) ? `${s.avgTotal} 分` : '—', accent: true },
      { label: '最高 / 最低', value: Number.isFinite(s.maxEarned) ? `${s.maxEarned} / ${s.minEarned}` : '—' },
    ];
    if (stats) {
      stats.replaceChildren(
        ...chips.map((c) => {
          const span = getDoc().createElement('span');
          span.className = `export-stat-chip${c.accent ? ' is-accent' : ''}${c.warn ? ' is-warn' : ''}`;
          span.innerHTML = `${escapeHtml(c.label)}<strong>${escapeHtml(c.value)}</strong>`;
          return span;
        }),
      );
    }

    if (!report.papers.length) {
      wrap.innerHTML = '<div class="detail-empty">暂无可汇总的试卷记录。请先打开扫描文件夹并识别试卷或完成阅卷。</div>';
      return;
    }

    const headers = [
      '试卷序号',
      '完整性',
      '状态',
      '总分',
      '得分率',
      ...(report.hasFrontBackSplit ? ['正面', '背面'] : []),
      ...report.columns.map((c) => c.header),
      '关联文件',
    ];
    const thead = `<thead><tr>${headers.map((h) => `<th>${escapeHtml(h)}</th>`).join('')}</tr></thead>`;
    const bodyRows = report.papers.map((p) => {
      const codeCell = `<td class="col-code" data-jump-file="${escapeHtml(p.frontFile || p.backFile || p.otherFiles[0] || '')}" title="点击跳转到此试卷">${escapeHtml(p.paperCode || p.displayCode)}</td>`;
      const compCls = p.completeness === '正反齐全' || p.completeness === '单面' ? '' : 'col-warn';
      const statusCls = p.gradingStatus.startsWith('待核') ? 'col-warn' : '';
      const totalTxt = Number.isFinite(p.totalScore)
        ? `${formatScore(p.totalScore)}${p.maxTotal ? `/${formatScore(p.maxTotal)}` : ''}`
        : '—';
      const rateTxt = Number.isFinite(p.scoreRate) ? `${p.scoreRate.toFixed(1)}%` : '—';
      const fbCells = report.hasFrontBackSplit
        ? [
            `<td>${Number.isFinite(p.frontScore) ? formatScore(p.frontScore) : '—'}</td>`,
            `<td>${Number.isFinite(p.backScore) ? formatScore(p.backScore) : '—'}</td>`,
          ].join('')
        : '';
      const qCells = report.columns
        .map((c) => {
          const cell = p.questionScores[c.key];
          if (!cell) return '<td>—</td>';
          if (!Number.isFinite(cell.score)) return '<td class="col-warn">待核</td>';
          return `<td>${formatScore(cell.score)}${cell.manual ? '*' : ''}</td>`;
        })
        .join('');
      const filesTxt = [p.frontFile, p.backFile, ...(p.otherFiles || [])].filter(Boolean).join(' / ');
      return `<tr>${codeCell}<td class="${compCls}">${escapeHtml(p.completeness)}</td><td class="${statusCls}">${escapeHtml(p.gradingStatus)}</td><td class="col-total">${escapeHtml(totalTxt)}</td><td>${escapeHtml(rateTxt)}</td>${fbCells}${qCells}<td class="col-file" title="${escapeHtml(filesTxt)}">${escapeHtml(filesTxt)}</td></tr>`;
    });

    if (completed > 0) {
      const fbEmpty = report.hasFrontBackSplit ? '<td>—</td><td>—</td>' : '';
      const qAvgCells = report.columns
        .map((c) => {
          const avg = s.questionAverages[c.key]?.avg;
          return `<td>${Number.isFinite(avg) ? avg : '—'}</td>`;
        })
        .join('');
      bodyRows.push(
        `<tr class="is-summary-row"><td>班级平均</td><td>已完成 ${completed} 份</td><td>—</td><td>${Number.isFinite(s.avgTotal) ? s.avgTotal : '—'}</td><td>${Number.isFinite(s.avgRate) ? `${s.avgRate.toFixed(1)}%` : '—'}</td>${fbEmpty}${qAvgCells}<td></td></tr>`,
      );
    }

    wrap.innerHTML = `<table class="export-table">${thead}<tbody>${bodyRows.join('')}</tbody></table>`;
    for (const td of wrap.querySelectorAll('[data-jump-file]')) {
      td.addEventListener('click', () => onJumpFile(td.dataset.jumpFile));
    }
  }

  return {
    getDialog: () => getElement('exportScoreDialog'),
    open(dlg) {
      if (dlg && typeof dlg.showModal === 'function' && !dlg.open) dlg.showModal();
    },
    close(dlg) {
      if (dlg && dlg.open && typeof dlg.close === 'function') dlg.close();
    },
    setLoading,
    setMessage,
    showSaveFailed,
    renderError,
    renderReport,
  };
}
