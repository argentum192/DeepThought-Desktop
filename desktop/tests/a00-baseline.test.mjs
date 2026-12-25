import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDeferred, createFakeClock, flushMicrotasks } from './helpers/deferred.mjs';
import {
  createIsolatedServer,
  createMockFetcher,
  createScanFixture,
  makeSyntheticRecordSet,
  readLegacyRecordsFixture,
} from './helpers/fixtures.mjs';

test('A00 deferred + fake clock resolve/reject manually and advance deterministically', async () => {
  const d = createDeferred();
  let value = null;
  d.promise.then((v) => {
    value = v;
  });
  await flushMicrotasks();
  assert.equal(value, null);
  d.resolve(42);
  await flushMicrotasks();
  assert.equal(value, 42);
  assert.equal(d.settled, true);

  const r = createDeferred();
  const errPromise = assert.rejects(r.promise, /boom/);
  r.reject(new Error('boom'));
  await errPromise;

  const clock = createFakeClock(1000);
  const fired = [];
  clock.setTimeout(() => fired.push(['a', clock.now()]), 100);
  clock.setTimeout(() => fired.push(['b', clock.now()]), 50);
  const intervalId = clock.setInterval(() => fired.push(['tick', clock.now()]), 40);
  assert.equal(clock.pendingCount(), 3);
  await clock.advance(120);
  assert.deepEqual(fired, [
    ['tick', 1040],
    ['b', 1050],
    ['tick', 1080],
    ['a', 1100],
    ['tick', 1120],
  ]);
  clock.clearInterval(intervalId);
  await clock.advance(200);
  assert.equal(fired.length, 5);
  assert.equal(clock.now(), 1320);
});

test('A00 fixtures create isolated dirs, repeat cleanly, and never touch workspace data', async (t) => {
  const workspaceData = path.resolve(process.cwd(), 'desktop', 'data', 'grade-records.json');
  let beforeStat = null;
  try {
    beforeStat = await stat(workspaceData);
  } catch {
    beforeStat = null;
  }

  for (let run = 0; run < 2; run += 1) {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'pg-a00-data-'));
    const fixture = await createScanFixture(t);
    try {
      const mtime = fixture.mtime[`${fixture.dirA}/卷1.jpg`];
      const recs = makeSyntheticRecordSet('卷1.jpg', mtime);
      assert.equal(recs.manualZeroRecord.results[0].manualScore, 0);
      assert.equal(recs.nullScoreRecord.results[0].score, null);
      assert.ok(recs.staleRecord.mtimeMs < mtime);

      const legacy = readLegacyRecordsFixture();
      assert.equal(legacy.buckets['D:/旧扫描/高三一模']['卷1.jpg'].results[0].manualScore, 0);

      const srv = await createIsolatedServer({ dataDir, fetcher: createMockFetcher() });
      try {
        const res = await fetch(`${srv.base}/api/health`);
        assert.equal(res.status, 200);
        assert.equal((await res.json()).ok, true);

        // Verify natural sort fixture files exist with expected names
        for (const [dir, name] of [
          [fixture.dirA, '卷1.jpg'],
          [fixture.dirB, '卷1.jpg'],
          [fixture.dirA, '卷2.jpg'],
          [fixture.dirA, '卷10.jpg'],
        ]) {
          const bytes = await readFile(path.join(dir, name));
          assert.ok(bytes.length > 0);
        }
      } finally {
        await srv.close();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
      await rm(fixture.root, { recursive: true, force: true });
    }
  }

  let afterStat = null;
  try {
    afterStat = await stat(workspaceData);
  } catch {
    afterStat = null;
  }
  assert.equal(afterStat?.mtimeMs ?? null, beforeStat?.mtimeMs ?? null);
});
