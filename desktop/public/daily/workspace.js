import { MODE_LABELS } from './decision-view.js';
import { shortStrategyLabel } from './vision-strategy.js';
import { isQueued } from './cross-review.js';
import { isValidNormalizedPoint, positionBlanks } from './output.js';

export const needsTeacher = (b) => b.score == null && !isQueued(b);

// A page may have both queued and teacher-only blanks. Neither is settled,
// whereas missing print coordinates alone do not hold up the teacher's score.
export function dailyProgress(pages, records, positions, pairing) {
  const progress = {
    graded: 0,
    settled: 0,
    teacherPages: 0,
    teacherBlanks: 0,
    queuedPages: 0,
    queuedBlanks: 0,
    unplacedPages: 0,
    unplacedBlanks: 0,
    reviewPages: 0,
    labels: new Map(),
  };
  for (const page of pages) {
    const rows = positionBlanks(records.get(page.name), positions[page.side]);
    if (!rows?.length) continue;
    const queued = rows.filter(isQueued).length;
    const teacher = rows.filter(needsTeacher).length;
    const unplaced = rows.filter((b) => !isValidNormalizedPoint([b.x, b.y])).length;
    const blocked = pairing.blocked && pairing.affected.has(page.paperNumber);
    if (!queued) progress.graded++;
    if (!queued && !teacher && !blocked) progress.settled++;
    if (queued) progress.queuedPages++;
    if (teacher) progress.teacherPages++;
    if (unplaced) progress.unplacedPages++;
    if (queued || teacher || unplaced) progress.reviewPages++;
    progress.queuedBlanks += queued;
    progress.teacherBlanks += teacher;
    progress.unplacedBlanks += unplaced;
    const label = [
      blocked && '配对待核',
      teacher && '分数待核 ' + teacher + ' 空',
      queued && '等待复核',
      !blocked && !teacher && !queued && '已定分',
      unplaced && '待定位',
    ].filter(Boolean).join(' · ');
    progress.labels.set(page, label);
  }
  return progress;
}

const panels = {
  Scan: 'scanPanel',
  Rules: 'rulesPanel',
  Mode: 'modePanel',
  Print: 'printing',
};
const layouts = {
  front: '双面 · 正面先扫',
  back: '双面 · 背面先扫',
  single: '单面 · 正面',
  'single-back': '单面 · 背面',
};

export function createWorkspace({
  $,
  bind,
  refresh,
  cancelPlacement,
  navigate,
}) {
  let marking = false;
  let pendingOnly = false;
  let lastPage;
  function showSettings(tab) {
    for (const [name, id] of Object.entries(panels))
      $(id).hidden = name !== tab;
    $('setup').hidden = tab === 'Print';
    $('configNote').classList.toggle('error', false);
    $('configNote').textContent = '';
  }
  const openPanel = (tab) => navigate('settings', tab.toLowerCase());
  const closePanel = () => navigate('daily');
  for (const tab of Object.keys(panels))
    bind('show' + tab, 'click', () => openPanel(tab));
  bind('finishSettings', 'click', closePanel);
  bind('browseScan', 'click', () => $('pick').click());
  bind('startPick', 'click', () => $('pick').click());
  bind('enterPath', 'click', () => {
    openPanel('Scan');
    $('path').focus();
  });
  bind('setupRules', 'click', () => openPanel('Rules'));
  bind('editPositions', 'click', () => {
    closePanel();
    setMarking(true);
  });
  bind('markMode', 'click', () => setMarking(!marking));
  function setMarking(on) {
    marking = on;
    pendingOnly = false;
    cancelPlacement();
    refresh();
  }
  bind('pendingOnly', 'click', () => {
    pendingOnly = !pendingOnly;
    cancelPlacement();
    refresh();
  });

  function update({
    folder,
    page,
    blanks,
    mode,
    busy,
    progress,
    pages,
    ready,
    threshold,
    trial,
    canTrial,
    thresholdVisible,
    visionStrategy,
    inkEnabled = false,
  }) {
    if (page !== lastPage) {
      lastPage = page;
      pendingOnly = false;
      $('scanScroll').scrollTop = $('results').scrollTop = 0;
    }
    const count = blanks?.filter(needsTeacher).length || 0;
    if (!count) pendingOnly = false;
    const { settled, teacherPages, teacherBlanks: total, unplacedPages, unplacedBlanks } = progress;
    for (const id of [
      'startPick',
      'pick',
      'enterPath',
      'setupRules',
      'showMode',
      'showScan',
      'showRules',
      'showPrint',
      'markMode',
      'pendingOnly',
    ]) {
      $(id).disabled = busy;
    }
    $('dailyDirectory').textContent = folder || '尚未选择扫描文件夹';
    $('dailyDirectory').title = folder;
    $('pick').hidden = !folder;
    $('folderName').textContent =
      folder.split(/[\\/]/).filter(Boolean).at(-1) || '选择文件夹';
    $('pick').title = folder ? '更换文件夹 · ' + folder : '选择扫描文件夹';
    const scope = $('scopeGroup').hidden
      ? ''
      : { front: ' · 只批正面', back: ' · 只批背面' }[$('batchSide').value] ||
        '';
    $('scanLabel').textContent =
      (layouts[$('first').value] || '扫描方式') + scope;
    const showThreshold =
      typeof thresholdVisible === 'boolean'
        ? thresholdVisible
        : mode !== 'detail';
    const showTrial =
      typeof canTrial === 'boolean' ? canTrial : mode !== 'detail';
    $('thresholdLabel').hidden = !showThreshold;
    $('tryDecision').hidden = !showTrial;
    $('modeLabel').textContent =
      '批阅设置 · ' +
      (visionStrategy
        ? shortStrategyLabel(visionStrategy)
        : MODE_LABELS[mode] +
          (mode === 'detail' ? '' : ' ' + threshold.toFixed(2)));
    $('ruleBadge').textContent = ready ? $('ruleCount').textContent : '待设置';
    $('showRules').classList.toggle('missing', !!page && !ready);
    $('meter').max = pages.length || 1;
    $('meter').value = settled;
    const done = pages.length > 0 && settled === pages.length;
    $('dailySettled').textContent =
      (done ? '定分完成 ' : '已定分 ') + settled + ' / ' + pages.length + ' 页';
    $('dailySettled').classList.toggle('is-ready', done);
    $('dailyPending').hidden = !total;
    $('dailyPending').textContent = '教师待核 ' + teacherPages + ' 页 / ' + total + ' 空';
    $('dailyUnplaced').hidden = !unplacedBlanks;
    $('dailyUnplaced').textContent =
      '待定位 ' + unplacedPages + ' 页 / ' + unplacedBlanks + ' 空';
    const pendingLabel = inkEnabled ? '待定分' : '待核';
    $('scoreReview').textContent =
      total ? '下一处' + pendingLabel + ' · ' + total + ' 空 →' : '暂无' + pendingLabel;
    $('scoreReview').disabled = busy || total === 0;
    $('dailyReviewHint').hidden = !count;
    $('scoreTools').hidden = trial || !blanks;
    $('pendingOnly').textContent = '仅看' + pendingLabel + ' · ' + count;
    $('pendingOnly').disabled ||= !count;
    $('pendingOnly').setAttribute('aria-pressed', String(pendingOnly));
    $('positionTools').hidden = !marking || trial || !blanks;
    $('markMode').textContent = marking ? '结束定位' : '调整落笔位置';
    $('markMode').setAttribute('aria-pressed', String(marking));
    $('editPositions').disabled = !blanks || busy || trial;
    $('results').hidden = trial;
    $('emptyScan').hidden = !!page;
    $('resultIntro').hidden = trial || !!blanks;
    $('setupRules').hidden = !page || ready;
    $('ruleBadge').title = $('ruleCount').textContent;
    $('introTitle').textContent = !page
      ? '等待载入试卷'
      : !ready
        ? '核对评分表'
        : '本页尚未批阅';
    $('introText').textContent = !page
      ? '打开文件夹后，可导入评分表或从参考答案生成。'
      : !ready
        ? $('ruleCount').textContent + '。请补全本批次使用的评分表。'
        : '可先批阅本页，或连续批阅所有未评页。';
  }
  return {
    openPanel,
    showSettings,
    update,
    showReviewItem(missingPosition) {
      pendingOnly = false;
      marking = missingPosition;
      cancelPlacement();
    },
    get marking() {
      return marking;
    },
    get pendingOnly() {
      return pendingOnly;
    },
  };
}
