// Queue list & chrome view: renders from data + callbacks only (no fetch, no persistence).

export function syncQueuePaneUi({ hasQueue, collapsed, getElement }) {
  const showPane = Boolean(hasQueue) && !collapsed;
  const pane = getElement('folderQueuePane');
  if (pane) pane.hidden = !showPane;

  for (const btnId of ['btnToggleQueuePane', 'btnToggleQueuePaneGraded']) {
    const btn = getElement(btnId);
    if (!btn) continue;
    btn.hidden = !hasQueue;
    btn.setAttribute?.('aria-expanded', String(showPane));
    btn.setAttribute?.('aria-controls', 'folderQueuePane');
    btn.title = showPane ? '收起扫描件列表' : '展开扫描件列表、核对首卷、并行批阅或导出成绩';
    btn.classList.toggle('active', showPane);
    btn.textContent = showPane ? '收起列表' : '待阅列表';
  }
}

export function renderQueueChrome({
  folderNameEl,
  watchBadgeEl,
  progressTextEl,
  filterBarEl,
  folder = {},
  autoWatch = true,
  model,
  filter = 'all',
}) {
  const isFolder = Boolean(folder.configured && !folder.missing);
  if (folderNameEl) {
    folderNameEl.textContent = isFolder
      ? folder.folderName || folder.displayPath
      : folder.configured && folder.missing
        ? '文件夹未找到'
        : `本地导入（${model.queueLength} 张）`;
    folderNameEl.title = isFolder ? folder.displayPath || '' : '';
  }

  if (watchBadgeEl) {
    watchBadgeEl.hidden = !(isFolder && autoWatch !== false);
  }

  if (progressTextEl) {
    progressTextEl.textContent = folder.missing
      ? folder.error || ''
      : `已评 ${model.gradedCount} / ${model.queueLength} 页 · 共 ${model.paperCount} 份`;
    progressTextEl.title = '已评包含待核页。所有题目都有有效分数后，该页计入已定分。';
  }

  if (filterBarEl?.querySelectorAll) {
    for (const btn of filterBarEl.querySelectorAll('[data-qfilter]')) {
      const key = btn.dataset.qfilter;
      btn.classList.toggle('active', filter === key);
      btn.setAttribute?.('aria-selected', String(filter === key));
      const count = key === 'all' ? model.queueLength : model[key + 'Count'];
      const label = { all: '全部', graded: '已评', ungraded: '未评', pending: '待核', finalized: '已定分' }[key];
      btn.textContent = `${label} (${count})`;
    }
  }
}

function makeFlatItemNode(doc, row, gradingBusy, onOpenItem) {
  const { item, fullIndex, isActive, cached, meta } = row;
  const isGradingThis = isActive && gradingBusy;
  const btn = doc.createElement('button');
  btn.type = 'button';
  btn.className = `queue-item${isActive ? ' active' : ''}${cached ? ' is-graded' : ''}`;
  btn.dataset.fkey = item.key;

  let badgeText = '待评';
  let badgeCls = 'qbadge-wait';
  if (isGradingThis) {
    badgeText = '评分中';
    badgeCls = 'qbadge-busy';
  } else if (cached) {
    if (cached.totals.unresolved > 0) {
      badgeText = `${cached.totals.unresolved} 题待核`;
      badgeCls = 'qbadge-warn';
    } else if (cached.totals.earned >= cached.totals.max && cached.totals.max > 0) {
      badgeText = `${cached.totals.earned}/${cached.totals.max}`;
      badgeCls = 'qbadge-full';
    } else {
      badgeText = `${cached.totals.earned}/${cached.totals.max}`;
      badgeCls = 'qbadge-deduct';
    }
  }

  const idxEl = doc.createElement('span');
  idxEl.className = 'queue-idx';
  idxEl.textContent = `#${fullIndex + 1}`;

  const nameEl = doc.createElement('span');
  nameEl.className = 'queue-name';
  nameEl.textContent = item.name;
  nameEl.title = item.name;

  const pillEl = doc.createElement('span');
  pillEl.className = `queue-badge ${badgeCls}`;
  pillEl.textContent = badgeText;

  btn.appendChild(idxEl);
  if (meta?.matchedSide === 'front' || meta?.matchedSide === 'back') {
    const sideTag = doc.createElement('span');
    sideTag.className = `queue-tag ${meta.matchedSide === 'front' ? 'tag-front' : 'tag-back'}`;
    sideTag.textContent = meta.matchedSide === 'front' ? '正' : '背';
    btn.appendChild(sideTag);
  }
  btn.append(nameEl, pillEl);
  btn.addEventListener('click', () => onOpenItem(item));
  return btn;
}

function makeGroupCard(doc, group, activeFileKey, gradingBusy, onOpenItem) {
  const card = doc.createElement('div');
  card.className = `queue-paper-card${group.hasActive ? ' has-active' : ''}`;

  const head = doc.createElement('div');
  head.className = 'qpc-head';

  const codeBtn = doc.createElement('button');
  codeBtn.type = 'button';
  codeBtn.className = 'qpc-code-btn';
  codeBtn.textContent = `#${group.code}`;
  codeBtn.title = '点击打开此试卷首页';
  codeBtn.addEventListener('click', () => onOpenItem(group.firstMatch || group.members[0]));

  const statusEl = doc.createElement('span');
  statusEl.className = group.statusComplete ? 'qpc-status tone-ok' : 'qpc-status tone-warn';
  statusEl.textContent = group.statusText;

  const totalEl = doc.createElement('span');
  if (group.gradedPages > 0) {
    totalEl.className = `qpc-total${group.unresolvedSum > 0 || group.earnedSum < group.maxSum ? ' is-deduct' : ''}`;
    totalEl.textContent =
      group.unresolvedSum > 0
        ? `${group.unresolvedSum} 题待核`
        : `${group.earnedSum}/${group.maxSum}`;
  } else {
    totalEl.className = 'qpc-total is-wait';
    totalEl.textContent = '待评';
  }

  head.append(codeBtn, statusEl, totalEl);
  card.appendChild(head);

  const sidesWrap = doc.createElement('div');
  sidesWrap.className = 'qpc-sides';

  const makeSideBtn = (label, item) => {
    const sb = doc.createElement('button');
    sb.type = 'button';
    if (!item) {
      sb.className = 'qpc-side-btn is-missing';
      sb.disabled = true;
      const s1 = doc.createElement('span');
      s1.textContent = label;
      const s2 = doc.createElement('span');
      s2.className = 'qpc-side-score';
      s2.textContent = '缺失';
      sb.append(s1, s2);
      return sb;
    }
    const cached = group.entriesByKey?.get(item.key) || null;
    const isAct = item.key === activeFileKey;
    sb.className = `qpc-side-btn${isAct ? ' active' : ''}${cached ? ' is-graded' : ''}`;
    sb.title = item.name;
    const scText = isAct && gradingBusy ? '评分中' : cached?.totals.unresolved > 0
      ? '待核' : cached ? `${cached.totals.earned}/${cached.totals.max}` : '待评';
    const s1 = doc.createElement('span');
    s1.textContent = label;
    const s2 = doc.createElement('span');
    s2.className = 'qpc-side-score';
    s2.textContent = scText;
    sb.append(s1, s2);
    sb.addEventListener('click', () => onOpenItem(item));
    return sb;
  };

  if (group.members[0]?.singleSided) {
    sidesWrap.className = 'qpc-sides is-single';
    sidesWrap.append(makeSideBtn(group.frontItem ? '正面' : '背面', group.members[0]));
  } else {
    sidesWrap.append(makeSideBtn('正面', group.frontItem), makeSideBtn('背面', group.backItem));
  }
  card.appendChild(sidesWrap);
  return card;
}

export function renderQueueList({
  listEl,
  model,
  viewMode = 'grouped',
  filter = 'all',
  isMissing = false,
  folderError = '',
  unsupportedCount = 0,
  activeFileKey = '',
  gradingBusy = false,
  getCachedForSide = null,
  onOpenItem = () => {},
  doc = globalThis.document,
} = {}) {
  if (!listEl || !model) return;
  listEl.replaceChildren();

  const appendMessage = (text) => {
    const empty = doc.createElement('div');
    empty.className = 'queue-empty';
    empty.textContent = text;
    listEl.appendChild(empty);
  };

  if (isMissing) {
    appendMessage(folderError || '无法读取该文件夹，请重新选择扫描目录。');
    return;
  }
  if (!model.queueLength) {
    appendMessage(
      unsupportedCount
        ? `目录内暂无 JPG/PNG 图片（检测到 ${unsupportedCount} 个 TIFF/PDF，请将扫描仪输出格式设为 JPG 或 PNG）。`
        : '等待扫描仪输出高清试卷图片（支持 JPG / PNG / WebP / BMP）…',
    );
    return;
  }
  if (!model.visible.length) {
    appendMessage({
      ungraded: model.pendingCount ? `没有未评页，另有 ${model.pendingCount} 页待核。` : '所有页面已定分。',
      pending: '当前列表没有待核页。',
      finalized: '暂无已定分页。',
    }[filter] || '暂无已批阅试卷。');
    return;
  }

  if (viewMode === 'grouped') {
    for (const group of model.groups) {
      listEl.appendChild(makeGroupCard(doc, group, activeFileKey, gradingBusy, onOpenItem));
    }
    return;
  }

  for (const row of model.flatItems) {
    listEl.appendChild(makeFlatItemNode(doc, row, gradingBusy, onOpenItem));
  }
}
