import test from 'node:test';
import assert from 'node:assert/strict';
import { checkSavesBeforeAction, runAfterSaveCheck } from '../public/grading/save-check.js';
import { createDeferred, createFakeClock, flushMicrotasks } from './helpers/deferred.mjs';
import { createRecordWriter } from '../public/grading/record-writer.js';

function makeContextState() {
  return { folderKey: 'A', queueSig: '卷1.jpg:100|卷2.jpg:200', activeFileKey: 'folder:卷1.jpg', view: 'grade', stageMode: 'graded' };
}

test('A02 flush returns false: summary/download/auto-next actions are never executed', async () => {
  for (const label of ['summary', 'download', 'autoNext']) {
    let flushCalls = 0;
    let actionCalls = 0;
    const writer = {
      version: () => 1,
      hasPending: () => true,
      flush: async () => {
        flushCalls += 1;
        return false;
      },
    };
    let cur = makeContextState();
    const out = await runAfterSaveCheck(
      {
        writer,
        getContext: () => cur,
        hasUnfinishedRun: () => false,
      },
      async () => {
        actionCalls += 1;
      },
    );
    assert.equal(out.executed, false, label);
    assert.equal(out.reason, 'save_failed', label);
    assert.equal(actionCalls, 0, label);
    assert.equal(flushCalls, 1, label);
  }
});

test('A02 score override during flush (writer version or hasPending changes) refuses action', async () => {
  let version = 1;
  let pending = true;
  const gate = createDeferred();
  const writer = {
    version: () => version,
    hasPending: () => pending,
    flush: async () => {
      await gate.promise;
      pending = false;
      return true;
    },
  };
  const ctx = makeContextState();
  let ran = false;
  const p = runAfterSaveCheck(
    { writer, getContext: () => ctx, hasUnfinishedRun: () => false },
    async () => {
      ran = true;
    },
  );
  await flushMicrotasks();
  version = 2; // new manual edit enqueued while flush in flight
  gate.resolve();
  const res = await p;
  assert.equal(res.executed, false);
  assert.ok(['version_changed', 'pending_remaining'].includes(res.reason));
  assert.equal(ran, false);

  // Also when hasPending remains true even with matching version
  const writerStillPending = {
    version: () => 2,
    hasPending: () => true,
    flush: async () => true,
  };
  const res2 = await runAfterSaveCheck(
    { writer: writerStillPending, getContext: () => ctx, hasUnfinishedRun: () => false },
    async () => {},
  );
  assert.equal(res2.executed, false);
  assert.equal(res2.reason, 'pending_remaining');
});

test('A02 directory switch during flush causes context_changed and old summary cannot overwrite', async () => {
  let currentFolder = 'A';
  const ctx = { get folderKey() { return currentFolder; }, activeFileKey: 'folder:卷1.jpg' };
  const gate = createDeferred();
  const writer = {
    version: () => 1,
    hasPending: () => false,
    flush: async () => {
      await gate.promise;
      return true;
    },
  };
  const p = runAfterSaveCheck({ writer, getContext: () => ({ ...ctx }) }, async () => 'ok');
  await flushMicrotasks();
  currentFolder = 'B'; // user switches folder while flush in flight
  gate.resolve();
  const res = await p;
  assert.equal(res.executed, false);
  assert.equal(res.reason, 'context_changed');

  // After-action async fetch race: isStillCurrent() turns false once user navigates away
  writer.flush = async () => true;
  const checked = await checkSavesBeforeAction({ writer, getContext: () => ({ ...ctx }) });
  assert.equal(checked.ok, true);
  assert.equal(checked.isStillCurrent(), true);
  currentFolder = 'C';
  assert.equal(checked.isStillCurrent(), false);
});

test('A02 unfinished whole-paper run blocks auto-next and success returns captured context', async () => {
  const writer = {
    version: () => 1,
    hasPending: () => false,
    flush: async () => true,
  };
  let busy = true;
  const res1 = await checkSavesBeforeAction({
    writer,
    getContext: () => ({ folderKey: 'A' }),
    hasUnfinishedRun: () => busy,
  });
  assert.equal(res1.ok, false);
  assert.equal(res1.reason, 'grading_busy');

  busy = false;
  const res2 = await checkSavesBeforeAction({
    writer,
    getContext: () => ({ folderKey: 'A' }),
    hasUnfinishedRun: () => busy,
  });
  assert.equal(res2.ok, true);
  assert.deepEqual(res2.context, { folderKey: 'A' });
  assert.equal(res2.isStillCurrent(), true);
});

test('A02 stale check cannot block a fresh later call (retry after failure works)', async () => {
  let flushOk = false;
  let actionCount = 0;
  const writer = {
    version: () => 1,
    hasPending: () => !flushOk,
    flush: async () => flushOk,
  };
  const opts = { writer, getContext: () => ({ folderKey: 'A' }) };
  await runAfterSaveCheck(opts, () => actionCount++);
  flushOk = true;
  const out = await runAfterSaveCheck(opts, () => actionCount++);
  assert.equal(out.executed, true);
  assert.equal(actionCount, 1);
});

test('A02 manual edit 0 within 250ms debounce downloads immediately via real writer flush', async () => {
  const clock = createFakeClock();
  const posts = [];
  const writer = createRecordWriter({
    clock,
    post: async (url, body) => {
      posts.push(body);
      return { ok: true, record: body.record };
    },
  });
  writer.enqueue('A', { fileName: '卷1.jpg', questions: [{ id: 'q1', score: 3, manualScore: 0 }] });
  assert.equal(clock.now(), 0); // well inside 250ms window

  let downloaded = 0;
  const out = await runAfterSaveCheck(
    { writer, getContext: () => ({ folderKey: 'A' }) },
    async () => {
      downloaded += 1;
    },
  );
  assert.equal(out.executed, true);
  assert.equal(downloaded, 1);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].record.questions[0].manualScore, 0);
  assert.equal(clock.pendingCount(), 0); // debounce timer cancelled, no stray timer
});

test('A02 real writer retry failure blocks export and keeps score 0 pending for later retry', async () => {
  const clock = createFakeClock();
  let fail = true;
  const posts = [];
  const writer = createRecordWriter({
    clock,
    post: async (url, body) => {
      posts.push(body);
      if (fail) throw new Error('EBUSY');
      return { ok: true, record: body.record };
    },
  });
  writer.enqueue('A', { fileName: '卷1.jpg', questions: [{ id: 'q1', score: 3, manualScore: 0 }] });
  let downloaded = 0;
  const opts = { writer, getContext: () => ({ folderKey: 'A' }) };
  const p1 = runAfterSaveCheck(opts, () => {
    downloaded += 1;
  });
  for (let i = 0; i < 50; i += 1) {
    await clock.advance(400);
    await flushMicrotasks(6);
  }
  const r1 = await p1;
  assert.equal(r1.executed, false);
  assert.equal(r1.reason, 'save_failed');
  assert.equal(downloaded, 0);
  assert.equal(writer.hasPending(), true);

  fail = false;
  const r2 = await runAfterSaveCheck(opts, () => {
    downloaded += 1;
  });
  assert.equal(r2.executed, true);
  assert.equal(downloaded, 1);
  assert.equal(posts[posts.length - 1].record.questions[0].manualScore, 0);
});

test('A02 flush throwing is treated as save failure and blocks action', async () => {
  const writer = {
    version: () => 1,
    hasPending: () => true,
    flush: async () => {
      throw new Error('network down');
    },
  };
  let ran = 0;
  const out = await runAfterSaveCheck({ writer, getContext: () => ({ folderKey: 'A' }) }, () => ran++);
  assert.equal(out.executed, false);
  assert.equal(out.reason, 'save_failed');
  assert.ok(out.message.includes('成绩尚未保存'));
  assert.equal(ran, 0);
});

test('A02 failure makes summary, CSV, XLSX and auto-next all issue 0 requests; recovery issues exactly 1 each', async () => {
  let fail = true;
  const reqCounts = { summary: 0, csv: 0, xlsx: 0, autoNext: 0 };
  const writer = {
    version: () => 1,
    hasPending: () => fail,
    flush: async () => !fail,
  };
  const fakeFetch = async (url) => {
    if (url.startsWith('/api/export/summary')) reqCounts.summary += 1;
    else if (url.includes('format=csv')) reqCounts.csv += 1;
    else if (url.includes('format=xlsx')) reqCounts.xlsx += 1;
    return { ok: true, json: async () => ({ report: {} }), blob: async () => ({}) };
  };
  const opts = { writer, getContext: () => ({ folderKey: 'A' }), hasUnfinishedRun: () => false };

  // Simulate failure round
  const s1 = await runAfterSaveCheck(opts, async (check) => {
    await fakeFetch('/api/export/summary?folderKey=A');
    return check.isStillCurrent();
  });
  assert.equal(s1.executed, false);
  await runAfterSaveCheck(opts, async () => {
    await fakeFetch('/api/export/scores?format=csv&folderKey=A');
  });
  await runAfterSaveCheck(opts, async () => {
    await fakeFetch('/api/export/scores?format=xlsx&folderKey=A');
  });
  await runAfterSaveCheck(opts, () => {
    reqCounts.autoNext += 1;
  });
  assert.deepEqual(reqCounts, { summary: 0, csv: 0, xlsx: 0, autoNext: 0 });

  // Recovery round: each clicked once -> exactly 1 each
  fail = false;
  await runAfterSaveCheck(opts, async () => {
    await fakeFetch('/api/export/summary?folderKey=A');
  });
  await runAfterSaveCheck(opts, async () => {
    await fakeFetch('/api/export/scores?format=csv&folderKey=A');
  });
  await runAfterSaveCheck(opts, async () => {
    await fakeFetch('/api/export/scores?format=xlsx&folderKey=A');
  });
  await runAfterSaveCheck(opts, () => {
    reqCounts.autoNext += 1;
  });
  assert.deepEqual(reqCounts, { summary: 1, csv: 1, xlsx: 1, autoNext: 1 });
});
