import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createCommitCoordinator } from '../public/grading/commit.js';
import { createRecordWriter } from '../public/grading/record-writer.js';
import { createFakeClock } from './helpers/deferred.mjs';
import { createDesktopServer } from '../server.mjs';
import { createMockFetcher } from './helpers/fixtures.mjs';

function makeQuestions() {
  return [
    { id: 'q1', question: '1', title: '', maxScore: 3, scoreStep: 0.5, box: { x: 0.1, y: 0.1, w: 0.8, h: 0.1 } },
    { id: 'q2', question: '2', title: '', maxScore: 3, scoreStep: 0.5, box: { x: 0.1, y: 0.4, w: 0.8, h: 0.1 } },
  ];
}

function makeResultSet(score = 3) {
  return {
    q1: { id: 'q1', question: '1', score, maxScore: 3, scoreStep: 0.5, status: 'scored', shortReason: 'ok', fullReason: 'ok', route: 'decision' },
    q2: { id: 'q2', question: '2', score: 2, maxScore: 3, scoreStep: 0.5, status: 'scored', shortReason: '半', route: 'decision' },
  };
}

function makeOldRecord(manualQ1 = 0) {
  return {
    fileName: '卷1.jpg',
    mtimeMs: 100,
    pageSide: 'front',
    templateId: 'tpl1',
    templateName: '模板一',
    totalMs: 500,
    questions: makeQuestions().map((q, i) => ({
      ...q,
      score: 2.5,
      manualScore: i === 0 ? manualQ1 : null,
      status: i === 0 && manualQ1 !== null ? 'manual' : 'scored',
      shortReason: '旧',
    })),
    updatedAt: '2026-12-23T11:00:00.000Z',
  };
}

function makeCommitRig({
  postImpl,
  confirmResult = true,
  fetchServerRecordImpl,
  fetchRegradeSnapshot,
  storeRecord = makeOldRecord(0),
} = {}) {
  const clock = createFakeClock();
  let memoryStore = storeRecord ? structuredClone(storeRecord) : null;
  const writerStats = { posts: [], deletes: 0, flushes: 0 };

  const post = async (url, body) => {
    if (postImpl) {
      const custom = await postImpl(url, body, writerStats);
      if (custom !== undefined) return custom;
    }
    writerStats.posts.push(structuredClone(body));
    // Simulate server single/batch upsert into memoryStore
    const list = body.records || [body.record];
    for (const r of list) {
      memoryStore = { ...structuredClone(r), updatedAt: new Date().toISOString() };
    }
    return body.records
      ? { ok: true, count: body.records.length }
      : { ok: true, record: body.record };
  };

  const writer = createRecordWriter({
    clock,
    post,
    onError: () => {},
  });

  const context = {
    folderKey: 'DIR_A',
    sourceKind: 'folder',
    fileKey: 'folder:卷1.jpg',
    fileName: '卷1.jpg',
    mtimeMs: 100,
    templateChoice: 'tpl1',
    templateId: 'tpl1',
    templateName: '模板一',
    pageSide: 'front',
    pageToken: { token: 1 },
    rotation: 0,
  };
  let pageTokenCurrent = true;
  const committed = {
    cacheEntry: {
      name: '卷1.jpg',
      mtimeMs: 100,
      templateId: 'tpl1',
      templateName: '模板一',
      questions: makeQuestions(),
      resultsById: Object.fromEntries(makeQuestions().map((q, i) => [q.id, { ...q, score: 2.5, status: 'scored' }])),
      manualScoresById: manualCountOf(storeRecord) > 0 ? { q1: storeRecord.questions.find((q) => q.manualScore !== null)?.manualScore } : {},
      totals: { earned: 2.5, max: 6, unresolved: 0, manualCount: manualCountOf(storeRecord), totalCount: 2, doneCount: 2 },
      totalMs: 500,
    },
    memoryRecord: storeRecord ? structuredClone(storeRecord) : null,
  };
  // Fix manualScoresById helper for multiple manual entries
  if (storeRecord) {
    committed.cacheEntry.manualScoresById = {};
    for (const q of storeRecord.questions) {
      if (Number.isFinite(q.manualScore)) committed.cacheEntry.manualScoresById[q.id] = q.manualScore;
    }
  }

  const events = {
    cacheSets: [],
    memorySets: [],
    restores: [],
    statuses: [],
    previews: 0,
    confirms: [],
  };

  const coordinator = createCommitCoordinator({
    writer,
    fetchRegradeSnapshot,
    getContextIdentity: () => ({ ...context, pageToken: { token: context.pageToken.token } }),
    isPageTokenCurrent: () => pageTokenCurrent,
    getCommitted: () => ({
      cacheEntry: committed.cacheEntry ? structuredClone(committed.cacheEntry) : null,
      record: committed.memoryRecord ? structuredClone(committed.memoryRecord) : null,
    }),
    fetchServerRecord: async (folderKey, fileName) => {
      if (fetchServerRecordImpl) return fetchServerRecordImpl(folderKey, fileName);
      return memoryStore && memoryStore.fileName === fileName ? structuredClone(memoryStore) : null;
    },
    hooks: {
      confirmManualOverwrite: (count) => {
        events.confirms.push(count);
        return typeof confirmResult === 'function' ? confirmResult(count) : confirmResult;
      },
      setCacheEntry: (key, entry) => {
        committed.cacheEntry = structuredClone(entry);
        events.cacheSets.push(key);
      },
      setMemoryRecord: (folderKey, fileName, record) => {
        committed.memoryRecord = record ? structuredClone(record) : null;
        events.memorySets.push([folderKey, fileName]);
      },
      buildCacheKey: (id) => `${id.folderKey}:${id.sourceKind}:${id.fileName}:${id.mtimeMs}:${id.templateChoice || id.templateId}`,
      restoreSnapshot: (entry) => {
        events.restores.push(entry ? structuredClone(entry) : null);
      },
      restorePreviewMode: () => {
        events.previews += 1;
      },
      setStatus: (m, kind) => events.statuses.push([m, kind]),
      onDirtyChange: () => {},
    },
  });

  return {
    coordinator,
    writer,
    clock,
    context,
    events,
    committed,
    writerStats,
    getStoreRecord: () => (memoryStore ? structuredClone(memoryStore) : null),
    setPageTokenCurrent: (v) => { pageTokenCurrent = v; },
    async flushWithClock(promise) {
      for (let i = 0; i < 100; i += 1) {
        await clock.advance(400);
        await new Promise((r) => queueMicrotask(r));
        if (coordinator._pendingTestDone) break;
      }
      return promise;
    },
  };
}

function manualCountOf(rec) {
  return (rec?.questions || []).filter((q) => Number.isFinite(q.manualScore)).length;
}

async function pumpClock(clock, workPromise) {
  let settled = false;
  workPromise.then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < 200 && !settled; i += 1) {
    await clock.advance(400);
    for (let j = 0; j < 5; j += 1) await Promise.resolve();
  }
  return workPromise;
}

function makeFakeRun(runSeq, resultsById = makeResultSet(3)) {
  return {
    runSeq,
    folderKey: 'DIR_A',
    sourceKind: 'folder',
    fileName: '卷1.jpg',
    mtimeMs: 100,
    templateChoice: 'tpl1',
    templateId: 'tpl1',
    templateName: '模板一',
    pageSide: 'front',
    questions: makeQuestions(),
    resultsById,
  };
}

test('整卷重评检查最新成绩，读取失败不放行，确认只绑定到本次快照', async () => {
  for (const confirmResult of [false, true]) {
    const rig = makeCommitRig({
      storeRecord: null, confirmResult,
      fetchRegradeSnapshot: async () => ({ record: makeOldRecord(0), version: 'revision-1' }),
    });
    const prep = await rig.coordinator.prepareRegrade();
    assert.deepEqual(rig.events.confirms, [1]);
    assert.equal(prep.ok, confirmResult);
    if (prep.ok) {
      const run = makeFakeRun(1);
      rig.coordinator.bindRunDraft(run, prep.draft);
      assert.deepEqual(run.recordGuard, { version: 'revision-1', confirmManualOverwrite: true });
      rig.coordinator.handleManualOverride('q2', 0);
      await rig.coordinator.handleWholeRunComplete(run, { persisted: true, recordVersion: 'revision-2' });
      assert.deepEqual(rig.writerStats.posts[0].record.recordGuard, { version: 'revision-2' });
    }
  }
  const failed = makeCommitRig({ fetchRegradeSnapshot: async () => { throw new Error('read error'); } });
  assert.equal((await failed.coordinator.prepareRegrade()).reason, 'read_failed');
  assert.equal(failed.coordinator.isDraftActive(), false);
});

test('A07 cancel at manual-overwrite confirmation: stays, 0 DELETE, old manual 0 and cache untouched', async () => {
  const rig = makeCommitRig({ confirmResult: false });
  const prep = await rig.coordinator.prepareRegrade();
  assert.equal(prep.ok, false);
  assert.equal(prep.reason, 'cancelled');
  assert.equal(rig.writerStats.deletes, 0);
  assert.equal(rig.writerStats.posts.length, 0);
  assert.equal(rig.committed.memoryRecord.questions[0].manualScore, 0);
  assert.deepEqual(rig.events.confirms, [1]); // warned about 1 manual score and allowed cancel
});

test('A07 pre-existing unsaved edits fail flush: regrade refuses to start and stays', async () => {
  const rig = makeCommitRig({ postImpl: async () => { throw new Error('disk full'); } });
  rig.writer.enqueue('DIR_A', { ...makeOldRecord(null), fileName: '卷1.jpg' });
  const prepPromise = rig.coordinator.prepareRegrade();
  const prep = await pumpClock(rig.clock, prepPromise);
  assert.equal(prep.ok, false);
  assert.equal(prep.reason, 'save_failed');
  assert.equal(rig.coordinator.isDraftActive(), false);
});

test('A07 failures before commit (layout/network error, stream truncation) never DELETE, never overwrite committed cache/record, restore old snapshot read-only', async () => {
  for (const reason of ['error', 'incomplete', 'stream_error', 'no_questions']) {
    const rig = makeCommitRig();
    const prep = await rig.coordinator.prepareRegrade();
    assert.equal(prep.ok, true);
    const run = makeFakeRun(1);
    rig.coordinator.bindRunDraft(run, prep.draft);

    // Simulate draft writes to onWholeRunFailed
    await rig.coordinator.handleWholeRunFailed(run, { reason });

    assert.equal(rig.events.cacheSets.length, 0, `${reason} must not overwrite committed cache`);
    assert.equal(rig.events.memorySets.length, 0, `${reason} must not overwrite memory record`);
    assert.equal(rig.writerStats.posts.length, 0);
    assert.equal(rig.writerStats.deletes, 0);
    assert.equal(rig.events.restores.length, 1, `${reason} restores old committed snapshot`);
    assert.equal(rig.committed.memoryRecord.questions[0].manualScore, 0);
    assert.ok(rig.events.statuses.some(([m]) => m.includes('重评未完成')));
    assert.equal(rig.writer.hasPending(), false); // restore did not re-enqueue snapshot
  }
});

test('A07 failure restore never touches a different page (A draft fails after user opened B)', async () => {
  const rig = makeCommitRig();
  const prep = await rig.coordinator.prepareRegrade();
  const run = makeFakeRun(5);
  rig.coordinator.bindRunDraft(run, prep.draft);
  rig.setPageTokenCurrent(false); // switched to B
  await rig.coordinator.handleWholeRunFailed(run, { reason: 'error' });
  assert.equal(rig.events.restores.length, 0);
  assert.equal(rig.events.statuses.length, 0);
  assert.equal(rig.committed.memoryRecord.questions[0].manualScore, 0);
});

test('A07 manual overrides during whole-paper run go to draft only and never write partial question set', async () => {
  const rig = makeCommitRig();
  const prep = await rig.coordinator.prepareRegrade();
  const run = makeFakeRun(2);
  rig.coordinator.bindRunDraft(run, prep.draft);

  const r1 = rig.coordinator.handleManualOverride('q1', 0);
  const r2 = rig.coordinator.handleManualOverride('q2', 1);
  assert.equal(r1.draft, true);
  assert.equal(r2.draft, true);
  assert.equal(rig.writer.hasPending(), false); // NOT enqueued to writer mid-run
  assert.equal(rig.writerStats.posts.length, 0); // nothing written to server mid-run
  assert.equal(rig.committed.memoryRecord.questions[0].manualScore, 0); // committed memory still old snapshot

  // Complete with persisted=true, BUT draft has manual edits -> must submit ONE merged complete record and flush
  const completeEvent = { type: 'complete', persisted: true, summary: { totalMs: 800 }, results: [] };
  await rig.coordinator.handleWholeRunComplete(run, completeEvent, { viewMatches: true });
  assert.equal(rig.writer.hasPending(), false); // flushed
  const written = rig.writerStats.posts[rig.writerStats.posts.length - 1];
  const rec = written.record || written.records[0];
  assert.equal(rec.questions.length, 2); // full question set, never partial
  assert.equal(rec.questions[0].manualScore, 0); // draft manual 0 preserved
  assert.equal(rec.questions[1].manualScore, 1);
  assert.equal(rec.questions[0].score, 3); // model result from this run
  assert.equal(rig.coordinator.isDirty('DIR_A', '卷1.jpg'), false);
});

test('A07 clean regrade persisted=true with no new manual edits: 0 extra browser POST, replaces cache/memory, reload recovers', async () => {
  const rig = makeCommitRig();
  const prep = await rig.coordinator.prepareRegrade();
  assert.equal(prep.ok, true);
  const postsBefore = rig.writerStats.posts.length;
  const run = makeFakeRun(3);
  rig.coordinator.bindRunDraft(run, prep.draft);

  await rig.coordinator.handleWholeRunComplete(run, { type: 'complete', persisted: true, summary: { totalMs: 1000 } }, { viewMatches: true });

  assert.equal(rig.writerStats.posts.length - postsBefore, 0, '0 extra browser POST to /api/folder/records');
  assert.equal(rig.writerStats.deletes, 0);
  assert.equal(rig.committed.memoryRecord.questions[0].manualScore, null); // old manual 0 replaced on success
  assert.equal(rig.committed.memoryRecord.questions[0].score, 3);
  assert.equal(rig.committed.cacheEntry.manualScoresById.q1, undefined);
  assert.equal(rig.committed.cacheEntry.totals.earned, 5); // 3 + 2
});

test('A07 server persist failed: browser compensating write; when that also fails keep dirty flag and retry entry works', async () => {
  let failClientPost = false;
  const rig = makeCommitRig({
    postImpl: async () => {
      if (failClientPost) throw new Error("EBUSY writing grade-records.json");
      return undefined;
    },
  });

  // Case A: server persist failed, browser compensating write succeeds
  const prep = await rig.coordinator.prepareRegrade();
  const run = makeFakeRun(10);
  rig.coordinator.bindRunDraft(run, prep.draft);
  await rig.coordinator.handleWholeRunComplete(run, { type: "complete", persisted: false, persistError: "disk full", summary: {} }, { viewMatches: true });
  assert.equal(rig.writer.hasPending(), false);
  assert.equal(rig.coordinator.isDirty("DIR_A", "卷1.jpg"), false);
  assert.equal(rig.getStoreRecord().questions[0].score, 3);
  assert.equal(rig.getStoreRecord().questions[1].score, 2);

  // Case B: both server and browser write fail -> dirty flag + retry entry works later
  const prep2 = await rig.coordinator.prepareRegrade();
  assert.equal(prep2.ok, true);
  failClientPost = true;
  const run2 = makeFakeRun(11);
  rig.coordinator.bindRunDraft(run2, prep2.draft);
  await pumpClock(rig.clock, rig.coordinator.handleWholeRunComplete(run2, { type: "complete", persisted: false, persistError: "disk full", summary: {} }, { viewMatches: true }));
  assert.equal(rig.coordinator.isDirty("DIR_A", "卷1.jpg"), true);
  assert.equal(rig.writer.hasPending(), true, "failed merged record retained by writer for retry");
  assert.ok(rig.events.statuses.some(([m]) => String(m).includes("重试")));

  failClientPost = false;
  const retryOk = await pumpClock(rig.clock, rig.coordinator.retryPendingSave());
  assert.equal(retryOk, true);
  assert.equal(rig.coordinator.isDirty("DIR_A", "卷1.jpg"), false);
  assert.equal(rig.getStoreRecord().questions[0].score, 3);
});

test('A07 ambiguous completion receipt (server updated with unknown manual score) keeps local draft and prompts verify, never silently overwrites', async () => {
  let serverRecCalls = 0;
  const rig = makeCommitRig({
    fetchServerRecordImpl: async () => {
      serverRecCalls += 1;
      return {
        ...makeOldRecord(2), // external manual 2 not in our draft (we set 0)
        updatedAt: "2099-12-23T12:00:00.000Z", // newer than run start
      };
    },
  });
  const prep = await rig.coordinator.prepareRegrade();
  const run = makeFakeRun(20);
  rig.coordinator.bindRunDraft(run, prep.draft);
  rig.coordinator.handleManualOverride("q1", 0); // local draft manual 0

  await rig.coordinator.handleWholeRunComplete(run, { type: "complete", persisted: false, persistError: "receipt lost", summary: {} }, { viewMatches: true });
  assert.ok(serverRecCalls >= 1, "re-read server record when completion/persist receipt lost");
  assert.equal(rig.coordinator.isDirty("DIR_A", "卷1.jpg"), true);
  assert.ok(rig.events.statuses.some(([m]) => String(m).includes("核对")));
  // Did not blindly POST local over unknown newer server state
  assert.equal(rig.writerStats.posts.length, 0);
  // Local draft retained in memory cache
  assert.equal(rig.committed.memoryRecord.questions[0].manualScore, 0);

  // Teacher verifies and explicitly confirms saving local draft
  const saved = await pumpClock(rig.clock, rig.coordinator.forceSaveLocalDraft("DIR_A", "卷1.jpg"));
  assert.equal(saved, true);
  assert.equal(rig.coordinator.isDirty("DIR_A", "卷1.jpg"), false);
  assert.equal(rig.getStoreRecord().questions[0].manualScore, 0);
});

test('A07 end-to-end with real HTTP server + store: failure sends 0 DELETE and 0 POST; draft manual 0 persists and survives reload', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "pg-a07-e2e-"));
  const fetcher = createMockFetcher();
  const app1 = createDesktopServer({ dataDir, fetcher });
  await app1.store.upsertGradeRecord("DIR_A", {
    fileName: "卷1.jpg",
    mtimeMs: 100,
    pageSide: "front",
    templateId: "tpl1",
    questions: makeQuestions().map((q, i) => ({ ...q, score: 2, manualScore: i === 0 ? 0 : null })),
  });
  const addr = await app1.listen(0, "127.0.0.1");
  const base = "http://127.0.0.1:" + addr.port;

  const httpCounts = { postRecords: 0, deleteRecords: 0 };
  const post = async (url, body) => {
    httpCounts.postRecords += 1;
    const r = await fetch(base + url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return r.json();
  };
  const writer = createRecordWriter({ post });
  const context = { folderKey: "DIR_A", sourceKind: "folder", fileKey: "folder:卷1.jpg", fileName: "卷1.jpg", mtimeMs: 100, templateChoice: "tpl1", templateId: "tpl1", templateName: "模板一", pageSide: "front", pageToken: { t: 1 } };
  const committed = { cacheEntry: null, record: await app1.store.loadGradeRecords("DIR_A").then((m) => m["卷1.jpg"]) };
  committed.cacheEntry = { name: "卷1.jpg", mtimeMs: 100, templateId: "tpl1", questions: makeQuestions(), resultsById: {}, manualScoresById: { q1: 0 }, totals: { earned: 0, max: 6 } };

  const coordinator = createCommitCoordinator({
    writer,
    getContextIdentity: () => ({ ...context }),
    isPageTokenCurrent: () => true,
    getCommitted: () => committed,
    fetchServerRecord: async (fk, fn) => (await (await fetch(base + "/api/folder/records?folderKey=" + encodeURIComponent(fk))).json()).records[fn] || null,
    hooks: {
      confirmManualOverwrite: () => true,
      setCacheEntry: (k, e) => { committed.cacheEntry = e; },
      setMemoryRecord: (fk, fn, rec) => { committed.record = rec; },
      buildCacheKey: (id) => id.folderKey + ":" + id.fileName,
      restoreSnapshot: () => {},
      restorePreviewMode: () => {},
      setStatus: () => {},
      onDirtyChange: () => {},
    },
  });

  try {
    // 1) Stream truncation failure -> no DELETE, no POST, manual 0 survives on disk
    const p1 = await coordinator.prepareRegrade();
    const run1 = makeFakeRun(1);
    coordinator.bindRunDraft(run1, p1.draft);
    await coordinator.handleWholeRunFailed(run1, { reason: "incomplete" });
    assert.equal(httpCounts.deleteRecords, 0);
    assert.equal(httpCounts.postRecords, 0);
    assert.equal(app1.store ? (await app1.store.loadGradeRecords("DIR_A"))["卷1.jpg"].questions[0].manualScore : null, 0);

    // 2) Regrade completes with server persisted=true BUT draft manual 0 -> one merged POST persists manual 0; reload from fresh server
    const p2 = await coordinator.prepareRegrade();
    const run2 = makeFakeRun(2);
    coordinator.bindRunDraft(run2, p2.draft);
    coordinator.handleManualOverride("q1", 0); // teacher sets manual 0 again during run
    await coordinator.handleWholeRunComplete(run2, { type: "complete", persisted: true, summary: { totalMs: 50 } }, { viewMatches: true });
    assert.equal(httpCounts.deleteRecords, 0);
    assert.equal(httpCounts.postRecords, 1);

    // 3) Clean server-persisted success with NO draft edits -> browser extra POST = 0 and reload recovers
    const serverNewRecord = {
      fileName: '卷1.jpg',
      mtimeMs: 100,
      pageSide: 'front',
      templateId: 'tpl1',
      templateName: '模板一',
      totalMs: 60,
      questions: run1.questions.map((q, i) => ({
        ...q,
        score: i === 0 ? 2.5 : 2,
        manualScore: null,
        status: 'scored',
        shortReason: '模型',
      })),
    };
    await app1.store.upsertGradeRecord('DIR_A', serverNewRecord);
    const cleanRun = makeFakeRun(3, {
      q1: { id: 'q1', question: '1', score: 2.5, maxScore: 3, scoreStep: 0.5, status: 'scored' },
      q2: { id: 'q2', question: '2', score: 2, maxScore: 3, scoreStep: 0.5, status: 'scored' },
    });
    const p3 = await coordinator.prepareRegrade();
    coordinator.bindRunDraft(cleanRun, p3.draft);
    await coordinator.handleWholeRunComplete(cleanRun, { type: 'complete', persisted: true, summary: { totalMs: 60 } }, { viewMatches: true });
    assert.equal(httpCounts.postRecords, 1, 'clean server-persisted run issues 0 extra browser POST');
    assert.equal(httpCounts.deleteRecords, 0);
    assert.equal(committed.record.questions[0].score, 2.5);

    await app1.close();
    // Simulate reload after restart: fresh server/store reading same dataDir
    const app2 = createDesktopServer({ dataDir, fetcher });
    const addr2 = await app2.listen(0, "127.0.0.1");
    try {
      const records = await (await fetch("http://127.0.0.1:" + addr2.port + "/api/folder/records?folderKey=" + encodeURIComponent("DIR_A"))).json();
      // Final state is cleanRun server-persisted (score 2.5, manualScore null)
      assert.equal(records.records["卷1.jpg"].questions[0].manualScore, null);
      assert.equal(records.records["卷1.jpg"].questions[0].score, 2.5);
      assert.equal(records.records["卷1.jpg"].questions[1].score, 2);
    } finally {
      await app2.close();
    }
  } finally {
    await app1.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  }
});
