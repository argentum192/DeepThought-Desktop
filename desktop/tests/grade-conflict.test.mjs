import test from 'node:test';
import assert from 'node:assert/strict';
import { createGradeRecordsStore, gradeRecordVersion } from '../lib/store/grade-records.mjs';
import { createCommitCoordinator } from '../public/grading/commit.js';
import { createGradingController } from '../public/grading/controller.js';
import { createRecordWriter } from '../public/grading/record-writer.js';
import { createGradingSession } from '../public/grading/session.js';
import { apiJson } from '../public/shared/http.js';

test('A07 a later edit cannot drop a conflicted whole-paper save guard or erase another window’s manual zero', async () => {
  const folderKey = 'demo';
  const fileName = 'paper.png';
  const questions = ['q1', 'q2'].map((id) => ({ id, question: id, maxScore: 3 }));
  const resultsById = Object.fromEntries(questions.map(({ id }) => [id, { id, score: 2 }]));
  let database = {};
  const store = createGradeRecordsStore({
    gradeRecordsFile: 'in-memory',
    withFileLock: (_, task) => task(),
    readJson: async () => structuredClone(database),
    writeJson: async (_, next) => { database = structuredClone(next); },
  });
  const read = async () => (await store.loadGradeRecords(folderKey))[fileName] ?? null;
  const fetchRegradeSnapshot = async () => {
    const record = await read();
    return { record, version: gradeRecordVersion(record) };
  };

  // Exercise the browser's real HttpError shape without opening a port.
  const guards = [];
  const conflicts = [];
  const fetchImpl = async (_, init) => {
    const body = JSON.parse(init.body);
    const records = body.records ?? [body.record];
    guards.push(...records.map((record) => record.recordGuard?.version));
    try {
      const result = body.records
        ? await store.upsertGradeRecordsBatch(body.folderKey, body.records)
        : { record: await store.upsertGradeRecord(body.folderKey, body.record) };
      return Response.json({ ok: true, ...result });
    } catch (error) {
      conflicts.push(error.code);
      return Response.json({ error: error.message, code: error.code }, { status: error.statusCode });
    }
  };
  const writer = createRecordWriter({
    retryDelayMs: 0,
    post: (url, body) => apiJson(url, { method: 'POST', body }, { fetchImpl }),
  });
  const commitCoordinator = createCommitCoordinator({
    writer, fetchRegradeSnapshot,
    getContextIdentity: () => ({ folderKey, fileName }),
    getCommitted: () => ({}),
  });
  const session = createGradingSession();
  session.restore({ items: questions.map((questionDef) => ({ questionDef })), resultsById });
  const controller = createGradingController({
    writer, session, commitCoordinator, overlay: {},
    getPageSnapshot: () => ({ folderKey, sourceKind: 'folder', activeFileName: fileName }),
    getTemplate: () => null,
    buildCacheKey: () => fileName,
  });

  // A edits Q1 while grading. The service saves its model-only record first.
  const run = { runSeq: 1, folderKey, fileName, questions, resultsById };
  const prep = await commitCoordinator.prepareRegrade();
  assert.equal(prep.ok, true);
  commitCoordinator.bindRunDraft(run, prep.draft);
  controller.overrideScore('q1', 1);
  const saved = await store.upsertGradeRecord(folderKey, {
    fileName, questions: questions.map((q) => ({ ...q, score: 2 })),
  }, { recordGuard: run.recordGuard });
  const recordVersion = gradeRecordVersion(saved);

  // B saves a manual zero before A receives the completion event and merges Q1.
  await store.upsertGradeRecord(folderKey, {
    ...saved, questions: saved.questions.map((q) => q.id === 'q2' ? { ...q, manualScore: 0 } : q),
  });
  const outcome = await commitCoordinator.handleWholeRunComplete(run, { persisted: true, recordVersion });
  assert.equal(outcome.conflict, true);
  assert.equal(guards[0], recordVersion);
  assert.equal(conflicts[0], 'GRADE_RECORD_CHANGED');

  controller.overrideScore('q1', 3);
  await writer.flush();
  assert.equal((await read()).questions.find((q) => q.id === 'q2').manualScore, 0);
  assert.ok(guards.every(Boolean), 'A later edit must never retry the stale page without a guard');
  assert.equal(guards.length, 1, 'do not automatically retry after a version conflict');
  assert.deepEqual(writer.pendingGroups(), [], 'a beacon cannot replay the stale draft');
  assert.equal(writer.hasPending(), true, 'the unsaved local edit is still visible');
});

test('revision follows consecutive manual edits, even while the first save is in flight', async () => {
  const versions = [];
  const writer = createRecordWriter({
    post: async (_, { record }) => {
      versions.push(record.recordGuard.version);
      if (versions.length === 1) writer.enqueue('f', { fileName: 'a', value: 2 });
      return { ok: true, record, version: 'v' + versions.length };
    },
  });
  writer.bindSavedVersion('f', 'a', 'v0');
  writer.enqueue('f', { fileName: 'a', value: 1 });
  assert.equal(await writer.flush(), true);
  writer.enqueue('f', { fileName: 'a', value: 3 });
  assert.equal(await writer.flush(), true);
  assert.deepEqual(versions, ['v0', 'v1', 'v2']);
});

test('a conflicting page does not prevent saving another page in the same batch', async () => {
  const saved = [];
  const writer = createRecordWriter({
    post: async (_, { record, records }) => {
      if (records || record.fileName === 'b') throw Object.assign(new Error('changed'), { code: 'GRADE_RECORD_CHANGED' });
      saved.push(record.fileName);
      return { ok: true, record, version: 'current' };
    },
  });
  for (const fileName of ['a', 'b']) {
    writer.bindSavedVersion('f', fileName, 'original');
    writer.enqueue('f', { fileName });
  }
  assert.equal(await writer.flush(), false);
  assert.deepEqual(saved, ['a']);
  assert.equal(writer.hasConflict('f', 'b'), true);
  assert.deepEqual(Object.keys(writer.pendingForFolder('f')), ['b']);
});
