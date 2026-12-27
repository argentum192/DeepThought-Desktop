import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../lib/store.mjs';

function makeRecord(fileName, paperCode, pageSide, score, manualScore = null) {
  return {
    fileName,
    paperCode,
    pageSide,
    templateId: pageSide === 'front' ? 'tpl-front' : 'tpl-back',
    templateName: pageSide === 'front' ? '正面' : '背面',
    questions: [{ id: 'q1', question: '1', maxScore: 4, score, manualScore }],
  };
}

test('store persists grade records atomically with .bak shadow copy and leaves no .tmp files', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'paper-grader-store-'));
  try {
    const store = createStore({ dataDir, retryDelaysMs: [1, 2, 4] });
    const folderKey = 'C:\\Scans\\Exam1';

    await store.upsertGradeRecord(folderKey, makeRecord('p001.jpg', '001', 'front', 4));
    await store.upsertGradeRecord(folderKey, makeRecord('p002.jpg', '001', 'back', 3, 4));

    const loaded = await store.loadGradeRecords(folderKey);
    assert.deepEqual(Object.keys(loaded).sort(), ['p001.jpg', 'p002.jpg']);
    assert.equal(loaded['p002.jpg'].questions[0].manualScore, 4);

    const files = await readdir(dataDir);
    assert.ok(files.includes('grade-records.json'));
    assert.ok(files.includes('grade-records.json.bak'));
    assert.equal(
      files.filter((f) => f.endsWith('.tmp')).length,
      0,
      'no leftover .tmp files after atomic rename',
    );
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('store retries transient EBUSY/EACCES read & rename locks without losing existing records', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'paper-grader-store-lock-'));
  try {
    let failReads = 0;
    let failRenames = 0;
    const store = createStore({
      dataDir,
      retryDelaysMs: [1, 2, 4, 8],
      fsOps: {
        async readFile(target, enc) {
          if (target.endsWith('grade-records.json') && failReads > 0) {
            failReads -= 1;
            throw Object.assign(new Error('resource busy'), { code: 'EBUSY' });
          }
          return readFile(target, enc);
        },
        async rename(src, dst) {
          if (dst.endsWith('grade-records.json') && failRenames > 0) {
            failRenames -= 1;
            throw Object.assign(new Error('permission denied during sync'), { code: 'EPERM' });
          }
          return rename(src, dst);
        },
      },
    });

    const folderKey = 'C:\\Scans\\Exam2';
    await store.upsertGradeRecord(folderKey, makeRecord('a.jpg', '001', 'front', 4));
    await store.upsertGradeRecord(folderKey, makeRecord('b.jpg', '002', 'front', 2));

    // Simulate Synology Drive / Windows AV holding temporary locks on both read and rename
    failReads = 2;
    failRenames = 2;
    await store.upsertGradeRecord(folderKey, makeRecord('c.jpg', '003', 'front', 3));

    const loaded = await store.loadGradeRecords(folderKey);
    assert.deepEqual(Object.keys(loaded).sort(), ['a.jpg', 'b.jpg', 'c.jpg']);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('store NEVER overwrites existing records with {} when read stays locked with EBUSY', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'paper-grader-store-ebusy-'));
  try {
    const folderKey = 'C:\\Scans\\Exam3';
    const seedStore = createStore({ dataDir, retryDelaysMs: [1, 2] });
    await seedStore.upsertGradeRecord(folderKey, makeRecord('a.jpg', '001', 'front', 4));
    await seedStore.upsertGradeRecord(folderKey, makeRecord('b.jpg', '002', 'front', 3));

    const lockedStore = createStore({
      dataDir,
      retryDelaysMs: [1, 2],
      fsOps: {
        async readFile(target, enc) {
          if (target.endsWith('grade-records.json')) {
            throw Object.assign(new Error('file locked by sync client'), { code: 'EBUSY' });
          }
          return readFile(target, enc);
        },
      },
    });

    await assert.rejects(
      () => lockedStore.upsertGradeRecord(folderKey, makeRecord('c.jpg', '003', 'front', 1)),
      (err) => err?.statusCode === 503 && /占用/.test(err.message),
    );

    // Existing records on disk MUST remain completely intact!
    const verify = await seedStore.loadGradeRecords(folderKey);
    assert.deepEqual(Object.keys(verify).sort(), ['a.jpg', 'b.jpg']);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('store automatically recovers from corrupted primary JSON via .bak and refuses wipe when no .bak exists', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'paper-grader-store-corrupt-'));
  try {
    const folderKey = 'C:\\Scans\\Exam4';
    const store = createStore({ dataDir, retryDelaysMs: [1, 2] });
    await store.upsertGradeRecord(folderKey, makeRecord('a.jpg', '001', 'front', 4));
    await store.upsertGradeRecord(folderKey, makeRecord('b.jpg', '002', 'front', 3));

    const primaryPath = path.join(dataDir, 'grade-records.json');
    const bakPath = `${primaryPath}.bak`;

    // Truncate primary file (simulating mid-write crash or external corruption)
    await writeFile(primaryPath, '{"c:/scans/exam4": { "a.jpg": ', 'utf8');

    // Should seamlessly recover a.jpg and b.jpg from .bak and merge c.jpg!
    await store.upsertGradeRecord(folderKey, makeRecord('c.jpg', '003', 'front', 2));
    const recovered = await store.loadGradeRecords(folderKey);
    assert.deepEqual(Object.keys(recovered).sort(), ['a.jpg', 'b.jpg', 'c.jpg']);

    // Now corrupt primary AND remove .bak -> must refuse to overwrite and preserve corrupt file
    await writeFile(primaryPath, '{BROKEN_JSON', 'utf8');
    await rm(bakPath, { force: true });

    await assert.rejects(
      () => store.upsertGradeRecord(folderKey, makeRecord('d.jpg', '004', 'front', 4)),
      (err) => err?.statusCode === 500 && /损坏/.test(err.message),
    );
    const stillOnDisk = await readFile(primaryPath, 'utf8');
    assert.equal(stillOnDisk, '{BROKEN_JSON');
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('store supports atomic batch upsert and concurrent reads/writes without lost updates', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'paper-grader-store-batch-'));
  try {
    const store = createStore({ dataDir, retryDelaysMs: [1, 2] });
    const folderKey = 'C:\\Scans\\Exam5';

    const batch = await store.upsertGradeRecordsBatch(folderKey, [
      makeRecord('p1.jpg', '001', 'front', 4),
      makeRecord('p2.jpg', '001', 'back', 2, 3),
    ]);
    assert.equal(batch.count, 2);

    await Promise.all([
      store.upsertGradeRecord(folderKey, makeRecord('p3.jpg', '002', 'front', 4)),
      store.loadGradeRecords(folderKey),
      store.upsertGradeRecord(folderKey, makeRecord('p4.jpg', '002', 'back', 1, 2)),
      store.patchGradeRecordMeta(folderKey, 'p1.jpg', { paperCode: '010' }),
    ]);

    const finalRecords = await store.loadGradeRecords(folderKey);
    assert.deepEqual(Object.keys(finalRecords).sort(), ['p1.jpg', 'p2.jpg', 'p3.jpg', 'p4.jpg']);
    assert.equal(finalRecords['p1.jpg'].paperCode, '010');
    assert.equal(finalRecords['p4.jpg'].questions[0].manualScore, 2);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('C04 store: both primary and .bak corrupted refuse overwrite and leave disk bytes untouched', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'pg-c04-both-corrupt-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const store = createStore({ dataDir, retryDelaysMs: [1] });
  await store.upsertGradeRecord('C:\\A', makeRecord('a.jpg', '001', 'front', 3));

  const primary = path.join(dataDir, 'grade-records.json');
  const bak = `${primary}.bak`;
  await writeFile(primary, '{"broken":', 'utf8');
  await writeFile(bak, '[also broken', 'utf8');

  await assert.rejects(
    () => store.upsertGradeRecord('C:\\A', makeRecord('b.jpg', '002', 'front', 2)),
    (err) => err?.statusCode === 500 && /损坏/.test(err.message),
  );
  assert.equal(await readFile(primary, 'utf8'), '{"broken":');
  assert.equal(await readFile(bak, 'utf8'), '[also broken');
});

test('C04 store: read lock retry budget exhausted -> exact attempts and 503 without touching files; next write after recovery works', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'pg-c04-read-retry-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const seed = createStore({ dataDir, retryDelaysMs: [1] });
  await seed.upsertGradeRecord('C:\\A', makeRecord('keep.jpg', '001', 'front', 3, 0));
  const diskBefore = await readFile(path.join(dataDir, 'grade-records.json'), 'utf8');

  let mainReads = 0;
  let lockReads = true;
  const locked = createStore({
    dataDir,
    retryDelaysMs: [1, 2, 3],
    fsOps: {
      async readFile(target, enc) {
        if (lockReads && String(target).endsWith('grade-records.json')) {
          mainReads++;
          throw Object.assign(new Error('sync client holding file'), { code: 'EBUSY' });
        }
        return readFile(target, enc);
      },
    },
  });
  await assert.rejects(
    () => locked.upsertGradeRecord('C:\\A', makeRecord('new.jpg', '002', 'front', 1)),
    (err) => err?.statusCode === 503 && /占用/.test(err.message),
  );
  assert.equal(mainReads, 4, 'initial read + retryDelaysMs.length retries must all run');
  assert.equal(await readFile(path.join(dataDir, 'grade-records.json'), 'utf8'), diskBefore);

  lockReads = false;
  await locked.upsertGradeRecord('C:\\A', makeRecord('new.jpg', '002', 'front', 1));
  assert.deepEqual(Object.keys(await seed.loadGradeRecords('C:\\A')).sort(), ['keep.jpg', 'new.jpg']);
});

test('C04 store: rename failure after retries never loses old file or leaves tmp files, and store recovers afterwards', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'pg-c04-rename-fail-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const seed = createStore({ dataDir, retryDelaysMs: [1] });
  await seed.upsertGradeRecord('C:\\A', makeRecord('old.jpg', '001', 'front', 3, 0));
  const diskBefore = await readFile(path.join(dataDir, 'grade-records.json'), 'utf8');

  let failRenames = true;
  const store = createStore({
    dataDir,
    retryDelaysMs: [1, 2],
    fsOps: {
      async rename(src, dst) {
        if (failRenames && String(dst).endsWith('grade-records.json')) {
          throw Object.assign(new Error('EPERM rename blocked'), { code: 'EPERM' });
        }
        return rename(src, dst);
      },
    },
  });
  await assert.rejects(
    () => store.upsertGradeRecord('C:\\A', makeRecord('lost.jpg', '002', 'front', 1)),
    (err) => err?.statusCode === 503,
  );
  assert.equal(await readFile(path.join(dataDir, 'grade-records.json'), 'utf8'), diskBefore);
  const filesAfterFail = await readdir(dataDir);
  assert.equal(filesAfterFail.some((f) => f.endsWith('.tmp')), false, 'failed tmp cleaned up');
  assert.deepEqual(Object.keys(await seed.loadGradeRecords('C:\\A')), ['old.jpg']);

  failRenames = false;
  await store.upsertGradeRecord('C:\\A', makeRecord('after.jpg', '003', 'front', 2));
  assert.deepEqual(Object.keys(await seed.loadGradeRecords('C:\\A')).sort(), ['after.jpg', 'old.jpg']);
});

test('模板保存校验评分步长，单条和批量成绩写入原子拒绝越界的模型分与人工分', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'pg-scale-test-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const store = createStore({ dataDir });
  const template = (maxScore, scoreStep) => ({
    name: '步长验证',
    questions: [{ question: '5', maxScore, scoreStep }],
  });
  for (const input of [template(3, 2), template(1.5, 1), template(20, 0.5), template(2, 0)]) {
    await assert.rejects(store.upsertTemplate(input), { statusCode: 400 });
  }
  assert.equal((await store.upsertTemplate(template(4, 2))).questions[0].scoreStep, 2);
  const old = await store.upsertGradeRecord('A', makeRecord('a.png', '001', 'front', 4, 0));
  for (const [score, manual] of [
    [5, 0],
    [1, -1],
    [1, 4.5],
    [-1, null],
    [NaN, 0],
    [1, 'invalid'],
    [1, false],
  ]) {
    const bad = makeRecord('a.png', '001', 'front', score, manual);
    const expected = { code: 'SCORE_OUT_OF_RANGE', statusCode: 400 };
    await assert.rejects(store.upsertGradeRecord('A', bad), expected);
    await assert.rejects(
      store.upsertGradeRecordsBatch('A', [makeRecord('b.png', '002', 'back', 1), bad]),
      expected,
    );
    assert.deepEqual(await store.loadGradeRecords('A'), { 'a.png': old });
  }
});

test('C04 store & normalize: manual 0, legacy record without box, backslash/case folder normalization, sanitizeTemplate export', async () => {
  const storeMod = await import('../lib/store.mjs');
  const normMod = await import('../lib/store/normalize.mjs');
  const jsonMod = await import('../lib/store/json-file.mjs');
  assert.equal(storeMod.sanitizeTemplate, normMod.sanitizeTemplate);
  assert.equal(storeMod.readJsonSafe, jsonMod.readJsonSafe);
  assert.equal(storeMod.writeJsonAtomic, jsonMod.writeJsonAtomic);

  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'pg-c04-normalize-'));
  try {
    const store = createStore({ dataDir, retryDelaysMs: [1] });
    const folder = 'C:\\Scans\\MixedCase\\';
    const saved = await store.upsertGradeRecord(folder, {
      sourceFile: '旧卷无框.jpg',
      pageSide: 'BACK',
      paperCode: '12',
      questions: [{ question: '3', maxScore: 4, score: 2.5, manualScore: 0 }],
    });
    assert.equal(saved.fileName, '旧卷无框.jpg');
    assert.equal(saved.pageSide, 'back');
    assert.equal(saved.questions[0].manualScore, 0);
    assert.equal('box' in saved.questions[0], false);

    const loaded = await store.loadGradeRecords('c:/scans/mixedcase');
    assert.equal(loaded['旧卷无框.jpg'].questions[0].manualScore, 0);
    assert.equal('box' in loaded['旧卷无框.jpg'].questions[0], false);

    await store.patchGradeRecordMeta('c:\\SCANS\\mixedcase\\', '旧卷无框.jpg', { paperCode: '013' });
    const afterMeta = await store.loadGradeRecords('C:\\Scans\\MixedCase');
    assert.equal(afterMeta['旧卷无框.jpg'].paperCode, '013');
    assert.equal(afterMeta['旧卷无框.jpg'].questions[0].manualScore, 0);

    await store.upsertGradeRecord('C:\\Scans\\MixedCase', { fileName: '零分卷.jpg', questions: [{ question: '1', maxScore: 4, score: 0, manualScore: null }] });
    const zeroRec = await store.loadGradeRecords('c:\\scans\\mixedcase');
    assert.equal(zeroRec['零分卷.jpg'].questions[0].score, 0);

    assert.equal(normMod.normalizeFolderKey('   '), '__local__');
    assert.equal(normMod.normalizeFolderKey('  C:\\Foo\\Bar\\\\ '), 'c:/foo/bar');

    const cleanTpl = normMod.sanitizeTemplate({
      name: '  测试  ',
      pageSide: 'invalid-side',
      questions: [{ question: '1', maxScore: 3, scoreStep: 0.5, box: { x: -1, y: 0.99, w: 5, h: -1 } }],
    });
    assert.equal(cleanTpl.name, '测试');
    assert.equal(cleanTpl.pageSide, 'auto');
    assert.equal(cleanTpl.questions[0].scoreStep, 0.5);
    assert.equal(cleanTpl.questions[0].box.x, 0);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('C04 architecture: lib/store submodules never reverse-import store.mjs', async () => {
  const { readdir, readFile: rf } = await import('node:fs/promises');
  const dir = new URL('../lib/store/', import.meta.url);
  for (const name of await readdir(dir)) {
    if (!name.endsWith('.mjs')) continue;
    const text = await rf(new URL(name, dir), 'utf8');
    assert.doesNotMatch(text, /from\s+['"][^'"]*store\.mjs['"]/, `${name} must not import store.mjs`);
  }
});
