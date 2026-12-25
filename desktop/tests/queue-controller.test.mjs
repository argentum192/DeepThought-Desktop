import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { deriveQueueViewModel } from '../public/queue/selectors.js';
import { renderQueueList, renderQueueChrome, syncQueuePaneUi } from '../public/queue/view.js';
import { createQueueController } from '../public/queue/controller.js';
import { createFakeClock } from './helpers/deferred.mjs';

function makeEl(tag = 'div') {
  const listeners = {};
  const e = {
    tagName: tag.toUpperCase(),
    type: '',
    className: '',
    textContent: '',
    innerHTML: '',
    title: '',
    disabled: false,
    hidden: false,
    dataset: {},
    style: {},
    children: [],
    classList: {
      toggle(name, force) {
        const cur = new Set(e.className.split(/\s+/).filter(Boolean));
        const next = force === undefined ? !cur.has(name) : force;
        if (next) cur.add(name);
        else cur.delete(name);
        e.className = [...cur].join(' ');
      },
      contains(name) {
        return e.className.split(/\s+/).filter(Boolean).includes(name);
      },
      add(...names) {
        e.classList.toggle(names[0], true);
      },
    },
    appendChild(c) {
      e.children.push(c);
      return c;
    },
    append(...cs) {
      e.children.push(...cs);
    },
    replaceChildren(...cs) {
      e.children.length = 0;
      e.children.push(...cs);
    },
    addEventListener(ev, fn) {
      (listeners[ev] ||= []).push(fn);
    },
    click() {
      for (const fn of listeners.click || []) fn({ target: e, stopPropagation() {} });
    },
    querySelectorAll(sel) {
      if (sel.startsWith('.')) return e.children.filter((c) => c.className.split(/\s+/).includes(sel.slice(1)));
      return e.children;
    },
    querySelector(sel) {
      return e.querySelectorAll(sel)[0] || null;
    },
  };
  return e;
}

function makeDoc() {
  return { createElement: (tag) => makeEl(tag) };
}

function findAllByClass(root, cls) {
  const out = [];
  for (const c of root.children || []) {
    if (c.className.split(/\s+/).includes(cls)) out.push(c);
    out.push(...findAllByClass(c, cls));
  }
  return out;
}

function makeQueueInput({ queueFilter = 'all', queueViewMode = 'grouped' } = {}) {
  const queue = [
    { key: 'folder:卷1.jpg', name: '卷1.jpg', sourceKind: 'folder', side: 'front', paperNumber: 1, mtimeMs: 1 },
    { key: 'folder:卷2.jpg', name: '卷2.jpg', sourceKind: 'folder', side: 'back', paperNumber: 1, mtimeMs: 2 },
    { key: 'folder:卷3.jpg', name: '卷3.jpg', sourceKind: 'folder', side: 'front', paperNumber: 2, mtimeMs: 3 },
  ];
  const entries = {
    'folder:卷1.jpg': { totals: { earned: 3, max: 3, unresolved: 0 } },
    // 卷2 and 卷3 ungraded
  };
  return { queue, entries, queueFilter, queueViewMode };
}

test('B03.2 full queue computed once: model derives counts, filter and pre-paired groups without re-pairing', () => {
  const { queue, entries } = makeQueueInput();
  let cachedCalls = 0;
  const model = deriveQueueViewModel({
    queue,
    filter: 'ungraded',
    viewMode: 'grouped',
    activeFileKey: 'folder:卷3.jpg',
    getCached: (item) => {
      cachedCalls++;
      return entries[item.key] || null;
    },
  });
  assert.equal(cachedCalls, queue.length, 'getCached called once per queue item, not per rendered region');
  assert.equal(model.queueLength, 3);
  assert.equal(model.gradedCount, 1);
  assert.equal(model.paperCount, 2);
  assert.deepEqual(model.visible.map((x) => x.name), ['卷2.jpg', '卷3.jpg']);

  // Paper 1 group has one ungraded back page -> group stays, keeps code 1 and both side slots in order.
  assert.equal(model.groups.length, 2);
  assert.equal(model.groups[0].code, 1);
  assert.equal(model.groups[1].code, 2);
  assert.equal(model.groups[1].frontItem.name, '卷3.jpg');
  assert.equal(model.groups[1].backItem, null);
  assert.equal(model.groups[1].statusText, '缺背面');
  assert.equal(model.groups[0].frontItem.name, '卷1.jpg');
  assert.equal(model.groups[0].backItem.name, '卷2.jpg');
  assert.equal(model.groups[0].statusText, '正反齐全');
  assert.equal(model.groups[0].earnedSum, 3);
  assert.equal(model.groups[0].maxSum, 3);
});

test('B03.2 view renders flat and grouped DOM from model + callbacks only and preserves sequence numbers', () => {
  const doc = makeDoc();
  const { queue, entries } = makeQueueInput();
  const flatModel = deriveQueueViewModel({
    queue,
    filter: 'ungraded',
    viewMode: 'flat',
    getCached: (it) => entries[it.key] || null,
  });
  const listEl = makeEl('div');
  const opened = [];
  renderQueueList({
    listEl,
    model: flatModel,
    viewMode: 'flat',
    filter: 'ungraded',
    isMissing: false,
    onOpenItem: (it) => opened.push(it.name),
    doc,
  });
  const items = listEl.children;
  assert.equal(items.length, 2);
  assert.equal(items[0].querySelectorAll('.queue-idx')[0].textContent, '#2', 'original queue position #2, not renumbered to #1');
  assert.equal(items[1].querySelectorAll('.queue-idx')[0].textContent, '#3');
  items[0].click();
  assert.deepEqual(opened, ['卷2.jpg']);

  // Grouped render uses pre-paired model groups.
  const groupModel = deriveQueueViewModel({
    queue,
    filter: 'ungraded',
    viewMode: 'grouped',
    getCached: (it) => entries[it.key] || null,
  });
  renderQueueList({
    listEl,
    model: groupModel,
    viewMode: 'grouped',
    filter: 'ungraded',
    isMissing: false,
    onOpenItem: (it) => opened.push(it.name),
    doc,
  });
  assert.equal(listEl.children[0].className, 'queue-paper-card');
  const cards = findAllByClass(listEl, 'qpc-code-btn');
  assert.equal(cards[0].textContent, '#1');

  // Chrome labels, counts, watch badge and missing/empty states.
  const folderNameEl = makeEl(), watchBadgeEl = makeEl(), progressTextEl = makeEl();
  const filterBtns = ['all', 'graded', 'ungraded'].map((k) => {
    const b = makeEl('button');
    b.dataset.qfilter = k;
    return b;
  });
  const filterBarEl = makeEl();
  filterBarEl.querySelectorAll = (sel) => (sel === '[data-qfilter]' ? filterBtns : []);
  renderQueueChrome({
    folderNameEl,
    watchBadgeEl,
    progressTextEl,
    filterBarEl,
    folder: { configured: true, missing: false, folderName: '扫描A', displayPath: 'C:\\扫描A' },
    autoWatch: true,
    model: flatModel,
  });
  assert.equal(progressTextEl.textContent, '已评 1 / 3 页 · 共 2 份');
  assert.equal(filterBtns[2].textContent, '未评 (2)');
  assert.equal(watchBadgeEl.hidden, false);

  renderQueueList({ listEl, model: { ...flatModel, queueLength: 0, visible: [] }, filter: 'all', unsupportedCount: 4, doc });
  assert.ok(listEl.children[0].textContent.includes('4 个 TIFF/PDF'));

  // Static boundary: view module never performs network or persistence I/O.
  const viewSrc = fs.readFileSync(new URL('../public/queue/view.js', import.meta.url), 'utf8');
  assert.doesNotMatch(viewSrc, /fetch\(|apiJson|\/api\/|recordWriter/);
});

test('B03.2 queue controller owns filter/fold, navigation preference/wrap and watch loop disposal', async () => {
  const clock = createFakeClock();
  let hidden = false;
  let autoWatch = true;
  const state = {
    folder: { configured: true, missing: false },
    localQueue: [],
    queueFilter: 'all',
    queueViewMode: 'grouped',
    queueCollapsed: false,
    activeFileKey: 'folder:p2.jpg',
    gradingBusy: true,
    paperIndex: 1,
    gradeAbort: null,
  };
  let queue = [
    { key: 'folder:p1.jpg', name: 'p1.jpg', sourceKind: 'folder' },
    { key: 'folder:p2.jpg', name: 'p2.jpg', sourceKind: 'folder' },
    { key: 'folder:p3.jpg', name: 'p3.jpg', sourceKind: 'folder' },
    { key: 'folder:p4.jpg', name: 'p4.jpg', sourceKind: 'folder' },
  ];
  const graded = new Set(['folder:p1.jpg', 'folder:p2.jpg', 'folder:p4.jpg']);
  const opened = [];
  const statuses = [];
  const renders = [];
  let refreshes = 0;
  let freshOnRefresh = false;

  const session = {
    openQueueItem: async (item, opts) => {
      opened.push({ name: item.name, autoGrade: Boolean(opts?.autoGrade) });
      state.activeFileKey = item.key;
      return true;
    },
    refreshFolderFiles: async (opts) => {
      refreshes++;
      if (freshOnRefresh) queue = [...queue, { key: 'folder:new5.jpg', name: 'new5.jpg', sourceKind: 'folder' }];
      return queue;
    },
    openFolderByPath: async (p) => `select:${p}`,
    pickFolderViaDialog: async () => 'picked',
    hydrateFolderPersistentState: async (k) => `hydrate:${k}`,
  };

  const controller = createQueueController({
    state,
    session,
    getActiveQueueFiles: () => queue,
    getCachedEntryForQueueItem: (it) => (graded.has(it.key) ? { totals: {} } : null),
    clock,
    isDocumentHidden: () => hidden,
    hooks: {
      renderQueue: () => renders.push('queue'),
      syncPaneUi: () => renders.push('pane'),
      setStatus: (m, k) => statuses.push([m, k]),
      getAutoGradeOnOpen: () => true,
      getAutoWatch: () => autoWatch,
      abortActiveGrade: () => {
        state.gradingBusy = false;
      },
    },
  });

  // Filter & fold go through controller only.
  controller.setFilter('ungraded');
  assert.equal(state.queueFilter, 'ungraded');
  controller.toggleCollapsed();
  assert.equal(state.queueCollapsed, true);
  assert.ok(renders.length >= 2);

  // Forward prefer-ungraded from p2 finds p3 (skip graded p3? p3 is ungraded here).
  await controller.navigateByOffset(1, { preferUngraded: true, autoGrade: true });
  assert.equal(opened.at(-1).name, 'p3.jpg');
  assert.equal(opened.at(-1).autoGrade, true);

  // Wrap-around: active p4, only p1 ungraded -> wraps forward to p1.
  graded.clear();
  graded.add('folder:p2.jpg');
  graded.add('folder:p3.jpg');
  graded.add('folder:p4.jpg');
  state.activeFileKey = 'folder:p4.jpg';
  await controller.navigateByOffset(1, { preferUngraded: true });
  assert.equal(opened.at(-1).name, 'p1.jpg', 'wraps forward to p1');

  // All graded -> refreshes once silently, still none -> status and no extra open.
  graded.add('folder:p1.jpg');
  const beforeOpenCount = opened.length;
  const r = await controller.navigateByOffset(1, { preferUngraded: true });
  assert.equal(r, false);
  assert.equal(opened.length, beforeOpenCount);
  assert.ok(statuses.some(([m]) => m.includes('均已批阅完成')));

  // Manual navigation clamps without wrap.
  state.activeFileKey = 'folder:p1.jpg';
  assert.equal(await controller.navigateByOffset(-1), false);

  // Watch loop: hidden skips, autoWatch=false skips, normal tick refreshes once, dispose stops interval.
  clock.reset?.();
  hidden = true;
  controller.startWatch();
  controller.startWatch(); // idempotent
  await clock.advance(3000);
  const afterHiddenRefreshes = refreshes;
  assert.equal(afterHiddenRefreshes, refreshes, 'no refresh while document hidden');

  hidden = false;
  await clock.advance(3000);
  assert.equal(refreshes, afterHiddenRefreshes + 1, 'exactly one refresh per interval despite double startWatch');

  autoWatch = false;
  await clock.advance(6000);
  assert.equal(refreshes, afterHiddenRefreshes + 1, 'autoWatch=false pauses polling');

  controller.dispose();
  assert.equal(clock.pendingCount(), 0, 'dispose clears interval timer');
});

test('B03.2 syncQueuePaneUi mirrors collapsed/hasQueue flags without owning state writes', () => {
  const pane = makeEl(), b1 = makeEl(), b2 = makeEl();
  const map = { folderQueuePane: pane, btnToggleQueuePane: b1, btnToggleQueuePaneGraded: b2 };
  syncQueuePaneUi({
    hasQueue: true,
    collapsed: true,
    getElement: (id) => map[id] || null,
  });
  assert.equal(pane.hidden, true);
  assert.equal(b1.textContent, '待阅列表');
  syncQueuePaneUi({
    hasQueue: true,
    collapsed: false,
    getElement: (id) => map[id] || null,
  });
  assert.equal(pane.hidden, false);
  assert.equal(b1.textContent, '收起列表');
});
