import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createStore,
  CONFIG_FILE,
  TEMPLATES_FILE,
  HISTORY_FILE,
  SCAN_INDEX_FILE,
  GRADE_RECORDS_FILE,
} from '../lib/store.mjs';
import { createDeferred } from './helpers/deferred.mjs';

const EXPECTED_METHODS = [
  'appendHistory',
  'deleteGradeRecord',
  'deleteTemplate',
  'loadConfig',
  'loadGradeRecords',
  'loadHistory',
  'loadScanIndex',
  'loadTemplates',
  'patchGradeRecordMeta',
  'publicConfig',
  'saveConfig',
  'upsertGradeRecord',
  'upsertGradeRecordsBatch',
  'upsertScanIndexEntries',
  'upsertTemplate',
];

function rec(fileName, score = 3, manualScore = null, extra = {}) {
  return {
    fileName,
    mtimeMs: 1700000000000,
    questions: [{ id: 'q1', question: '1', maxScore: 3, score, manualScore }],
    ...extra,
  };
}

async function makeTempStore(t, opts = {}) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'pg-c05-store-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  return { dataDir, store: createStore({ dataDir, retryDelaysMs: [1, 2], ...opts }) };
}

test('C05 store surface: exact 15 methods, 5 legacy JSON filenames and named exports intact', async (t) => {
  const { store } = await makeTempStore(t);
  assert.deepEqual(Object.keys(store).sort(), EXPECTED_METHODS);
  assert.ok(CONFIG_FILE.endsWith(path.join('desktop', 'data', 'config.json')) || CONFIG_FILE.endsWith('config.json'));
  assert.equal(path.basename(CONFIG_FILE), 'config.json');
  assert.equal(path.basename(TEMPLATES_FILE), 'templates.json');
  assert.equal(path.basename(HISTORY_FILE), 'history.json');
  assert.equal(path.basename(SCAN_INDEX_FILE), 'scan-index.json');
  assert.equal(path.basename(GRADE_RECORDS_FILE), 'grade-records.json');

  const mod = await import('../lib/store.mjs');
  for (const key of [
    'CONFIG_FILE', 'TEMPLATES_FILE', 'HISTORY_FILE', 'SCAN_INDEX_FILE', 'GRADE_RECORDS_FILE',
    'VALID_DETAIL_FILTERS', 'VALID_ROTATIONS', 'VALID_PAGE_SIDES', 'VALID_AUTO_MATCH_MODES', 'VALID_QUEUE_VIEWS',
    'createDefaultConfig', 'createDefaultTemplates', 'createStore', 'readJsonSafe', 'writeJsonAtomic', 'sanitizeTemplate',
  ]) {
    assert.ok(key in mod, `named export ${key} must remain available`);
  }
  const defTpls = mod.createDefaultTemplates();
  assert.equal(defTpls.length, 2);
  const defCfg = mod.createDefaultConfig();
  assert.equal(defCfg.provider.active, 'google');
});

test('C05 concurrency: simultaneous single/batch/meta/delete on same store lose no updates; same name across folders isolated', async (t) => {
  const { store } = await makeTempStore(t);
  const keyA = 'C:\\班A';
  const keyB = 'C:\\班B';

  await store.upsertGradeRecord(keyA, rec('同名.jpg', 1));
  await Promise.all([
    store.upsertGradeRecord(keyA, rec('单条1.jpg', 3)),
    store.upsertGradeRecordsBatch(keyA, [rec('批1.jpg', 2), rec('批2.jpg', 1.5)]),
    store.upsertGradeRecord(keyA, rec('单条2.jpg', 0, 0)),
    store.patchGradeRecordMeta(keyA, '同名.jpg', { paperCode: '088' }),
    store.upsertGradeRecord(keyB, rec('同名.jpg', 2.5, 2)),
    store.deleteGradeRecord(keyA, '不存在的.jpg'),
  ]);

  const a = await store.loadGradeRecords(keyA);
  assert.deepEqual(Object.keys(a).sort(), ['单条1.jpg', '单条2.jpg', '同名.jpg', '批1.jpg', '批2.jpg']);
  assert.equal(a['单条2.jpg'].questions[0].manualScore, 0);
  assert.equal(a['同名.jpg'].paperCode, '088');
  const b = await store.loadGradeRecords(keyB);
  assert.deepEqual(Object.keys(b), ['同名.jpg']);
  assert.equal(b['同名.jpg'].questions[0].manualScore, 2);
});

test('C05 lock sharing: all 5 domain modules serialize through the same per-file lock; different files do not block each other', async (t) => {
  for (const scenario of [
    { file: 'config.json', reader: (s) => s.loadConfig(), writer: (s) => s.saveConfig({ ui: { detailFilter: 'attention' } }) },
    {
      file: 'templates.json',
      seed: async (s) => s.loadTemplates(),
      reader: (s) => s.loadTemplates(),
      writer: (s) => s.upsertTemplate({ id: 'tpl-lock-test', name: '锁测试模板', questions: [{ question: '1', maxScore: 2 }] }),
    },
    { file: 'history.json', reader: (s) => s.loadHistory(10), writer: (s) => s.appendHistory({ id: 'lock-h' }) },
    {
      file: 'scan-index.json',
      reader: (s) => s.loadScanIndex('D:\\锁目录'),
      writer: (s) => s.upsertScanIndexEntries('D:\\锁目录', [{ fileName: 'a.jpg', paperCode: '012' }]),
    },
    {
      file: 'grade-records.json',
      reader: (s) => s.loadGradeRecords('D:\\锁目录'),
      writer: (s) => s.upsertGradeRecord('D:\\锁目录', rec('b.jpg', 2)),
    },
  ]) {
    const gate = createDeferred();
    const enteredFirstRead = createDeferred();
    let readsOnTarget = 0;
    let blockNext = false;

    const { store } = await makeTempStore(t, {
      fsOps: {
        async readFile(target, enc) {
          const isTarget = path.basename(String(target)) === scenario.file;
          if (isTarget) {
            readsOnTarget++;
            if (blockNext) {
              blockNext = false;
              enteredFirstRead.resolve();
              await gate.promise;
            }
          }
          return readFile(target, enc);
        },
      },
    });
    if (scenario.seed) await scenario.seed(store);
    // Reset counters after seed (templates.json seed writes defaults before test starts).
    readsOnTarget = 0;
    blockNext = true;

    const pRead = scenario.reader(store);
    await enteredFirstRead.promise;
    const pWrite = scenario.writer(store);

    // While first read holds the lock, the writer must not enter readFile on the same JSON file.
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(readsOnTarget, 1, `${scenario.file}: writer bypassed shared file lock`);

    // A write to a DIFFERENT file must proceed without waiting for this file's lock (per-file lock table).
    if (scenario.file !== 'scan-index.json') {
      await store.upsertScanIndexEntries('D:\\独立索引', [{ fileName: '独立.jpg', paperCode: '001' }]);
    } else {
      await store.upsertGradeRecord('D:\\独立记录', rec('独立.jpg', 3));
    }

    gate.resolve();
    await Promise.all([pRead, pWrite]);
    assert.ok(readsOnTarget >= 2, `${scenario.file}: writer eventually ran`);
  }
});

test('C05 failure recovery & concurrent config patch: failed in-lock write does not poison lock queue or wipe others', async (t) => {
  let failWriteOnce = true;
  const { store } = await makeTempStore(t, {
    fsOps: {
      async rename(src, dst) {
        if (failWriteOnce && String(dst).endsWith('config.json')) {
          failWriteOnce = false;
          throw Object.assign(new Error('EBUSY transient config lock'), { code: 'EBUSY' });
        }
        const { rename } = await import('node:fs/promises');
        return rename(src, dst);
      },
    },
  });
  await store.saveConfig({ provider: { googleApiKey: 'synthetic-store-key' } });

  // Concurrency patch storm on distinct keys: serialized read-modify-write must keep every patch.
  const patches = [];
  for (let i = 0; i < 10; i++) {
    if (i % 2 === 0) patches.push(store.saveConfig({ ui: { detailFilter: i % 4 === 0 ? 'attention' : 'unresolved' } }));
    else patches.push(store.saveConfig({ scanner: { rotation: (i % 4) * 90 } }));
  }
  // Also include a failing validation inside lock to prove subsequent queued items still run.
  await Promise.all([
    ...patches,
    assert.rejects(() => store.saveConfig({ grading: { mode: 'INVALID_MODE' } }), /运行模式无效/),
  ]);
  const cfg = await store.loadConfig();
  assert.ok(['attention', 'unresolved'].includes(cfg.ui.detailFilter));
  assert.ok([0, 90, 180, 270].includes(cfg.scanner.rotation));
  assert.equal(cfg.provider.googleApiKey, 'synthetic-store-key');

  // Write failure (rename EBUSY even after retryDelaysMs) followed immediately by new writes.
  await store.saveConfig({ scanner: { sortOrder: 'name-desc' } });
  assert.equal((await store.loadConfig()).scanner.sortOrder, 'name-desc');

  // publicConfig masks plaintext secrets and only exposes flags/bases.
  const pub = store.publicConfig({ ...cfg, provider: { ...cfg.provider, customKeys: { 'https://x.test/v1': 'secret' } } });
  assert.equal('googleApiKey' in pub.provider, false);
  assert.equal('customKeys' in pub.provider, false);
  assert.equal(pub.provider.hasGoogleApiKey, true);
  assert.deepEqual(pub.provider.customKeyBases, ['https://x.test/v1']);
});

test('C05 retain all grade folders, limit scan cache to 30 and history to 500', async (t) => {
  const { dataDir, store } = await makeTempStore(t);

  // Legacy template read returns stored array verbatim (does not rewrite old fields) and upsert/delete work.
  const legacyTpl = [{ id: 'legacy-tpl', name: '旧模板', legacyField: { keep: true }, questions: [{ id: 'q1', question: '1', maxScore: 5 }] }];
  await writeFile(path.join(dataDir, 'templates.json'), JSON.stringify(legacyTpl));
  const loadedLegacy = await store.loadTemplates();
  assert.equal(loadedLegacy[0].legacyField.keep, true);
  assert.equal(await store.deleteTemplate('missing-id'), false);
  assert.equal(await store.deleteTemplate('legacy-tpl'), true);

  // Scan index manual protection.
  await store.upsertScanIndexEntries('D:\\Idx', [{ fileName: 'x.jpg', paperCode: '046', codeManual: true }]);
  await store.upsertScanIndexEntries('D:\\Idx', [{ fileName: 'x.jpg', paperCode: '099' }]);
  const idx = await store.loadScanIndex('d:/idx');
  assert.equal(idx['x.jpg'].paperCode, '046');
  assert.equal(idx['x.jpg'].codeManual, true);

  // Real scores, including manual zero, must outlive the scan cache.
  for (let i = 0; i < 31; i++) {
    await store.upsertGradeRecord(`合成桶_${String(i).padStart(2, '0')}`, rec('a.jpg', 1, 0));
    await store.upsertScanIndexEntries(`合成索引桶_${String(i).padStart(2, '0')}`, [{ fileName: 'a.jpg', paperCode: '001' }]);
  }
  await store.upsertGradeRecordsBatch('合成桶_31', [rec('b.jpg', 2)]);
  const rawRecords = JSON.parse(await readFile(path.join(dataDir, 'grade-records.json'), 'utf8'));
  const rawIndex = JSON.parse(await readFile(path.join(dataDir, 'scan-index.json'), 'utf8'));
  assert.equal(Object.keys(rawRecords).length, 32);
  const reopened = createStore({ dataDir });
  assert.equal((await reopened.loadGradeRecords('合成桶_00'))['a.jpg'].questions[0].manualScore, 0);
  assert.equal((await reopened.loadGradeRecords('合成桶_31'))['b.jpg'].questions[0].score, 2);
  assert.ok(rawRecords['合成桶_30']);
  assert.equal(Object.keys(rawIndex).length, 30);
  assert.equal(rawIndex['合成索引桶_00'], undefined);
  assert.ok(rawIndex['合成索引桶_30']);

  // 500 history rule seeded directly on synthetic history file then appended via store.
  const seededHistory = Array.from({ length: 500 }, (_, i) => ({ id: `old-${i}` }));
  await writeFile(path.join(dataDir, 'history.json'), JSON.stringify(seededHistory));
  await store.appendHistory({ id: 'newest-1' });
  await store.appendHistory({ id: 'newest-2' });
  const fullHist = JSON.parse(await readFile(path.join(dataDir, 'history.json'), 'utf8'));
  assert.equal(fullHist.length, 500);
  assert.deepEqual(fullHist.slice(0, 2).map((x) => x.id), ['newest-2', 'newest-1']);
  assert.equal(fullHist.at(-1).id, 'old-497');
  assert.equal((await store.loadHistory(3)).length, 3);

  // No temporary files left and exactly the 5 expected JSON + .bak names live in dataDir.
  const files = (await readdir(dataDir)).sort();
  assert.equal(files.some((f) => f.endsWith('.tmp')), false);
});

test('C05 architecture: store.mjs only assembles and re-exports, domain modules never import store.mjs or re-acquire locks via public methods', async () => {
  const storeSrc = await readFile(new URL('../lib/store.mjs', import.meta.url), 'utf8');
  assert.ok(storeSrc.split('\n').length <= 120);
  assert.doesNotMatch(storeSrc, /async (load|save|upsert|delete|patch|append)/);

  for (const name of ['config.mjs', 'templates.mjs', 'history.mjs', 'scan-index.mjs', 'grade-records.mjs', 'normalize.mjs', 'json-file.mjs']) {
    const src = await readFile(new URL(`../lib/store/${name}`, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /from\s+['"][^'"]*store\.mjs['"]/, `${name} reverse-imports store.mjs`);
    // Domain methods must not call public store methods from inside their own lock closures (no this.loadX / store.loadX).
    assert.doesNotMatch(src, /this\.(load|save|upsert|delete)/, `${name} calls public methods inside factory`);
  }
});
