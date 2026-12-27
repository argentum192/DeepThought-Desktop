import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { createPaperInkPanel } from '../public/app/paper-ink-panel.js';
import { paperInkBlanks, splitInkTranscription } from '../public/grading/paper-ink.js';
import { inkEvidence, inkJobs, inkKey, activeInkHints, mergeInkEvidence } from '../public/daily/ink-plan.js';
import { createInkReview } from '../public/daily/ink-review.js';
import { paperReviewRows } from '../public/app/review-rows.js';
import { FakeElement } from './helpers/fake-daily-dom.mjs';
import { createDeferred } from './helpers/deferred.mjs';

const page = { name: '01.png', key: 'folder:01.png', sourceKind: 'folder', side: 'back',
  pageNumber: 1, paperNumber: 1, size: 1000, mtimeMs: 123, rotation: 90 };
const box = { x: .05, y: .25, w: .9, h: .25 };
const question = Object.freeze({ id: 'q1', question: '7', maxScore: 6, score: 6, box,
  status: 'scored', transcription: '（1）100；（2）漂白；（3）NaCl' });
const cache = (q = question) => ({
  fromPersistedRecord: true, totals: { unresolved: 0 },
  record: { fileName: page.name, mtimeMs: page.mtimeMs, pageSide: page.side, templateId: 'tpl', questions: [q] },
});
const ctx = (q = question) => ({ paper: true, folder: 'folder', pages: [page],
  records: new Map([[page.name, paperInkBlanks(page, cache(q))]]) });
const settings = { enabled: true, automatic: true };
const prediction = { rect: [.3, .35, .4, .4], ssm: '褪色', pph: '褪色' };

test('整题转写按显式空号或分隔符对齐，数字和公式保留位置，空号缺失、倒序或重复则放弃', () => {
  const expected = ['100', '漂白', 'NaCl'];
  for (const v of [question.transcription, '①100②漂白③NaCl', '100； 漂白、NaCl。',
    '第1空：100\n第2空：漂白\n第3空：NaCl', '1. 100\n2. 漂白\n3. NaCl'])
    assert.deepEqual(splitInkTranscription(v), expected);
  for (const v of ['①甲 ③乙', '（2）甲（1）乙', '①甲①乙', '①②丙', '甲；；乙', null, ''])
    assert.deepEqual(splitInkTranscription(v), []);
  assert.deepEqual(splitInkTranscription('化合价电子转移'), ['化合价电子转移']);
});

test('整卷只使用有效原题框和满分转写，不套用占位框或人工成绩，换图换面失效', () => {
  const cached = cache();
  const before = structuredClone(cached);
  for (const override of [{ score: 5 }, { manualScore: 0 }, { manualScore: 6 }, { box: null },
    { status: 'error' }, { done: false }, { status: 'needs_review' }, { route: 'human' },
    { transcription: '无法辨认' }, { scoreEdited: true }, { transcription: 'NaCl' }])
    assert.deepEqual(paperInkBlanks(page, cache({ ...question, ...override })), []);
  assert.deepEqual(paperInkBlanks({ ...page, side: 'front' }, cached), []);
  assert.deepEqual(paperInkBlanks({ ...page, mtimeMs: 124 }, cached), []);
  const [b] = paperInkBlanks(page, cached);
  assert.equal(b.transcription, '漂白');
  assert.equal(b.part, 1);
  assert.equal(b.questionId, 'q1');
  assert.deepEqual(b.area.slice(4), [3, 1]);
  assert.deepEqual(cached, before);
  const memory = { ...cached.record, name: page.name, resultsById: { q1: question }, manualScoresById: {} };
  assert.deepEqual(paperInkBlanks(page, memory), [b]);
  memory.manualScoresById.q1 = 6;
  assert.deepEqual(paperInkBlanks(page, memory), []);
});

test('自动定位只传数值范围、序号、方向和文件版本，定位失败保留槽位且无复核项', () => {
  const data = ctx();
  assert.deepEqual(inkJobs(data, { enabled: false, automatic: true }), []);
  const [job] = inkJobs(data, settings);
  assert.deepEqual(job.body.pages, [{ name: '01.png', size: 1000, mtimeMs: 123, rotation: 90 }]);
  assert.deepEqual(job.body.targets, [[0, 0]]);
  assert.equal(job.body.areas[0][5], 1);
  assert.doesNotMatch(JSON.stringify(job.body), /NaCl|漂白|q1|score|answer|question|transcription/u);
  assert.equal(inkEvidence(job, { rows: [null] }).get(page)[0].hint, null);
  const updates = inkEvidence(job, { rows: [prediction] }).get(page);
  const current = mergeInkEvidence([], updates);
  assert.equal(activeInkHints(data.records.get(page.name), current).size, 1);
  const revised = ctx({ ...question, box: { ...box, x: .06 } });
  assert.equal(activeInkHints(revised.records.get(page.name), current).size, 0);
  assert.notDeepEqual(inkKey(data, page, []), inkKey(data, { ...page, rotation: 0 }, []));
  assert.notDeepEqual(inkKey(data, page, []), inkKey(data, { ...page, size: 999 }, []));
});

test('逐空未画框时按全表定位，空号排序独立于判分返回顺序，跳过含中文注释的算式', () => {
  const rules = { front: '', back: 'A | 2 | 化学式\nB | 2 | 水\nC | 2 | 铁\nD | 2 | 空' };
  const b = (id, transcription, score = 2) => ({ id, transcription, score, max: 2 });
  const records = new Map([[page.name,[b('C','铁'),b('D',''),b('A','HCl（浓）'),b('B','水',0)]]]);
  const [job] = inkJobs({ folder: 'F', pages: [page], rules, records }, settings);
  assert.deepEqual(job.body.areas, [[0, 0, 1, 1, 4, 2]]);
  assert.equal(job.items[0].blank.id, 'C');
});

test('整卷开关与批次同步，默认无请求，持久化只读建议，改分和开关关闭均会隐藏旧提示', async t => {
  const els = new Map(), values = new Map(), prefs = new Map(), posts = [];
  const $ = id => {
    if (!els.has(id)) els.set(id, new FakeElement('div', id));
    return els.get(id);
  };
  let entry = cache(), reads = 0;
  const original = structuredClone(entry);
  const live = { id: question.id, result: question };
  const card = new FakeElement('article');
  card.dataset.qid = question.id;
  card.querySelectorAll = () => card.children;
  const crops = [];
  card.ownerDocument = {
    createElement(tag) {
      const el = new FakeElement(tag);
      el.remove = () => { card.children = card.children.filter(n => n !== el); };
      if (tag === 'canvas') el.getContext = () => ({ drawImage: (...args) => crops.push(args.slice(1, 5)) });
      return el;
    },
  };
  const panel = createPaperInkPanel({
    getElement: $, state: { config: { scanner: { rotation: 90 } }, templates: [],
      activeFileKey: page.key, activeFileMtime: page.mtimeMs, paperRotation: 90,
      stageMode: 'graded', paperCanvas: { width: 1000, height: 2000 } },
    scoreOverlay: { items: [live], questionTone: () => 'full', detailListEl: { querySelectorAll: () => [card] } },
    getQueueController: () => ({ makePageToken: () => ({ folderEpoch: 1 }) }),
    getActiveQueueFiles: () => [{ ...page }], getActiveFolderKey: () => 'F',
    getCachedEntryForQueueItem: () => entry,
  }, {
    request: async (url, opts) => {
      if (!opts.body) { reads++; return { ready: true, automatic: true }; }
      posts.push(opts.body);
      return { rows: [prediction] };
    },
    storage: { getItem: k => prefs.get(k), setItem: (k, v) => prefs.set(k, v) },
    repository: {
      loadRecord: async key => values.get(JSON.stringify(key)),
      updateRecords: async changes => changes.map(({ key, update }) => {
        const v = update(values.get(JSON.stringify(key)));
        values.set(JSON.stringify(key), v);
        return v;
      }),
    },
  });
  t.after(panel.bind());
  panel.sync();
  assert.equal($('paperInkEnabled').checked, false);
  await panel.gradeSaved('F', [page]);
  assert.equal(reads, 0);
  assert.equal(posts.length, 0);
  $('paperBatchInkEnabled').checked = true;
  $('paperBatchInkEnabled').dispatch('change');
  assert.equal($('paperInkEnabled').checked, true);
  await panel.gradeSaved('old', [page]);
  await panel.gradeSaved('F', [{ ...page, mtimeMs: 999 }]);
  assert.equal(posts.length, 0);
  await panel.gradeSaved('F', [page]);
  assert.equal(reads, 1);
  assert.equal(posts.length, 1);
  const [row] = paperReviewRows(page, entry, [], panel.hints(page));
  assert.deepEqual(row.reasons, ['ink']);
  assert.equal(row.points, '6 / 6 分');
  assert.match(row.question, /第 2 空/);
  assert.match(row.basis, /漂白.*褪色/);
  assert.equal($('paperInkQueue').hidden, false);
  assert.deepEqual(crops, [[300, 700, 100, 100]]);
  assert.equal(card.children.length, 1);
  const reading = card.children[0].children[2].textContent;
  assert.equal(reading, '批阅时读作「漂白」，复核时读作「褪色」。');
  const details = card.children[0].children[3];
  assert.equal(details.tagName, 'DETAILS');
  assert.match(details.children.at(-1).textContent, /SSM「褪色」.*PPH「褪色」/);
  live.result = { ...question, transcription: '100；还原；NaCl' };
  panel.annotate();
  assert.equal(card.children.length, 0, '重新批阅时旧笔迹不得附在新转写上');
  live.result = question;
  panel.annotate();
  assert.equal(card.children.length, 1);
  assert.deepEqual(entry, original);
  $('paperInkEnabled').checked = false;
  $('paperInkEnabled').dispatch('change');
  assert.equal(panel.hints(page), undefined);
  assert.equal(card.children.length, 0);
  $('paperInkEnabled').checked = true;
  $('paperInkEnabled').dispatch('change');
  await tick();
  assert.equal(panel.hints(page).size, 1);
  assert.equal(posts.length, 1);
  entry = cache({ ...question, manualScore: 6 });
  panel.sync();
  assert.equal(panel.hints(page), undefined);
});

test('整卷和逐空共用本机进程，后台识别不会相互抢占，取消等待时不再发送', async () => {
  const first = createDeferred();
  const sequence = [];
  const request = async (url, { body }) => {
    if (!body) return { ready: true, automatic: true };
    sequence.push(body.folder);
    return sequence.length === 1 ? first.promise : { rows: [prediction] };
  };
  const view = data => createInkReview({
    context: () => data, changed() {}, request,
    repository: { async loadRecord() {}, async updateRecords(changes) { return changes.map(c => c.update([])); } },
  });
  const paper = view(ctx()), dropped = view({ ...ctx(), folder: 'old' });
  const daily = view({ folder: 'daily', pages: [page], rules: { front: '', back: '1 | 2 | 漂白' },
    records: new Map([[page.name, [{ id: '1', transcription: '漂白', score: 2, max: 2 }]]]) });
  await Promise.all([paper, dropped, daily].map(v => v.reset(settings)));
  const all = [paper.run(), dropped.run(), daily.run()];
  dropped.cancel();
  await tick();
  assert.deepEqual(sequence, ['folder']);
  first.resolve({ rows: [prediction] });
  await Promise.all(all);
  assert.deepEqual(sequence, ['folder', 'daily']);
  assert.equal(paper.hints().size, 1);
  assert.equal(dropped.hints().size, 0);
  assert.equal(daily.hints().size, 1);
});

test('整卷在识别期间追加扫描页，按新版队列继续。晚到结果不能覆盖人工分或串到新文件', async () => {
  const first = createDeferred();
  const second = { ...page, name: '02.png', key: 'folder:02.png' };
  const data = ctx();
  let posts = 0;
  const review = createInkReview({
    context: () => data, changed() {},
    repository: { async loadRecord() {}, async updateRecords(changes) { return changes.map(c => c.update([])); } },
    request: async (_url, { body }) => {
      if (!body) return { ready: true, automatic: true };
      if (posts++ === 0) return first.promise;
      assert.deepEqual(body.targets, [[1, 0]]);
      return { rows: [prediction] };
    },
  });
  await review.reset({ enabled: true });
  const start = review.run([page]);
  data.pages = [{ ...page }, second];
  data.records.set(second.name, data.records.get(page.name));
  data.records.delete(page.name);
  await review.run([second]);
  first.resolve({ rows: [prediction] });
  await start;
  assert.equal(posts, 2);
  assert.deepEqual([...review.hints().keys()], [second.name]);
  data.pages[1] = { ...second, mtimeMs: 200 };
  assert.equal(review.hints().size, 0);
});
