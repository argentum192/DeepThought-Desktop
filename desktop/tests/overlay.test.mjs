import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCompactBodyHtml, buildDetailedBodyHtml, buildPendingBodyHtml } from '../public/overlay/detail-card.js';
import {
  DETAIL_FILTER_STORAGE_KEY,
  ScoreOverlay,
  buildFastPassSummary,
  collectQualityFlags,
  describeRoute,
  loadSavedDetailFilter,
  normalizeDetailFilter,
  parseProbabilities,
  resolvePointBreakdown,
  saveDetailFilter,
} from '../public/overlay.js';

test('parseProbabilities sorts numeric score classes ascending and puts review last', () => {
  const rows = parseProbabilities({
    review: 0.02,
    score_2: 0.78,
    score_0: 0.05,
    score_1_5: 0.1,
    score_1: 0.05,
  });
  assert.deepEqual(
    rows.map((r) => r.label),
    ['0分', '1分', '1.5分', '2分', '待核'],
  );
  assert.equal(rows[3].isTop, true);
  assert.equal(rows[4].isReview, true);
});

test('buildFastPassSummary generates human-readable summary from scoring points', () => {
  const item = {
    questionDef: { maxScore: 3 },
    result: {
      score: 1,
      route: 'decision',
      decision: { confidence: 0.892 },
    },
  };
  const summary = buildFastPassSummary(item, [
    { id: 'p1', label: '化学方程式', status: 'earned' },
    { id: 'p2', label: '拆删查过程', status: 'missed' },
    { id: 'p3', label: '离子方程式', status: 'missed' },
  ]);
  assert.ok(summary.includes('89.2%'));
  assert.ok(summary.includes('化学方程式'));
  assert.ok(summary.includes('拆删查过程、离子方程式'));
});

test('重新打开已保存的单模型成绩时保留原理由，不冒充快判或推测把握', () => {
  const item = {
    questionDef: { maxScore: 2 },
    result: { route: 'single_model', score: 2, fullReason: '颜色变化写对了 <原文>' },
  };
  for (const render of [buildDetailedBodyHtml, buildCompactBodyHtml]) {
    const html = render(item, []);
    assert.match(html, /颜色变化写对了 &lt;原文&gt;/);
    assert.doesNotMatch(html, /快判|较高|<原文>/);
  }
  item.result.fullReason = '';
  assert.equal(buildFastPassSummary(item), '主评给出 2 分。');
  item.result.score = null;
  item.result.candidateScore = 0;
  assert.match(buildFastPassSummary(item), /建议给 0 分.*尚未计入/);
  assert.doesNotMatch(buildPendingBodyHtml({ state: 'grading' }, true), /快判|复核|终审/);
  assert.match(buildPendingBodyHtml({ state: 'grading' }), /快判/);
  assert.doesNotMatch(buildFastPassSummary({ ...item, result: { route: 'decision', score: 2 } }), /较高|把握/);
});

test('collectQualityFlags surfaces legibility, crop, blank, and stage error alerts', () => {
  const flags = collectQualityFlags({
    review: {
      legible: false,
      answerAreaComplete: false,
      cropAffectsScore: true,
      cropReason: '右侧离子方程式被截断',
      zeroBasis: 'none',
    },
    carbon: null,
    carbonError: '请求超时',
  });
  assert.equal(flags.length, 3);
  assert.ok(flags.some((f) => f.text.includes('字迹模糊')));
  assert.ok(flags.some((f) => f.text.includes('右侧离子方程式被截断')));
  assert.ok(flags.some((f) => f.text.includes('请求超时')));
});

test('resolvePointBreakdown falls back cleanly to decision.pointMarks when pointBreakdown is omitted', () => {
  const rows = resolvePointBreakdown({
    questionDef: {
      scoringPoints: [
        { id: 'pt_1', label: '方程式', instruction: '写对化学方程式' },
        { id: 'pt_2', label: '配平', instruction: '系数配平正确' },
      ],
    },
    result: {
      route: 'decision',
      decision: {
        pointMarks: { pt_1: 'earned', pt_2: 'missed' },
      },
    },
  });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].status, 'earned');
  assert.equal(rows[1].status, 'missed');
  assert.equal(
    describeRoute({ route: 'decision', decision: { confidence: 0.91 } }, false).label,
    '快判通过 91%',
  );
  assert.equal(describeRoute({ route: 'decision' }, true).label, '教师已改分');
});

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => {
      map.set(k, String(v));
    },
  };
}

function createChip(filter) {
  const classes = new Set(['filter-chip']);
  const attrs = {};
  return {
    dataset: { filter },
    textContent: '',
    attrs,
    classList: {
      toggle: (name, force) => {
        if (force) classes.add(name);
        else classes.delete(name);
      },
      contains: (name) => classes.has(name),
    },
    setAttribute: (k, v) => {
      attrs[k] = v;
    },
  };
}

function createFilterBar() {
  const chips = [createChip('all'), createChip('attention'), createChip('unresolved')];
  const listeners = [];
  return {
    chips,
    addEventListener: (ev, fn) => listeners.push({ ev, fn }),
    querySelectorAll: () => chips,
    clickChip: (filter) => {
      const chip = chips.find((c) => c.dataset.filter === filter);
      for (const { ev, fn } of listeners) {
        if (ev === 'click') {
          fn({ target: { closest: () => chip } });
        }
      }
    },
  };
}

function createMockElement(tag = 'div') {
  const classes = new Set();
  const children = [];
  return {
    tag,
    className: '',
    dataset: {},
    innerHTML: '',
    textContent: '',
    scrollTop: 0,
    children,
    classList: {
      toggle: (name, force) => {
        if (force) classes.add(name);
        else classes.delete(name);
      },
      contains: (name) => classes.has(name),
    },
    replaceChildren: (...nodes) => {
      children.length = 0;
      children.push(...nodes);
    },
    appendChild: (node) => {
      children.push(node);
      return node;
    },
    addEventListener: () => {},
    querySelector: (selector) => {
      const m = /data-qid="([^"]+)"/.exec(selector);
      if (m) return children.find((c) => c.dataset?.qid === m[1]) || null;
      return null;
    },
    querySelectorAll: (selector) => {
      if (selector === '.q-detail-card') return children.filter((c) => c.dataset?.qid);
      return [];
    },
    scrollIntoView: () => {},
  };
}

test('detail filter helpers validate values and handle storage errors gracefully', () => {
  assert.equal(normalizeDetailFilter('attention'), 'attention');
  assert.equal(normalizeDetailFilter('unresolved'), 'unresolved');
  assert.equal(normalizeDetailFilter('invalid'), 'all');

  const storage = createMemoryStorage();
  assert.equal(loadSavedDetailFilter(storage), 'all');
  assert.equal(saveDetailFilter('attention', storage), true);
  assert.equal(loadSavedDetailFilter(storage), 'attention');
  assert.equal(saveDetailFilter('bogus', storage), false);
  assert.equal(loadSavedDetailFilter(storage), 'attention');

  const brokenStorage = {
    getItem: () => {
      throw new Error('blocked');
    },
    setItem: () => {
      throw new Error('quota');
    },
  };
  assert.equal(loadSavedDetailFilter(brokenStorage), 'all');
  assert.equal(saveDetailFilter('unresolved', brokenStorage), false);
});

test('ScoreOverlay remembers last selected filter across papers and reloads', () => {
  const storage = createMemoryStorage({ [DETAIL_FILTER_STORAGE_KEY]: 'attention' });
  const filterBar = createFilterBar();
  const notified = [];

  const overlay = new ScoreOverlay({
    layerEl: null,
    popoverEl: null,
    detailFilterEl: filterBar,
    storage,
    onFilterChange: (f) => notified.push(f),
  });

  // 1. Restores saved filter immediately on construction and activates matching chip
  assert.equal(overlay.filter, 'attention');
  assert.equal(overlay.preferredFilter, 'attention');
  assert.equal(filterBar.chips[1].classList.contains('active'), true);
  assert.equal(filterBar.chips[1].attrs['aria-selected'], 'true');
  assert.equal(filterBar.chips[0].classList.contains('active'), false);

  // 2. Starting a new paper via setQuestions keeps remembered filter (does NOT reset to 'all')
  const sampleItems = [
    {
      questionDef: { id: 'q1', question: '1', maxScore: 3, box: { x: 0, y: 0, w: 1, h: 0.5 } },
      image: '',
    },
  ];
  overlay.setQuestions(sampleItems);
  assert.equal(overlay.filter, 'attention');
  assert.equal(overlay.preferredFilter, 'attention');

  // 3. Clicking another chip updates memory, storage, and notifies callback
  filterBar.clickChip('unresolved');
  assert.equal(overlay.filter, 'unresolved');
  assert.equal(overlay.preferredFilter, 'unresolved');
  assert.equal(storage.getItem(DETAIL_FILTER_STORAGE_KEY), 'unresolved');
  assert.deepEqual(notified, ['unresolved']);

  // 4. Subsequent paper keeps 'unresolved'
  overlay.setQuestions(sampleItems);
  assert.equal(overlay.filter, 'unresolved');

  // 5. Hydrating from server config with notify: false updates state without re-triggering callback
  overlay.setFilter('all', { persist: true, notify: false });
  assert.equal(overlay.filter, 'all');
  assert.equal(storage.getItem(DETAIL_FILTER_STORAGE_KEY), 'all');
  assert.deepEqual(notified, ['unresolved']);

  // 6. Invalid filter input is ignored
  overlay.setFilter('unknown_mode');
  assert.equal(overlay.filter, 'all');
  assert.equal(storage.getItem(DETAIL_FILTER_STORAGE_KEY), 'all');
});

test('ScoreOverlay temporary widen on selectQuestion does not overwrite remembered filter and shows grading progress', () => {
  const prevDocument = globalThis.document;
  globalThis.document = {
    addEventListener: () => {},
    createElement: (tag) => createMockElement(tag),
  };

  try {
    const storage = createMemoryStorage({ [DETAIL_FILTER_STORAGE_KEY]: 'attention' });
    const filterBar = createFilterBar();
    const detailListEl = createMockElement('div');
    const notified = [];

    const overlay = new ScoreOverlay({
      layerEl: null,
      popoverEl: null,
      detailListEl,
      detailFilterEl: filterBar,
      storage,
      onFilterChange: (f) => notified.push(f),
    });

    const items = [
      {
        questionDef: { id: 'q1', question: '1', maxScore: 3, box: { x: 0, y: 0, w: 1, h: 0.5 } },
        image: '',
      },
      {
        questionDef: { id: 'q2', question: '2', maxScore: 3, box: { x: 0, y: 0.5, w: 1, h: 0.5 } },
        image: '',
      },
    ];

    // While still grading under 'attention', empty state should indicate grading in progress
    overlay.setQuestions(items);
    assert.equal(overlay.filter, 'attention');
    assert.equal(detailListEl.children.length, 1);
    assert.ok(detailListEl.children[0].innerHTML.includes('正在评分（已完成 0/2 题）'));

    // Finish both questions as full score -> final empty state message
    overlay.setResult('q1', { score: 3, route: 'decision', decision: { confidence: 0.95 } });
    overlay.setResult('q2', { score: 3, route: 'decision', decision: { confidence: 0.96 } });
    assert.equal(detailListEl.children.length, 1);
    assert.ok(detailListEl.children[0].innerHTML.includes('当前筛选条件下没有扣分或待核题目'));

    // Clicking a hidden full-score question on the left canvas temporarily widens view to 'all'
    // without overwriting preferredFilter or storage
    overlay.selectQuestion('q1', { scrollCard: false });
    assert.equal(overlay.filter, 'all');
    assert.equal(overlay.preferredFilter, 'attention');
    assert.equal(storage.getItem(DETAIL_FILTER_STORAGE_KEY), 'attention');
    assert.deepEqual(notified, []);
    assert.equal(detailListEl.children.length, 2);

    // Moving to the next paper restores the user's remembered 'attention' filter
    overlay.setQuestions(items);
    assert.equal(overlay.filter, 'attention');
    assert.equal(overlay.preferredFilter, 'attention');
  } finally {
    globalThis.document = prevDocument;
  }
});

// ---- B04.3 extended format/detail-card/paper-layer/split tests ----

function parseAttrs(attrText) {
  const out = {};
  const re = /([\w-]+)="([^"]*)"/g;
  let m;
  while ((m = re.exec(attrText))) out[m[1]] = m[2];
  return out;
}

function createRichEl(tag = 'div') {
  const clsSet = new Set();
  const listeners = {};
  const parsedNodes = [];
  const e = {
    tagName: tag.toUpperCase(),
    type: '',
    dataset: {},
    style: {},
    title: '',
    textContent: '',
    hidden: true,
    open: false,
    value: '',
    scrollTop: 0,
    children: [],
    parsedNodes,
    scrollCalls: 0,
    _listeners: listeners,
    classList: {
      contains: (name) => clsSet.has(name),
      add: (...names) => names.forEach((n) => clsSet.add(n)),
      remove: (...names) => names.forEach((n) => clsSet.delete(n)),
      toggle: (name, force) => {
        const next = force === undefined ? !clsSet.has(name) : force;
        if (next) clsSet.add(name);
        else clsSet.delete(name);
        return next;
      },
    },
    addEventListener: (type, fn) => {
      (listeners[type] ||= []).push(fn);
    },
    removeEventListener: (type, fn) => {
      listeners[type] = (listeners[type] || []).filter((f) => f !== fn);
    },
    dispatch: (type, extra = {}) => {
      for (const fn of [...(listeners[type] || [])]) {
        fn({ target: e, stopPropagation() {}, preventDefault() {}, ...extra });
      }
    },
    appendChild: (c) => {
      e.children.push(c);
      return c;
    },
    append: (...cs) => {
      e.children.push(...cs);
    },
    replaceChildren: (...cs) => {
      e.children.length = 0;
      e.children.push(...cs);
    },
    contains: () => false,
    closest: () => null,
    scrollIntoView: () => {
      e.scrollCalls += 1;
    },
    querySelectorAll: (sel) => {
      const all = [...e.children, ...parsedNodes];
      if (sel === '.q-region' || sel === '.q-detail-card') {
        return all.filter((c) => c.classList.contains(sel.slice(1)));
      }
      if (sel.startsWith('.')) return all.filter((c) => c.classList.contains(sel.slice(1)));
      const actionM = /^\[data-action="([^"]+)"\]$/.exec(sel);
      if (actionM) return all.filter((c) => c.dataset.action === actionM[1]);
      if (sel === 'details[data-detail-key]') return all.filter((c) => c.tagName === 'DETAILS');
      return [];
    },
    querySelector: (sel) => {
      const cardM = /^\.q-detail-card\[data-qid="([^"]+)"\]$/.exec(sel);
      if (cardM) return e.children.find((c) => c.dataset.qid === cardM[1]) || null;
      const qidM = /data-qid="([^"]+)"/.exec(sel);
      if (qidM && sel.startsWith('.')) return e.querySelectorAll(sel.split('[')[0]).find((c) => c.dataset.qid === qidM[1]) || null;
      return e.querySelectorAll(sel)[0] || null;
    },
  };
  Object.defineProperty(e, 'className', {
    get: () => [...clsSet].join(' '),
    set: (val) => {
      clsSet.clear();
      String(val || '').split(/\s+/).filter(Boolean).forEach((n) => clsSet.add(n));
    },
  });
  let html = '';
  Object.defineProperty(e, 'innerHTML', {
    get: () => html,
    set: (val) => {
      html = String(val ?? '');
      parsedNodes.length = 0;
      const re = /<(button|select|details)\b([^>]*)>/g;
      let m;
      while ((m = re.exec(html))) {
        const attrs = parseAttrs(m[2]);
        const node = createRichEl(m[1]);
        node.className = attrs.class || '';
        for (const [k, v] of Object.entries(attrs)) {
          if (k.startsWith('data-')) {
            const key = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
            node.dataset[key] = v;
          }
        }
        if (m[1] === 'details') node.open = /(^|\s)open(\s|=|$)/.test(m[2]);
        if (attrs.value !== undefined) node.value = attrs.value;
        parsedNodes.push(node);
      }
    },
  });
  return e;
}

function makeRichDocWithCounters() {
  const counters = { docAdded: 0, docRemoved: 0, filterAdded: 0, filterRemoved: 0 };
  const doc = {
    createElement: (tag) => createRichEl(tag),
    addEventListener: (t) => {
      if (t === 'pointerdown') counters.docAdded += 1;
    },
    removeEventListener: (t) => {
      if (t === 'pointerdown') counters.docRemoved += 1;
    },
  };
  return { doc, counters };
}

test('B04.3 overlay named exports, constructor surface and detailFilter storage key are preserved', async () => {
  const ns = await import('../public/overlay.js');
  for (const key of [
    'escapeHtml', 'formatScore', 'formatPercent', 'formatDuration', 'buildScoreOptions',
    'describeRoute', 'parseProbabilities', 'resolvePointBreakdown', 'collectQualityFlags',
    'buildFastPassSummary', 'DETAIL_FILTER_STORAGE_KEY', 'VALID_DETAIL_FILTERS',
    'normalizeDetailFilter', 'loadSavedDetailFilter', 'saveDetailFilter', 'ScoreOverlay',
  ]) {
    assert.ok(key in ns, `named export ${key} present`);
  }
  assert.equal(ns.DETAIL_FILTER_STORAGE_KEY, 'geminiGrader.detailFilter');
});

test('B04.3 model reasons/transcription/rubric with angle brackets are escaped in card, paper badge and popover', () => {
  const { doc } = makeRichDocWithCounters();
  const prevDoc = globalThis.document;
  globalThis.document = doc;
  try {
    const layerEl = createRichEl('div');
    const popoverEl = createRichEl('div');
    const detailListEl = createRichEl('div');
    const overlay = new ScoreOverlay({
      layerEl, popoverEl, detailListEl, storage: createMemoryStorage(),
      initialFilter: 'all',
    });
    const items = [{
      questionDef: { id: 'q1', question: '<1>', title: '<题>', maxScore: 3, scoreStep: 0.5, box: { x: 0.1, y: 0.1, w: 0.5, h: 0.2 } },
      image: '',
    }];
    overlay.setQuestions(items);
    overlay.setResult('q1', {
      id: 'q1',
      score: 1.5,
      status: 'scored',
      route: 'decision',
      shortReason: '<b>短评</b>',
      fullReason: '判分 <script>alert("x")</script> 详情',
      transcription: '<img src=x onerror=alert(1)>',
      rubric: '<style>body{}</style>',
      decision: { score: 1.5, confidence: 0.8, confidenceKind: 'self', reason: '自评 <i>原因</i>' },
      pointComparison: { summary: '0/1', rows: [{ id: 'p1', first: 'missed', status: 'missed' }] },
      scoringPoints: [{ id: 'p1', label: '<点P1>', instruction: '指令 <b>' }],
    });

    const cardHtml = overlay.buildQuestionCard(overlay.items[0]).innerHTML;
    const badgeHtml = layerEl.children[0].children[0].innerHTML;
    overlay.detailCollapsed = true;
    overlay.openPopover('q1');
    const popHtml = popoverEl.innerHTML;

    for (const html of [cardHtml, badgeHtml, popHtml]) {
      assert.ok(!html.includes('<script>'), 'raw <script> never appears');
      assert.ok(!html.includes('<b>短评</b>') && !html.includes('<b>'), 'raw model HTML tags never appear');
    }
    assert.ok(cardHtml.includes('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;'));
    assert.ok(cardHtml.includes('&lt;点P1&gt;'));
    assert.ok(cardHtml.includes('&lt;style&gt;'));
    assert.ok(badgeHtml.includes('&lt;点P1&gt;'), 'badge point label is escaped');
    assert.ok(!badgeHtml.includes('<点P1>'));
    assert.ok(popHtml.includes('&lt;img src=x onerror=alert(1)&gt;'));
  } finally {
    globalThis.document = prevDoc;
  }
});

test('B04.3 half-point score buttons and select, filter chips, hover linkage and focus/selection work after split', () => {
  const { doc, counters } = makeRichDocWithCounters();
  const prevDoc = globalThis.document;
  globalThis.document = doc;
  try {
    const layerEl = createRichEl('div');
    const popoverEl = createRichEl('div');
    const detailListEl = createRichEl('div');
    const filterBar = createFilterBar();
    const storage = createMemoryStorage();
    const overrides = [];
    const overlay = new ScoreOverlay({
      layerEl, popoverEl, detailListEl, detailFilterEl: filterBar, storage,
      onOverrideScore: (id, s) => overrides.push([id, s]),
    });
    assert.equal(counters.docAdded, 1, 'document listener registered once');

    const mk = (id, maxScore = 3, y = 0.1) => ({
      questionDef: { id, question: id.slice(1), maxScore, scoreStep: 0.5, box: { x: 0.05, y, w: 0.8, h: 0.15 } },
      image: 'crop',
    });
    overlay.setQuestions([mk('q1', 3, 0.1), mk('q2', 3, 0.3), mk('q3', 8, 0.5)]);
    overlay.setResult('q1', { id: 'q1', score: 2.5, status: 'scored', route: 'decision' });
    overlay.setResult('q2', { id: 'q2', score: 1.5, status: 'scored', route: 'decision' });

    // q3 has 17 half-point options (>12) -> select dropdown.
    const q3Card = detailListEl.querySelector(`.q-detail-card[data-qid="${'q3'}"]`);
    const sel = q3Card.querySelector('.qd-score-select');
    assert.ok(sel, '17 options render select');
    sel.value = '1.5';
    sel.dispatch('change');
    assert.deepEqual(overrides.at(-1), ['q3', 1.5]);

    // q1 has 7 options -> buttons; clicking 0.5 updates manual score and active state.
    overlay.setFilter('all');
    const q1Card = detailListEl.querySelector(`.q-detail-card[data-qid="${'q1'}"]`);
    const halfBtn = q1Card.querySelectorAll('.qd-score-btn').find((b) => b.dataset.score === '0.5');
    assert.ok(halfBtn);
    halfBtn.dispatch('click');
    assert.deepEqual(overrides.at(-1), ['q1', 0.5]);
    assert.equal(overlay.items.find((x) => x.id === 'q1').manualScore, 0.5);
    const q1CardAfter = detailListEl.querySelector(`.q-detail-card[data-qid="${'q1'}"]`);
    const activeHalf = q1CardAfter.querySelectorAll('.qd-score-btn').find((b) => b.dataset.score === '0.5');
    assert.ok(activeHalf.classList.contains('active'), '0.5 button active after selection');

    // Hover linkage from paper region pointerenter syncs .hovered on both region and card.
    overlay.highlightHover('q2');
    assert.ok(layerEl.querySelectorAll('.q-region').find((r) => r.dataset.qid === 'q2').classList.contains('hovered'));
    assert.ok(detailListEl.querySelectorAll('.q-detail-card').find((c) => c.dataset.qid === 'q2').classList.contains('hovered'));
    overlay.highlightHover(null);
    assert.ok(!detailListEl.querySelectorAll('.q-detail-card').some((c) => c.classList.contains('hovered')));

    // Focus/selection with temporary filter widening to reveal hidden item, remembered filter untouched.
    overlay.setFilter('attention', { notify: false });
    assert.equal(overlay.filter, 'attention');
    overlay.setFilter('unresolved', { persist: false, notify: false });
    overlay.preferredFilter = 'unresolved';
    overlay.selectQuestion('q2', { scrollCard: true });
    assert.equal(overlay.selectedId, 'q2');
    assert.equal(overlay.filter, 'all', 'widened temporarily to reveal selected card');
    assert.equal(overlay.preferredFilter, 'unresolved');
    assert.equal(detailListEl.querySelector(`.q-detail-card[data-qid="${'q2'}"]`).scrollCalls, 1);

    // Popover open/close when detail pane collapsed.
    overlay.detailCollapsed = true;
    overlay.openPopover('q2');
    assert.equal(overlay.openId, 'q2');
    assert.equal(popoverEl.hidden, false);
    overlay.closePopover();
    assert.equal(overlay.openId, null);
    assert.equal(popoverEl.hidden, true);

    overlay.dispose();
    assert.equal(counters.docRemoved, 1, 'dispose removes document listener');
  } finally {
    globalThis.document = prevDoc;
  }
});
