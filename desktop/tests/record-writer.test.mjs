import test from 'node:test';
import assert from 'node:assert/strict';
import { createRecordWriter } from '../public/grading/record-writer.js';
import { createDeferred, createFakeClock, flushMicrotasks } from './helpers/deferred.mjs';

function makeRec(fileName, manualScore, score = 2) {
  return { fileName, mtimeMs: 100, questions: [{ id: 'q1', maxScore: 3, score, manualScore }] };
}

async function flushNow(writer, clock) {
  let done = false;
  const promise = writer.flush().finally(() => {
    done = true;
  });
  for (let i = 0; !done && i < 200; i += 1) {
    await clock.runAll();
    await flushMicrotasks(10);
  }
  return promise;
}

function makeOkResponder() {
  const calls = [];
  const post = async (url, body) => {
    assert.equal(url, '/api/folder/records');
    calls.push(structuredClone(body));
    if (body.records) return { ok: true, count: body.records.length, records: body.records };
    return { ok: true, record: body.record };
  };
  return { post, calls };
}

test('A01 group failure keeps failed group, still saves B and C, next flush only sends A', async () => {
  const clock = createFakeClock();
  const calls = [];
  let failA = true;
  const errors = [];
  const post = async (url, body) => {
    calls.push(structuredClone(body));
    if (body.folderKey === 'A' && failA) throw new Error('disk full A');
    return body.records
      ? { ok: true, count: body.records.length }
      : { ok: true, record: body.record };
  };
  const writer = createRecordWriter({ post, clock, onError: (...a) => errors.push(a) });
  writer.enqueue('A', makeRec('卷1.jpg', 1));
  writer.enqueue('B', makeRec('卷1.jpg', 2));
  writer.enqueue('C', makeRec('卷1.jpg', 3));

  const result = await flushNow(writer, clock);
  assert.equal(result, false);
  assert.deepEqual(
    calls.map((c) => c.folderKey),
    ['A', 'A', 'B', 'C'],
  );
  assert.equal(writer.hasPending(), true);
  const groups = writer.pendingGroups();
  assert.deepEqual(groups, [{ folderKey: 'A', records: [makeRec('卷1.jpg', 1)] }]);
  assert.equal(errors.length, 1);

  // Next flush must only send A; failed flush must not leave a retry timer loop.
  assert.equal(clock.pendingCount(), 0);
  failA = false;
  calls.length = 0;
  assert.equal(await flushNow(writer, clock), true);
  assert.deepEqual(calls, [{ folderKey: 'A', record: makeRec('卷1.jpg', 1) }]);
  assert.equal(writer.hasPending(), false);
  assert.equal(clock.pendingCount(), 0);
});

test('A01 manual 3 -> 2 -> 0 with 250ms debounce writes final 0 in a single request', async () => {
  const clock = createFakeClock();
  const { post, calls } = makeOkResponder();
  const writer = createRecordWriter({ post, clock });

  writer.enqueue('A', makeRec('卷1.jpg', 3));
  await clock.advance(100);
  writer.enqueue('A', makeRec('卷1.jpg', 2));
  await clock.advance(100);
  writer.enqueue('A', makeRec('卷1.jpg', 0));
  assert.equal(calls.length, 0);
  await clock.advance(250);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].record.questions[0].manualScore, 0);
  assert.equal(writer.hasPending(), false);
});

test('A01 stale response (success or failure) cannot delete or overwrite newer 0 written in flight', async () => {
  for (const oldSucceeds of [true, false]) {
    const clock = createFakeClock();
    const first = createDeferred();
    const calls = [];
    const post = async (url, body) => {
      calls.push(structuredClone(body));
      if (calls.length === 1) {
        return first.promise.then(() => {
          if (!oldSucceeds) throw new Error('stale network error');
          return { ok: true, record: body.record };
        });
      }
      return { ok: true, record: body.record };
    };
    const writer = createRecordWriter({ post, clock, onError: () => {} });
    writer.enqueue('A', makeRec('卷1.jpg', 3));
    const f1 = writer.flush();
    await flushMicrotasks();
    assert.equal(calls.length, 1);

    // Teacher changes score to 0 while first request is in flight
    writer.enqueue('A', makeRec('卷1.jpg', 0));
    first.resolve();
    await clock.advance(400);
    const r1 = await f1;

    // A later flush must still deliver 0 if not already sent; final pending value is 0.
    await flushNow(writer, clock);
    const lastRecord = calls[calls.length - 1].record || calls[calls.length - 1].records?.[0];
    assert.equal(lastRecord.questions[0].manualScore, 0);
    assert.equal(writer.hasPending(), false);
    if (oldSucceeds) assert.equal(r1, true);
  }
});

test('A01 concurrent flush calls share one in-flight request without duplicate sends', async () => {
  const clock = createFakeClock();
  const gate = createDeferred();
  const calls = [];
  const post = async (url, body) => {
    calls.push(structuredClone(body));
    if (calls.length === 1) await gate.promise;
    return body.records
      ? { ok: true, count: body.records.length }
      : { ok: true, record: body.record };
  };
  const writer = createRecordWriter({ post, clock });
  writer.enqueue('A', makeRec('卷1.jpg', 1));
  writer.enqueue('A', makeRec('卷2.jpg', 2)); // same folder -> batch of 2

  const f1 = writer.flush();
  const f2 = writer.flush();
  await flushMicrotasks();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].records.length, 2);
  gate.resolve();
  assert.deepEqual(await Promise.all([f1, f2]), [true, true]);
  assert.equal(calls.length, 1);

  // Empty queue returns true and makes no requests
  assert.equal(await flushNow(writer, clock), true);
  assert.equal(calls.length, 1);
});

test('A01 enqueue freezes record content and validates server ok, fileName and count', async () => {
  const input = makeRec('卷1.jpg', 0);
  let notOkCalls = 0;
  const clock = createFakeClock();
  const writerNotOk = createRecordWriter({
    clock,
    post: async (url, body) => {
      notOkCalls += 1;
      return { ok: false, record: body.record };
    },
  });
  writerNotOk.enqueue('A', input);
  input.questions[0].manualScore = 3; // mutate caller object after enqueue
  const frozen = writerNotOk.pendingGroups()[0].records[0];
  assert.equal(Object.isFrozen(frozen), true);
  assert.equal(Object.isFrozen(frozen.questions[0]), true);
  assert.equal(frozen.questions[0].manualScore, 0);
  assert.equal(await flushNow(writerNotOk, clock), false);
  assert.equal(notOkCalls, 2); // initial + one retry

  let wrongNameCalls = 0;
  const clockWN = createFakeClock();
  const writerWrongName = createRecordWriter({
    clock: clockWN,
    post: async () => {
      wrongNameCalls += 1;
      return { ok: true, record: { fileName: 'wrong.jpg' } };
    },
  });
  writerWrongName.enqueue('A', makeRec('卷1.jpg', 0));
  assert.equal(await flushNow(writerWrongName, clockWN), false);
  assert.equal(wrongNameCalls, 2);
  assert.equal(writerWrongName.hasPending(), true);

  // Batch count mismatch
  let batchCalls = 0;
  const clock2 = createFakeClock();
  const writer2 = createRecordWriter({
    clock: clock2,
    post: async () => {
      batchCalls += 1;
      return { ok: true, count: 1 };
    },
  });
  writer2.enqueue('B', makeRec('a.jpg', 1));
  writer2.enqueue('B', makeRec('b.jpg', 2));
  assert.equal(await flushNow(writer2, clock2), false);
  assert.equal(batchCalls, 2); // initial + one retry
  assert.equal(writer2.hasPending(), true);
});

test('A01 retry after 350ms succeeds within same flush without failing group', async () => {
  const clock = createFakeClock();
  let calls = 0;
  const writer = createRecordWriter({
    clock,
    post: async (url, body) => {
      calls += 1;
      if (calls === 1) throw new Error('transient');
      return { ok: true, record: body.record };
    },
  });
  writer.enqueue('A', makeRec('卷1.jpg', 0));
  const p = writer.flush();
  await flushMicrotasks();
  assert.equal(calls, 1);
  await clock.advance(349);
  assert.equal(calls, 1);
  await clock.advance(1);
  assert.equal(await p, true);
  assert.equal(calls, 2);
  assert.equal(writer.hasPending(), false);
});
