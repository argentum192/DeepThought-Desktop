import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate as nextTurn } from 'node:timers/promises';
import {
  FakeElement,
  collectInputs,
  installDailyDomEnvironment,
  waitForCondition,
} from './helpers/fake-daily-dom.mjs';
import { mountDaily } from './helpers/mount-daily.mjs';
import {
  buildPageKey,
  buildPrefsKey,
  createDailyRepository,
  readDailyPrefs,
} from '../public/daily/repository.js';
import {
  buildDailyCsvText,
  buildDailyMaskPdfBytes,
  dailyPairingReview,
} from '../public/daily/output.js';
import { dailyScanPages } from '../public/scan-order.js';
import { buildExecutionPlan } from '../public/shared/execution-plan.js';

const folder = 'D:\\synthetic-pairing';
const rule = 'Q1 | 5 | A';
const files = [1, 2, 3, 4].map((i) => ({
  name: '00' + i + '.png',
  size: 200 + i,
  mtimeMs: i,
}));
const htmlText = await readFile(
  new URL('../public/index.html', import.meta.url),
  'utf8',
);

async function openDaily(t, { legacy = false, overrides = {} } = {}) {
  const downloads = { items: [] };
  const prefs = {
    front: rule,
    back: rule,
    scanMode: 'front',
    batchConcurrency: 1,
    ...overrides,
  };
  const env = installDailyDomEnvironment({
    htmlText,
    baseUrl: '',
    downloads,
    idbBacking: new Map(),
    localStorageMap: new Map([[buildPrefsKey(folder), JSON.stringify(prefs)]]),
  });
  const $ = (id) => env.elements.get(id);
  const confirmations = [];
  const requests = [];
  const priorConfirm = globalThis.confirm;
  globalThis.confirm = (msg) => {
    confirmations.push(msg);
    return false;
  };
  let app;
  t.after(() => {
    app?.dispose();
    env.restore();
    if (priorConfirm === undefined) delete globalThis.confirm;
    else globalThis.confirm = priorConfirm;
  });
  let calls = 0;
  const blank = {
    id: 'Q1',
    max: 5,
    x: 0.5,
    y: 0.5,
    answer: 'A',
    reason: 'test',
  };
  const repo = createDailyRepository();
  const key = buildPageKey(folder, { ...files[0], side: 'front' }, rule);
  if (legacy)
    await repo.saveRecord(key, [{ ...blank, score: 0, manual: true }]);
  globalThis.fetch = async (url, init) => {
    if (url === '/api/config')
      return Response.json({
        scanner: { firstSide: 'front', folderPath: folder },
        provider: { active: 'google', hasGoogleApiKey: true },
      });
    if (url === '/api/templates') return Response.json({ templates: [] });
    if (url === '/api/folder/files?sort=name-asc')
      return Response.json({ displayPath: folder, files });
    requests.push({ url, payload: init?.body && JSON.parse(init.body) });
    if (url.startsWith('/api/folder/image?'))
      return new Response('stub bitmap');
    if (url === '/api/daily/prepare')
      return Response.json({ error: '模型配置已变更' }, { status: 409 });
    assert.equal(url, '/api/daily/grade');
    return Response.json({ blanks: [{ ...blank, score: ++calls }] });
  };
  app = await mountDaily();
  await waitForCondition(
    () => $('path').value && !$('setup').disabled,
    '载入合成目录',
  );
  async function dispatch(id, event = 'click') {
    $(id).dispatch(event);
    await nextTurn();
    await waitForCondition(
      () => !$('setup').disabled,
      () => $('notice').textContent,
    );
  }
  const sync = async (next) => {
    app.state.listing = { displayPath: folder, files: next };
    await app.syncDaily();
  };
  return {
    $,
    app,
    key,
    repo,
    requests,
    confirmations,
    downloads: downloads.items,
    dispatch,
    sync,
  };
}

test('双面移走中间两页后只保留单页成绩，核对后才允许合计和批量输出', async (t) => {
  const { $, dispatch, sync, downloads, confirmations, repo, key } =
    await openDaily(t);
  await dispatch('batch');
  await dispatch('csv');
  const original = await downloads[0].blob.text();
  assert.match(original, /"001\.png","正面","3"/);
  assert.match(original, /"004\.png","背面","7"/);
  const before = await repo.loadRecord(key);
  assert.equal(before[0].pairing.partner, '002.png');
  await sync([files[0], files[3]]);
  assert.match($('score').textContent, /本页 4 .*配对待核/);
  assert.doesNotMatch($('score').textContent, /整卷 5/);
  assert.match($('dailyPairingStatus').textContent, /2 页配对变化/);
  assert.equal($('dailySettled').textContent, '已定分 0 / 2 页');
  assert.match($('dailyMaskState').textContent, /待核对配对/);
  assert.equal($('proof').disabled, false);
  for (const id of ['csv', 'download', 'print', 'reviewLog']) {
    assert.equal($(id).disabled, true);
    await dispatch(id); // A synthetic event must not bypass the disabled control.
  }
  assert.equal(downloads.length, 1);
  await dispatch('confirmDailyPairing');
  assert.match(confirmations[0], /001\.png.*002\.png.*004\.png/);
  assert.equal($('csv').disabled, true, '取消核对后仍拦截');
  globalThis.confirm = () => true;
  await dispatch('confirmDailyPairing');
  assert.match($('score').textContent, /整卷 5 \/ 10/);
  assert.equal($('dailySettled').textContent, '定分完成 2 / 2 页');
  assert.equal($('download').disabled, false);
  await dispatch('csv');
  assert.match(await downloads[1].blob.text(), /"001\.png","正面","5"/);
  assert.deepEqual(await repo.loadRecord(key), before);
  await sync([files[0], files[3], { ...files[1], name: '005.png' }]);
  assert.equal($('csv').disabled, true, '文件列表变化使原确认失效');
  await sync(files);
  assert.equal($('csv').disabled, false);
  assert.equal($('confirmDailyPairing').hidden, true);
});

test('未选择冲突策略的目录默认交给教师，已有设置和并发偏好保留', async (t) => {
  const { $, dispatch } = await openDaily(t, {
    overrides: { batchConcurrency: undefined },
  });
  assert.equal($('conflictPolicy').value, 'human');
  assert.equal($('decisionMode').value, 'detail');
  assert.equal($('decisionThreshold').value, '0.98');
  assert.equal($('batchConcurrency').value, '3');
  assert.equal($('allowPending').checked, false);
  $('conflictPolicy').value = 'review';
  await dispatch('conflictPolicy', 'change');
  assert.equal(readDailyPrefs(folder).conflictPolicy, 'review');
});

test('明确采用复核分的旧目录不会被新默认值改写', async (t) => {
  const { $, dispatch } = await openDaily(t, {
    overrides: {
      conflictPolicy: 'review',
      decisionPrefs: { mode: 'smart', threshold: 0.81 },
    },
  });
  assert.equal($('conflictPolicy').value, 'review');
  assert.equal($('decisionMode').value, 'smart');
  assert.equal($('decisionThreshold').value, '0.81');
  assert.equal($('batchConcurrency').value, '1');
  await dispatch('batchConcurrency', 'change');
  assert.equal(readDailyPrefs(folder).conflictPolicy, 'review');
});

test('同页逐空跳转，按回车保存零分并跨页，排队复核与待定位不混入教师核分', async (t) => {
  const rules = [rule, 'Q2 | 5 | B', 'Q3 | 5 | C'].join('\n');
  const { $, repo, dispatch, sync, requests } = await openDaily(t, {
    overrides: { front: rules, back: rules },
  });
  const pair = files.slice(0, 2);
  const pages = dailyScanPages(pair, 'front');
  const key = (i) => buildPageKey(folder, pages[i], rules);
  const blank = (id, score, route = 'human') => ({
    id,
    max: 5,
    score,
    x: 0.5,
    y: 0.5,
    reason: 'test',
    answer: 'A',
    audit: { route },
  });
  await repo.saveRecord(key(0), [
    { ...blank('Q1', null), pairing: pages[0].pairing },
    blank('Q2', null),
    blank('Q3', null, 'pending'),
  ]);
  await repo.saveRecord(key(1), [
    { ...blank('Q1', null), pairing: pages[1].pairing },
    { ...blank('Q2', 0), x: null, y: null },
    blank('Q3', 5),
  ]);
  let focused;
  t.mock.method(FakeElement.prototype, 'focus', function () {
    focused = this;
  });
  await sync(pair);
  assert.match($('progress').textContent, /已评 1 \/ 2 页/);
  assert.equal($('dailySettled').textContent, '已定分 0 / 2 页');
  assert.equal($('meter').value, 0);
  assert.equal($('dailyPending').textContent, '教师待核 2 页 / 3 空');
  assert.equal($('dailyUnplaced').textContent, '待定位 1 页 / 1 空');
  assert.match($('queueStatus').textContent, /等待复核 1 空/);
  assert.equal($('print').disabled, true);
  const fields = () => collectInputs($('results'));
  await dispatch('scoreReview');
  assert.equal(focused, fields()[0]);
  await dispatch('scoreReview');
  assert.equal(focused, fields()[1]);
  const enter = async (value) => {
    focused.value = value;
    await focused.onkeydown({ key: 'Enter', preventDefault() {} });
  };
  await enter('6');
  assert.match($('notice').textContent, /分数超出范围/);
  assert.equal((await repo.loadRecord(key(0)))[1].score, null);
  await enter('0');
  assert.equal((await repo.loadRecord(key(0)))[1].score, 0);
  assert.equal($('pages').value, '1', '应跳过排队的 Q3');
  assert.equal(focused, fields()[0]);
  await enter('1');
  assert.equal($('meter').value, 1);
  assert.equal($('pages').value, '0', '从末页回到首页');
  assert.equal(focused, fields()[0]);
  await enter('2');
  assert.equal($('dailyPending').hidden, true);
  assert.equal($('scoreReview').disabled, true);
  assert.equal($('dailySettled').textContent, '已定分 1 / 2 页');
  await dispatch('pendingToHuman');
  assert.match($('progress').textContent, /已评 2 \/ 2 页/);
  assert.equal($('dailyPending').textContent, '教师待核 1 页 / 1 空');
  await dispatch('scoreReview');
  assert.equal(focused, fields()[2]);
  await enter('0');
  assert.equal($('dailySettled').textContent, '定分完成 2 / 2 页');
  assert.equal($('meter').value, 2);
  assert.match($('dailyMaskState').textContent, /待定位/);
  assert.equal($('print').disabled, true);
  $('maskSide').value = 'front';
  await dispatch('maskSide', 'change');
  assert.equal($('dailyMaskState').textContent, '正面套印可用');
  assert.equal($('print').disabled, false);
  assert.deepEqual(requests, []);
});

test('待核跳过需主动选择，校准偏移使背面超出纸边时整批套印状态撤回', async (t) => {
  const { $, dispatch } = await openDaily(t);
  await dispatch('batch');
  assert.equal($('dailyMaskState').textContent, '整批套印可用');
  const field = collectInputs($('results'))[0];
  field.value = '';
  await field.onchange();
  assert.match($('dailyMaskState').textContent, /待核分/);
  assert.equal($('print').disabled, true);
  $('allowPending').checked = true;
  await dispatch('allowPending', 'change');
  assert.match($('dailyMaskState').textContent, /将跳过 1 空/);
  assert.equal($('print').disabled, false);
  assert.equal($('dailySettled').textContent, '已定分 3 / 4 页');
  $('width').value = '100';
  $('backX').value = '49';
  await dispatch('backX', 'change');
  assert.equal($('print').disabled, true);
  assert.equal($('download').disabled, true);
  assert.match($('maskSummary').textContent, /标记超出纸边/);
  assert.doesNotMatch($('dailyMaskState').textContent, /可用/);
  $('maskSide').value = 'front';
  await dispatch('maskSide', 'change');
  assert.equal($('print').disabled, false);
});

test('旧逐空记录仍可查看人工零分，双面未经验证时提示并等待核对', async (t) => {
  const { $, repo, key } = await openDaily(t, { legacy: true });
  assert.match($('score').textContent, /本页 0 \/ 5/);
  assert.match($('dailyPairingStatus').textContent, /旧记录配对未经验证/);
  assert.equal($('csv').disabled, true);
  assert.equal((await repo.loadRecord(key))[0].pairing, undefined);
});

test('逐空制表锁定打开文件选择器时的模型配置，切换模型后不改原评分表', async (t) => {
  const { $, app, dispatch, requests } = await openDaily(t);
  const version = () =>
    buildExecutionPlan(app.configClient.get()).configVersion;
  const initial = version();
  const before = globalThis.FileReader;
  t.after(() => {
    if (before === undefined) delete globalThis.FileReader;
    else globalThis.FileReader = before;
  });
  globalThis.FileReader = class {
    readAsDataURL() {
      this.result = 'data:image/png;base64,YQ==';
      this.onload();
    }
  };
  await dispatch('prepare');
  app.configClient.acceptPublicConfig({
    provider: { googleModels: { review: 'synthetic-other-model' } },
  });
  assert.notEqual(version(), initial);
  $('reference').files = [{ name: 'key.png', size: 1 }];
  await dispatch('reference', 'change');
  assert.equal(requests.at(-1).url, '/api/daily/prepare');
  assert.equal(requests.at(-1).payload.expectedConfigVersion, initial);
  assert.match($('notice').textContent, /模型配置已变更/);
  assert.equal($('front').value, rule);
  assert.equal($('back').value, rule);
});

test('精细单页、连批和试判均在读图前指出错误分档的面次和行号', async (t) => {
  const { $, dispatch, requests } = await openDaily(t);
  $('front').value = 'Q1 | 2 | 【分档=0,2】A\nQ2 | 2 | 【分档=0，2】B';
  await dispatch('front', 'change');
  for (const action of ['one', 'batch', 'tryDecision']) {
    $('notice').textContent = '';
    await dispatch(action);
    assert.match($('notice').textContent, /正面评分表第 2 行分档格式有误/);
    assert.equal(requests.length, 0);
  }
});

test('旧窗口仍显示未评时，单页批阅先读到人工零分，不请求模型', async (t) => {
  const { $, key, repo, dispatch, requests } = await openDaily(t);
  const manual = [
    { id: 'Q1', max: 5, score: 0, scoreEdited: true, manual: true },
  ];
  await createDailyRepository().saveRecord(key, manual);
  assert.equal($('one').textContent, '批阅本页');
  await dispatch('one');
  assert.equal(requests.length, 0);
  assert.match($('notice').textContent, /未覆盖/);
  assert.match($('score').textContent, /本页 0 \/ 5/);
  assert.deepEqual(await repo.loadRecord(key), manual);
});

test('先配对再筛选，检测同名替换和模式变化；末页补扫与纯单面不误拦', () => {
  const pages = dailyScanPages(files, 'back', 'front');
  const records = new Map(
    pages.map((p) => [p.name, [{ pairing: p.pairing, score: 0 }]]),
  );
  assert.equal(pages[0].pairing.partner, files[0].name);
  assert.equal(
    dailyPairingReview(dailyScanPages(files, 'back'), records).blocked,
    false,
  );
  for (const patch of [{ mtimeMs: 99 }, { size: 99 }]) {
    const next = [{ ...files[0], ...patch }, ...files.slice(1)];
    const changed = dailyScanPages(next, 'back');
    assert.match(dailyPairingReview(changed, records).summary, /配对变化/);
    assert.throws(() => buildDailyCsvText(changed, records), /配对变化/);
    assert.throws(
      () => buildDailyMaskPdfBytes({ pages: changed, records }),
      /配对变化/,
    );
  }
  assert.equal(
    dailyPairingReview(dailyScanPages(files, 'single'), records).blocked,
    true,
  );
  const odd = dailyScanPages(files.slice(0, 3), 'front').at(-1);
  const trailing = new Map([[odd.name, [{ pairing: odd.pairing, score: 0 }]]]);
  assert.equal(
    dailyPairingReview(dailyScanPages(files, 'front'), trailing).blocked,
    false,
  );
  const single = dailyScanPages(files, 'single');
  assert.equal(
    dailyPairingReview(single, new Map([[odd.name, [{ score: 0 }]]])).blocked,
    false,
  );
});
