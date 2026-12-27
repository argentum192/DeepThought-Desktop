import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { inkEligible, inkDisagreement } from '../public/daily/ink-rules.js';
import { readInkBoxes } from '../public/daily/ink-editor.js';
import { createInkReview } from '../public/daily/ink-review.js';
import { INK_ENDPOINT, inkJobs, inkEvidence, inkLayout } from '../public/daily/ink-plan.js';
import { buildPageKey, buildPrefsKey, createDailyRepository, readDailyPrefs } from '../public/daily/repository.js';
import { dailyReviewRows, filterReviewRows } from '../public/app/review-rows.js';
import { buildDailyCsvText, buildDailyMaskPdfBytes } from '../public/daily/output.js';
import { collectInputs, installDailyDomEnvironment, waitForCondition } from './helpers/fake-daily-dom.mjs';
import { mountDaily } from './helpers/mount-daily.mjs';

const folder = 'D:\\synthetic-ink';
const blank = Object.freeze({
  id: '1', score: 2, max: 2, x: .5, y: .5, transcription: '漂白', answer: '漂白', reason: '原判依据',
});
const file = { name: '1.png', mtimeMs: 42, size: 99 };
const page = { ...file, side: 'front' };
const rules = { front: '1 | 2 | 漂白', back: '1 | 2 | 蓝色' };
const rect = [.2, .3, .4, .35];
const layout = { rules: rules.front, boxes: [{ id: '1', rect }] };
const settings = { enabled: true, layouts: { front: layout } };
const prediction = { ssm: '褪色', pph: '衣褪色', rect };
const context = () => ({ folder, pages: [page], rules, records: new Map([[page.name, [blank]]]) });

test('EduOCR 只查有中文转写的原判满分空，跳过人工、排队、未定和不可辨认的作答', () => {
  assert.equal(inkEligible(blank), true);
  for (const override of [
    { manual: true }, { scoreEdited: true }, { score: null }, { score: 1 }, { score: '2' },
    { max: 0, score: 0 }, { pendingReview: {} }, { audit: { route: 'human' } },
    ...['', '未作答', '？', '无法辨认', 'H₂SO₄', '36', null].map(transcription => ({ transcription })),
  ]) assert.equal(inkDisagreement({ ...blank, ...override }, prediction), null);
});

test('一致或相近且均更远才提示，50% 含等号，与原转写相似度并列不提示', () => {
  const decide = (ssm, pph, transcription = '漂白') => inkDisagreement({ ...blank, transcription }, { ssm, pph });
  assert.deepEqual(decide('褪 色', '褪色'), { ssm: '褪色', pph: '褪色', exact: true });
  assert.equal(decide('甲乙', '甲丙').exact, false);
  assert.equal(decide('甲乙', '甲丙', '甲丁'), null);
  assert.equal(decide('衣食住', '衣色', '还原'), null);
  assert.equal(decide('强氧化', '漂 白'), null);
  assert.equal(decide('甲乙', '丙丁'), null);
  for (const bad of ['', '#', '□', '不清？', null, 1, '甲'.repeat(121)])
    assert.equal(decide(bad, bad), null);
});

test('仅排除评分表明确接受的同义写法，不把否定条件、扣分项当作可接受答案', () => {
  const conflict = answer => inkDisagreement({ ...blank, transcription: '电子转移', answer },
    { ssm: '电子的转移', pph: '电子的转移' });
  for (const rule of ['电子转移，也接受电子的转移、电子得失或偏移', '电子转移，也可接受“电子的转移”', '电子转移或电子的转移'])
    assert.equal(conflict(rule), null);
  for (const rule of ['电子转移', '电子转移，不接受电子的转移', '电子转移，写“电子的转移”判错',
    '电子转移，也接受电子的转移，但缺少条件判错']) assert.equal(conflict(rule).exact, true);
});

test('同面分组，明确框选，发往本地服务的载荷不带题号、规则、分数、文字和模型凭据', () => {
  const pages = Array.from({ length: 12 }, (_, i) => ({ ...page, name: i + '.png', side: i % 2 ? 'back' : 'front' }));
  const ctx = { folder, pages, rules, records: new Map(pages.map(p => [p.name, [blank]])) };
  assert.deepEqual(inkJobs(ctx, { ...settings, enabled: 1 }), []);
  assert.deepEqual(inkJobs(ctx, { enabled: true }), []);
  assert.deepEqual(inkLayout(settings, 'front', '1 | 2 | 熔融'), []);
  const jobs = inkJobs(ctx, settings);
  assert.deepEqual(jobs.map(j => j.items.length), [5, 1]);
  assert.equal(jobs[1].body.pages.length, 5);
  assert.deepEqual(jobs[1].body.targets, [[4, 0]]);
  const [only] = inkJobs(ctx, settings, new Set([pages[2]]));
  assert.deepEqual(only.body.targets, [[1, 0]]);
  assert.equal(only.body.pages.length, 5);
  assert.deepEqual(Object.keys(only.body).sort(), ['boxes', 'enabled', 'folder', 'pages', 'targets']);
  assert.doesNotMatch(JSON.stringify(only.body), /漂白|原判|answer|score|token|transcription/);
  assert.throws(() => inkEvidence(only, { rows: [] }), /不完整/);
  assert.throws(() => inkEvidence(only, { rows: [{ ...prediction, rect: [-1, 0, 1, 1] }] }), /无效/);
});

test('改用自动定位保留旧裁框，切回时恢复原坐标，旧组件不会误用自动请求', () => {
  const auto = { ...settings, automatic: true, preferAuto: true };
  const [job] = inkJobs(context(), auto);
  assert.deepEqual(job.body.areas, [[0, 0, 1, 1, 1, 0]]);
  assert.equal(job.body.boxes, undefined);
  assert.deepEqual(inkJobs(context(), { ...auto, automatic: false }), []);
  const [restored] = inkJobs(context(), { ...auto, preferAuto: false });
  assert.deepEqual(restored.body.boxes, [rect]);
  assert.equal(restored.body.areas, undefined);
});

test('导入裁框必须按空号逐个验证，不接收跨页大框、重复项和不匹配的空号', () => {
  const data = { format: 'eduocr-boxes-v1', boxes: layout.boxes };
  assert.deepEqual(readInkBoxes(data, [blank]).get('1'), rect);
  for (const boxes of [[{ id: '1', rect: [0, 0, 1, 1] }], [], [...data.boxes, ...data.boxes],
    [{ id: '2', rect }], [{ id: '1', rect: [0, .2, -1, .3] }]])
    assert.throws(() => readInkBoxes({ ...data, boxes }, [blank]));
});

test('关停或切换目录时取消识别，晚到的结果不能写入，组件缺失和失败不影响已评记录', async () => {
  const ctx = context();
  const original = structuredClone(ctx.records);
  let reply, signal, calls = 0, writes = 0, ready = true, fail = false;
  const review = createInkReview({
    context: () => ctx, changed() {},
    repository: { async loadRecord() {}, async updateRecords() { writes++; } },
    async request(url, opts) {
      assert.equal(url, INK_ENDPOINT);
      calls++;
      if (!opts.body) return { ready };
      if (fail) throw new Error('模拟识别失败');
      signal = opts.signal;
      return new Promise(resolve => { reply = resolve; });
    },
  });
  await review.reset({});
  await review.run();
  assert.equal(calls, 0);
  await review.reset(settings);
  const task = review.run();
  assert.equal(review.state.running, true);
  await review.reset({ ...settings, enabled: false });
  assert.ok(signal.aborted);
  reply({ rows: [prediction] });
  await task;
  assert.equal(writes, 0);
  assert.equal(review.hints().size, 0);
  ready = false;
  await review.reset(settings);
  await review.run();
  assert.equal(review.state.ready, false);
  assert.equal(calls, 3);
  ready = fail = true;
  await review.reset(settings);
  await review.run();
  assert.match(review.state.status, /模拟识别失败/);
  assert.equal(writes, 0);
  assert.deepEqual(ctx.records, original);
});

async function mount(t, enabled = false) {
  const backing = new Map(), calls = [], downloads = { items: [] };
  const prefs = { ...rules, scanMode: 'single', inkReview: { ...settings, enabled } };
  const env = installDailyDomEnvironment({
    htmlText: await readFile(new URL('../public/index.html', import.meta.url), 'utf8'),
    baseUrl: '', downloads, idbBacking: backing,
    localStorageMap: new Map([[buildPrefsKey(folder), JSON.stringify(prefs)]]),
  });
  const $ = id => env.elements.get(id);
  const repo = createDailyRepository();
  const key = buildPageKey(folder, page, rules.front);
  let app, complete;
  t.after(() => { app?.dispose(); env.restore(); });
  globalThis.fetch = async (url, opts) => {
    if (url === '/api/config') return Response.json({
      scanner: { firstSide: 'single', folderPath: folder },
      provider: { active: 'google', hasGoogleApiKey: true },
    });
    if (url === '/api/templates') return Response.json({ templates: [] });
    if (url === '/api/folder/files?sort=name-asc') return Response.json({ displayPath: folder, files: [file] });
    if (url.startsWith('/api/folder/image?')) return new Response(new Uint8Array(file.size));
    calls.push([url, opts?.method]);
    if (url === '/api/daily/grade') return Response.json({ blanks: [blank] });
    if (url === INK_ENDPOINT) {
      if (!opts?.body) return Response.json({ ready: true });
      assert.equal((await repo.loadRecord(key))[0].score, 2);
      return new Promise(resolve => {
        complete = () => resolve(Response.json({ rows: [{ ...prediction, score: 0, manual: true }] }));
      });
    }
    throw new Error('意外请求 ' + url);
  };
  app = await mountDaily();
  await waitForCondition(() => $('path').value && !$('setup').disabled, '加载目录');
  async function dispatch(id, type = 'click') {
    $(id).dispatch(type);
    await nextTurn();
    await waitForCondition(() => !$('setup').disabled, () => $('notice').textContent);
  }
  return { $, app, calls, dispatch, key, repo, backing, async finish() {
    await waitForCondition(() => complete, '笔迹请求');
    complete();
    complete = null;
    await waitForCondition(() => $('inkStop').hidden, '结束笔迹复核');
  } };
}

test('逐空控制器默认无额外请求，手动回看只增加提示；保留原分、重查和开关切换不写成绩', async t => {
  const { $, app, calls, dispatch, key, repo, backing, finish } = await mount(t);
  assert.equal($('inkEnabled').checked, false);
  assert.equal($('maskNextStep').hidden, false);
  assert.match($('maskNextStep').textContent, /还有 1 页没批.*逐空批阅/);
  await dispatch('one');
  assert.equal($('maskNextStep').hidden, true);
  assert.match($('positionHint').textContent, /本页每一空都有勾叉位置/);
  assert.equal(calls.some(([url]) => url === INK_ENDPOINT), false);
  assert.equal(backing.has('paper-grader-ink'), false);
  const prior = await repo.loadRecord(key);
  const snapshot = () => app.daily.getReviewState();
  const dimensions = { width: 210, height: 297, frontX: 0, frontY: 0, backX: 0, backY: 0 };
  const outputs = () => {
    const { records, pages } = snapshot();
    return [buildDailyCsvText(pages, records), buildDailyMaskPdfBytes({ records, pages, positions: {}, dimensions })];
  };
  const baseline = outputs();
  const originalProgress = $('dailySettled').textContent;
  $('inkEnabled').checked = true;
  await dispatch('inkEnabled', 'change');
  assert.equal(readDailyPrefs(folder).inkReview.enabled, true);
  assert.equal($('inkRun').disabled, false);
  await dispatch('inkRun');
  const [input] = collectInputs($('results'));
  input.value = '1';
  await finish();
  assert.equal(collectInputs($('results'))[0], input);
  assert.equal(input.value, '1');
  assert.equal($('dailySettled').textContent, originalProgress);
  assert.equal($('scoreReview').disabled, true);
  assert.equal($('csv').disabled, false);
  assert.equal($('download').disabled, false);
  assert.deepEqual(outputs(), baseline);
  const { inkHints, pages, records } = snapshot();
  const items = dailyReviewRows(pages[0], records.get(file.name), inkHints.get(file.name));
  assert.equal(filterReviewRows(items, { reason: 'ink' }).length, 1);
  assert.deepEqual(items[0].reasons, ['ink']);
  assert.match(items[0].basis, /批阅时读作「漂白」.*复核时读作「褪色」或「衣褪色」.*原判依据/);
  assert.doesNotMatch(items[0].basis, /SSM|PPH/);
  await app.daily.openReviewItem(file.name, '1');
  const row = $('results').children[0];
  const note = row.children.find(n => n.className === 'ink-note');
  const details = note.children.find(n => n.className === 'ink-readings');
  assert.equal(details.tagName, 'DETAILS');
  assert.match(details.children.at(-1).textContent, /SSM「褪色」.*PPH「衣褪色」/);
  await note.children.at(-1).children.at(-1).onclick();
  assert.equal(snapshot().inkHints.size, 0);
  await dispatch('inkRun');
  await finish();
  assert.equal(snapshot().inkHints.size, 0);
  $('inkEnabled').checked = false;
  await dispatch('inkEnabled', 'change');
  assert.equal($('inkStrip').hidden, true);
  assert.deepEqual(await repo.loadRecord(key), prior);
  assert.deepEqual(outputs(), baseline);
  assert.equal(calls.filter(([url]) => url === '/api/daily/grade').length, 1);
});

test('启用后自动检查刚保存的批阅；教师改分先完成时，迟到的提示不能覆盖人工决定', async t => {
  const { $, app, dispatch, repo, key, finish } = await mount(t, true);
  await dispatch('batch');
  assert.equal($('inkStop').hidden, false);
  const [input] = collectInputs($('results'));
  input.value = '1';
  await input.onchange();
  const manual = await repo.loadRecord(key);
  assert.equal(manual[0].score, 1);
  assert.equal(manual[0].scoreEdited, true);
  await finish();
  assert.deepEqual(await repo.loadRecord(key), manual);
  assert.equal(app.daily.getReviewState().inkHints.size, 0);
});
