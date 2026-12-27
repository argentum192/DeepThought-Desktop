import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { runDailyGrade } from '../public/daily/batch.js';
import {
  buildPageKey,
  createDailyRepository,
} from '../public/daily/repository.js';
import { createDeferred } from './helpers/deferred.mjs';
import { makeFakeIndexedDB } from './helpers/fake-daily-dom.mjs';

const result = (score) => ({ blanks: [{ id: '1', max: 10, score }] });

function batch(count = 4) {
  return {
    batch: true,
    pages: Array.from({ length: count }, (_, i) => ({
      name: i + '.jpg',
      size: 100 + i,
      mtimeMs: 200 + i,
      side: i % 2 ? 'back' : 'front',
      pageNumber: i + 1,
    })),
    folderKey: 'scan',
    rulesBySide: { front: '1 | 10 | A', back: '1 | 10 | B' },
    records: new Map(),
    loadImage: async (page) => page.pageNumber - 1,
    repository: { saveRecord: async () => {} },
  };
}

for (const [concurrency, expected] of [
  [undefined, 3],
  [99, 6],
]) {
  test(
    '逐空连批实际在途数为 ' +
      expected +
      (concurrency ? '（上限）' : '（默认）'),
    async () => {
      const hold = createDeferred();
      let active = 0;
      let peak = 0;
      const run = runDailyGrade({
        ...batch(10),
        concurrency,
        async requestGrade({ image }) {
          peak = Math.max(peak, ++active);
          await hold.promise;
          active--;
          return result(image);
        },
      });
      await nextTurn();
      assert.equal(active, expected);
      hold.resolve();
      assert.equal((await run).gradedCount, 10);
      assert.equal(peak, expected);
    },
  );
}

test('连批不覆盖在途期间另一窗口保存的人工零分，确认单页重评仍可替换', async () => {
  const options = batch(1);
  const indexedDB = makeFakeIndexedDB(new Map());
  const repository = createDailyRepository({ indexedDB });
  const teacher = createDailyRepository({ indexedDB });
  const key = buildPageKey('scan', options.pages[0], options.rulesBySide.front);
  const manual = [{ id: '1', max: 10, score: 0, scoreEdited: true }];
  await runDailyGrade({
    ...options,
    repository,
    async requestGrade() {
      await teacher.saveRecord(key, manual);
      return result(8);
    },
  });
  assert.deepEqual(options.records.get('0.jpg'), manual);
  assert.deepEqual(await repository.loadRecord(key), manual);
  await runDailyGrade({
    ...options,
    repository,
    batch: false,
    confirm: () => true,
    requestGrade: async () => result(7),
  });
  assert.deepEqual(await teacher.loadRecord(key), result(7).blanks);
});

test('慢页未完成时立即补位，乱序回包按原页和正反面评分表各保存一次', async () => {
  const options = batch();
  const gates = options.pages.map(() => createDeferred());
  const sent = [];
  const saved = [];
  const run = runDailyGrade({
    ...options,
    concurrency: 2,
    async requestGrade({ image, rulesText }) {
      sent.push(image);
      assert.equal(rulesText, options.rulesBySide[options.pages[image].side]);
      await gates[image].promise;
      return result(image);
    },
    repository: {
      async saveRecord(key, [blank]) {
        const page = options.pages[blank.score];
        assert.deepEqual(
          key,
          buildPageKey('scan', page, options.rulesBySide[page.side]),
        );
        saved.push(blank.score);
      },
    },
  });
  await nextTurn();
  assert.deepEqual(sent, [0, 1]);
  for (const i of [1, 2]) {
    gates[i].resolve();
    await nextTurn();
    assert.equal(sent.at(-1), i + 1);
    assert.equal(options.records.get(i + '.jpg')[0].score, i);
    assert.equal(options.records.has('0.jpg'), false);
  }
  gates[3].resolve();
  await nextTurn();
  gates[0].resolve();
  const { usage } = await run;
  assert.deepEqual(sent, [0, 1, 2, 3]);
  assert.deepEqual(saved, [1, 2, 3, 0]);
  assert.equal(usage.pages, 4);
  assert.equal(usage.detailCalls, 4);
  assert.equal(options.records.get('0.jpg')[0].score, 0);
});

for (const regrade of [false, true]) {
  test((regrade ? '已确认重评' : '单页初评') + '期间另一窗口改零，事务内拦截过期结果并刷新本页', async () => {
    const options = batch(1);
    const indexedDB = makeFakeIndexedDB(new Map());
    const repository = createDailyRepository({ indexedDB });
    const teacher = createDailyRepository({ indexedDB });
    const key = buildPageKey('scan', options.pages[0], options.rulesBySide.front);
    if (regrade) {
      await repository.saveRecord(key, result(3).blanks);
      options.records.set('0.jpg', await repository.loadRecord(key));
    }
    const manual = [{ id: '1', max: 10, score: 0, scoreEdited: true }];
    let confirmations = 0;
    await assert.rejects(runDailyGrade({
      ...options,
      batch: false,
      repository,
      confirm() { confirmations++; return true; },
      async requestGrade() {
        await teacher.saveRecord(key, manual);
        return result(8);
      },
    }), { code: 'DAILY_RECORD_CHANGED' });
    assert.equal(confirmations, regrade ? 1 : 0);
    assert.deepEqual(options.records.get('0.jpg'), manual);
    assert.deepEqual(await teacher.loadRecord(key), manual);
  });
}

for (const stage of ['HTTP 429', 'IndexedDB 写入失败']) {
  test(stage + '，停止派发且等待在途页保存并保留原始错误', async () => {
    const options = batch();
    const response = createDeferred();
    const commit = createDeferred();
    const failure = new Error(stage);
    if (stage === 'HTTP 429') failure.status = 429;
    const started = [];
    const sent = [];
    const errors = [];
    let settled = false;
    const run = runDailyGrade({
      ...options,
      concurrency: 2,
      onPageStart: (page) => started.push(page.name),
      onFailure: (error, page) => errors.push([error, page.name]),
      async requestGrade({ image }) {
        sent.push(image);
        if (image === 0) await response.promise;
        if (image === 1 && failure.status === 429) throw failure;
        return result(image);
      },
      repository: {
        async saveRecord([, name]) {
          if (name === '1.jpg') {
            assert.notEqual(failure.status, 429);
            throw failure;
          }
          await commit.promise;
        },
      },
    });
    const failed = assert
      .rejects(run, (err) => err === failure)
      .then(() => {
        settled = true;
      });
    await nextTurn();
    assert.deepEqual(errors, [[failure, '1.jpg']]);
    assert.equal(settled, false);
    response.resolve();
    await nextTurn();
    assert.equal(settled, false);
    assert.equal(options.records.size, 0);
    commit.resolve();
    await failed;
    assert.deepEqual(started, ['0.jpg', '1.jpg']);
    assert.deepEqual(sent, [0, 1]);
    assert.deepEqual([...options.records.keys()], ['0.jpg']);
  });
}

test('读图中暂停只保存已发送页，续批跳过人工零分和已完成页', async () => {
  const options = batch();
  const manual = [{ id: '1', max: 10, score: 0, scoreEdited: true }];
  options.records.set('0.jpg', manual);
  const reading = createDeferred();
  const loaded = [];
  const sent = [];
  let paused = false;
  const requestGrade = async ({ image }) => {
    sent.push(image);
    await reading.promise;
    return result(image);
  };
  const run = runDailyGrade({
    ...options,
    concurrency: 2,
    async loadImage(page) {
      loaded.push(page.name);
      if (page.name === '2.jpg') await reading.promise;
      return options.loadImage(page);
    },
    requestGrade,
    isStopRequested: () => paused,
  });
  await nextTurn();
  assert.deepEqual(loaded, ['1.jpg', '2.jpg']);
  paused = true;
  reading.resolve();
  assert.equal((await run).status, 'paused');
  assert.deepEqual(sent, [1]);
  assert.equal(options.records.get('1.jpg')[0].score, 1);
  const resumed = await runDailyGrade({ ...options, requestGrade });
  assert.equal(resumed.gradedCount, 2);
  assert.deepEqual(sent, [1, 2, 3]);
  assert.equal(options.records.get('0.jpg'), manual);
  assert.equal(options.records.get('0.jpg')[0].score, 0);
});
