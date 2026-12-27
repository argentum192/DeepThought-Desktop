import { MODE_LABELS } from './decision-view.js';
import { shortStrategyLabel } from './vision-strategy.js';
import { isQueued } from './cross-review.js';

export const needsTeacher = (b) => b.score == null && !isQueued(b);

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
    records,
    pages,
    ready,
    threshold,
    trial,
    canTrial,
    thresholdVisible,
    visionStrategy,
  }) {
    if (page !== lastPage) {
      lastPage = page;
      pendingOnly = false;
      $('scanScroll').scrollTop = $('results').scrollTop = 0;
    }
    const count = blanks?.filter(needsTeacher).length || 0;
    if (!count) pendingOnly = false;
    let total = 0,
      completed = 0;
    for (const bs of records.values()) {
      total += bs.filter(needsTeacher).length;
      if (!bs.some(isQueued)) completed++;
    }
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
    $('meter').value = completed;
    $('scoreReview').textContent =
      '分数待核 ' + total + ' 空' + (total ? ' →' : '');
    $('scoreReview').disabled = busy || total === 0;
    $('scoreTools').hidden = trial || !blanks;
    $('pendingOnly').textContent = '仅看待核 · ' + count;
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
    get marking() {
      return marking;
    },
    get pendingOnly() {
      return pendingOnly;
    },
  };
}
