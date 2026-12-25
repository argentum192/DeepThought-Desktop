import test from 'node:test';
import assert from 'node:assert/strict';
import { readGradeStream } from '../public/grading/grade-stream.js';
import { createDeferred, flushMicrotasks } from './helpers/deferred.mjs';

function makeStreamResponse(chunks, { status = 200, onCancel, onRelease } = {}) {
  let idx = 0;
  const reader = {
    cancelled: false,
    released: false,
    async read() {
      if (idx < chunks.length) {
        const v = chunks[idx++];
        if (v instanceof Error) throw v;
        return { done: false, value: v };
      }
      return { done: true, value: undefined };
    },
    async cancel() {
      this.cancelled = true;
      onCancel?.();
    },
    releaseLock() {
      this.released = true;
      onRelease?.();
    },
  };
  return {
    ok: status >= 200 && status < 300,
    status,
    body: { getReader: () => reader },
    json: async () => ({ error: '模拟 HTTP 错误详情' }),
    reader,
  };
}

function encodeLines(events, { crlf = false, trailingNewline = true } = {}) {
  const nl = crlf ? '\r\n' : '\n';
  const text = events.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join(nl) + (trailingNewline ? nl : '');
  return new TextEncoder().encode(text);
}

const sampleEvents = [
  { type: 'question_start', id: 'q1', question: '1' },
  { type: 'question_start', id: 'q2', question: '2' },
  { type: 'question_stage', id: 'q2', stage: 'review', message: '复核中文公式 αβγ 与化学式 SO₄²⁻' },
  { type: 'question_done', id: 'q2', result: { id: 'q2', score: 2.5, shortReason: '扣半分：单位漏写' } },
  { type: 'question_done', id: 'q1', result: { id: 'q1', score: 3, shortReason: '正确满分' } },
  { type: 'complete', summary: { totalMs: 1234, totalScore: 5.5 }, persisted: true, results: [{ id: 'q1', score: 3 }, { id: 'q2', score: 2.5 }] },
];

test('A05 same Chinese event stream yields identical result across whole, byte-by-byte, fixed-random, CRLF and no trailing newline', async () => {
  const variants = [
    encodeLines(sampleEvents),
    encodeLines(sampleEvents, { crlf: true }),
    encodeLines(sampleEvents, { trailingNewline: false }),
    encodeLines(sampleEvents, { crlf: true, trailingNewline: false }),
  ];
  const full = variants[0];

  // whole chunk, CRLF variants, no trailing newline
  for (const bytes of variants) {
    const res = makeStreamResponse([bytes]);
    const seen = [];
    const out = await readGradeStream(res, { onEvent: (ev) => seen.push(ev) });
    assert.equal(out.ok, true);
    assert.equal(out.completeEvent.type, 'complete');
    assert.equal(out.completeEvent.summary.totalScore, 5.5);
    assert.deepEqual(seen, sampleEvents.slice(0, 5)); // complete delivered once via result, not mixed early
  }

  // byte-by-byte (multi-byte UTF-8 splits across chunks)
  {
    const res = makeStreamResponse([...full].map((b) => Uint8Array.of(b)));
    const seen = [];
    const out = await readGradeStream(res, { onEvent: (ev) => seen.push(ev) });
    assert.equal(out.ok, true);
    assert.deepEqual(seen, sampleEvents.slice(0, 5));
  }

  // deterministic pseudo-random chunk sizes
  {
    let seed = 42;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const chunks = [];
    let pos = 0;
    while (pos < full.length) {
      const len = Math.max(1, Math.floor(rand() * 17));
      chunks.push(full.slice(pos, pos + len));
      pos += len;
    }
    const res = makeStreamResponse(chunks);
    const seen = [];
    const out = await readGradeStream(res, { onEvent: (ev) => seen.push(ev) });
    assert.equal(out.ok, true);
    assert.deepEqual(seen, sampleEvents.slice(0, 5));
  }
});

test('A05 non-2xx never parses stream events, never locks reader and returns http_error', async () => {
  const res = makeStreamResponse([encodeLines(sampleEvents)], { status: 500 });
  let readerAcquired = false;
  res.body.getReader = () => {
    readerAcquired = true;
    return res.reader;
  };
  const seen = [];
  const out = await readGradeStream(res, { onEvent: (ev) => seen.push(ev) });
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'http_error');
  assert.equal(out.status, 500);
  assert.equal(out.errorMessage, '模拟 HTTP 错误详情');
  assert.equal(out.completeEvent, null);
  assert.equal(seen.length, 0);
  assert.equal(readerAcquired, false);
});

test('A05 abort mid-stream stops reading immediately and cleans up reader without emitting complete', async () => {
  const ac = new AbortController();
  let cancelCalled = false;
  let reads = 0;
  const c1 = JSON.stringify(sampleEvents[0]) + '\n';
  const enc1 = new TextEncoder().encode(c1);
  const res = {
    ok: true,
    status: 200,
    body: {
      getReader() {
        return {
          async read() {
            reads += 1;
            if (reads === 1) {
              // abort right after first event arrives
              ac.abort();
              return { done: false, value: enc1 };
            }
            return new Promise(() => {}); // would hang forever if parser kept reading
          },
          async cancel() {
            cancelCalled = true;
          },
          releaseLock() {},
        };
      },
    },
  };
  const seen = [];
  const out = await readGradeStream(res, { signal: ac.signal, onEvent: (ev) => seen.push(ev) });
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'aborted');
  assert.equal(out.completeEvent, null);
  assert.equal(cancelCalled, true);
  assert.ok(reads <= 1, 'must not continue reading after signal aborted');
  assert.ok(seen.length <= 1, 'aborted chunk may be dropped or emitted, but never more');
  assert.ok(seen.every((e) => e.type !== 'complete'));
});

test('A05 complete followed by error or duplicate complete or extra event never triggers success/complete', async () => {
  const complete = sampleEvents[5];
  const cases = [
    { name: 'complete then error', lines: [complete, { type: 'error', error: 'upstream crashed after complete' }] },
    { name: 'complete then duplicate complete', lines: [complete, { ...complete, summary: { totalMs: 999 } }] },
    { name: 'complete then question_done', lines: [complete, sampleEvents[3]] },
  ];
  for (const tc of cases) {
    const res = makeStreamResponse([encodeLines(tc.lines)]);
    const completeSeen = [];
    const out = await readGradeStream(res, {
      onEvent: (ev) => {
        if (ev.type === 'complete') completeSeen.push(ev);
      },
    });
    assert.equal(out.ok, false, tc.name);
    assert.equal(out.completeEvent, null, tc.name);
    assert.equal(completeSeen.length, 0, tc.name);
    assert.equal(res.reader.released, true);
  }
});

test('A05 missing complete, error last line, bad JSON, truncated tail and mid-stream throw never produce complete', async () => {
  const complete = sampleEvents[5];
  const enc = (s) => new TextEncoder().encode(s);

  const cases = [
    {
      name: 'missing complete (only question_done)',
      res: () => makeStreamResponse([encodeLines(sampleEvents.slice(0, 5))]),
      expectReason: 'missing_complete',
    },
    {
      name: 'error last line instead of complete',
      res: () => makeStreamResponse([encodeLines([...sampleEvents.slice(0, 5), { type: 'error', error: '模型超时' }])]),
      expectReason: 'error_event',
    },
    {
      name: 'bad JSON middle line',
      res: () => makeStreamResponse([encodeLines([sampleEvents[0], '{bad json', complete])]),
      expectReason: 'bad_json',
    },
    {
      name: 'truncated JSON tail without newline (early EOF)',
      res: () => makeStreamResponse([enc(JSON.stringify(sampleEvents[0]) + '\n{"type":"complete","summ')]),
      expectReason: 'bad_json',
    },
    {
      name: 'reader throws mid-stream',
      res: () => makeStreamResponse([encodeLines(sampleEvents.slice(0, 2)), new TypeError('network disconnected')]),
      expectReason: 'read_error',
    },
  ];

  for (const tc of cases) {
    const res = tc.res();
    let completeFired = 0;
    const out = await readGradeStream(res, {
      onEvent: (ev) => {
        if (ev.type === 'complete') completeFired += 1;
      },
    });
    assert.equal(out.ok, false, tc.name);
    assert.equal(out.completeEvent, null, tc.name);
    assert.equal(completeFired, 0, tc.name);
    assert.equal(out.reason, tc.expectReason, tc.name);
    assert.equal(res.reader.released, true, tc.name);
  }
});

test('A05 valid tail without trailing newline is parsed after decoder flush', async () => {
  const events = [sampleEvents[0], sampleEvents[5]];
  const res = makeStreamResponse([encodeLines(events, { trailingNewline: false })]);
  const seen = [];
  const out = await readGradeStream(res, { onEvent: (ev) => seen.push(ev) });
  assert.equal(out.ok, true);
  assert.deepEqual(seen, [sampleEvents[0]]);
  assert.deepEqual(out.completeEvent, sampleEvents[5]);
});

test('A05 early failure cancels reader promptly (does not wait for unconsumed body)', async () => {
  let cancelled = false;
  const enc = new TextEncoder().encode('{bad json line}\n');
  const res = {
    ok: true,
    status: 200,
    body: {
      getReader() {
        let i = 0;
        return {
          async read() {
            if (i++ === 0) return { done: false, value: enc };
            return new Promise(() => {});
          },
          cancel() {
            cancelled = true;
          },
          releaseLock() {},
        };
      },
    },
  };
  const out = await readGradeStream(res, { onEvent: () => {} });
  assert.equal(out.ok, false);
  assert.equal(cancelled, true);
});
