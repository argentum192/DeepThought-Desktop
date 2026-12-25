import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_MAX_IMAGE_CACHE_PAGES,
  entryHasCropImages,
  stripCacheEntryImages,
  materializeCacheEntryImages,
  enforceImageCacheBudget,
} from '../public/grading/cache-policy.js';
import { createGradingSession } from '../public/grading/session.js';
import { createGradingController } from '../public/grading/controller.js';
import { ScoreOverlay } from '../public/overlay.js';

function makeQuestions() {
  return Array.from({ length: 8 }, (_, i) => ({
    id: `q${i + 1}`,
    question: String(i + 1),
    maxScore: 3,
    box: { x: 0.06, y: 0.04 + i * 0.115, w: 0.25, h: 0.04 },
  }));
}

function makeEntry(key, sourceKind = 'folder', name = 'p.jpg', cropChars = 5000) {
  const qs = makeQuestions();
  return {
    cacheKey: key,
    sourceKind,
    name,
    mtimeMs: 100,
    questions: qs,
    items: qs.map((q, i) => ({ questionDef: q, image: `data:image/png;base64,${'X'.repeat(cropChars)}-${i}` })),
    resultsById: { q1: { id: 'q1', score: 3, status: 'scored' } },
    manualScoresById: { q1: 0 },
    totals: { earned: 0, max: 24, unresolved: 0 },
    cropPadding: 0.02,
  };
}

test('B08 strip and materialize drop only image strings and recrop from original full HD canvas + stored padding', () => {
  const original = makeEntry('k1');
  const stripped = stripCacheEntryImages(original);
  assert.equal(entryHasCropImages(stripped), false);
  assert.deepEqual(stripped.manualScoresById, { q1: 0 });
  assert.equal(stripped.resultsById.q1.score, 3);
  assert.equal(stripped.totals.earned, 0);
  assert.equal(original.items[0].image.length > 0, true, 'pure strip does not mutate source object');

  const canvas = { width: 2480, height: 3508, fullResolution: true };
  const calls = [];
  const restored = materializeCacheEntryImages(stripped, {
    canvas,
    cropImage: (box, opts) => {
      calls.push({ box, ...opts });
      return 'data:image/png;base64,RECROP';
    },
  });
  assert.equal(restored.imagesEvicted, false);
  assert.equal(entryHasCropImages(restored), true);
  assert.equal(calls.length, 8);
  assert.ok(calls.every((c) => c.canvas === canvas && c.canvas.width === 2480), 'recrops from original HD canvas, never a shrunk canvas');
  assert.ok(calls.every((c) => c.padding === 0.02 && c.maxSide === 1600), 'preserves original cropPadding and maxSide=1600');
  assert.deepEqual(restored.manualScoresById, { q1: 0 });

  // Non-evicted entry returned as-is without recropping.
  const untouched = materializeCacheEntryImages(original, { canvas, cropImage: () => { throw new Error('should not crop'); } });
  assert.equal(untouched, original);
});

test('B08 pure budget never evicts protected entries even when budget exceeded', () => {
  const map = new Map([
    ['p3', makeEntry('p3')],
    ['p2', makeEntry('p2')],
    ['p1-protected', makeEntry('p1-protected')],
  ]);
  const recentFirst = ['p3', 'p2', 'p1-protected'];
  const res = enforceImageCacheBudget({
    recentFirstKeys: recentFirst,
    getEntry: (k) => map.get(k),
    keepCount: 1,
    canEvict: (k) => k !== 'p1-protected',
    replaceEntry: (k, next) => map.set(k, next),
  });
  assert.equal(map.get('p1-protected').imagesEvicted || false, false, 'protected entry never stripped');
  assert.ok(res.evictedKeys.every((k) => k !== 'p1-protected'));
});

test('B08 controller bounds image cache after 50 pages, recrops page 1 on return, protects pending/dirty/local and manual 0', () => {
  const session = createGradingSession();
  const overlay = new ScoreOverlay({ layerEl: null, popoverEl: null, storage: null, session });
  const cache = new Map();
  let state = { sourceKind: 'folder', activeFileName: '卷50.jpg', activeFileMtime: 1050 };
  const pendingByFolder = { 'fk': {} };
  const dirtySet = new Set();
  let draftActive = false;
  const cropCalls = [];
  const originalCanvas = { width: 2480, height: 3508 };

  const controller = createGradingController({
    session,
    overlay,
    writer: {
      enqueue() {}, flush: async () => true,
      pendingForFolder: () => ({ ...pendingByFolder.fk }),
    },
    commitCoordinator: {
      isUncommittedDraftActive: () => draftActive,
      isDirty: (fk, name) => dirtySet.has(`${fk}\0${name}`) || [...dirtySet].some((s) => s.endsWith(`\0${name}`)),
    },
    getPageSnapshot: () => ({
      folderKey: 'fk',
      sourceKind: state.sourceKind,
      activeFileName: state.activeFileName,
      activeFileMtime: state.activeFileMtime,
      paperIndex: 1,
    }),
    getTemplate: () => ({ id: 'tpl', name: '模板' }),
    getActiveTemplateKey: () => 'tpl',
    getCropPadding: () => 0.02,
    buildCacheKey: (sk, name, mtime, tplKey = 'tpl') => `fk:${sk}:${name}:${mtime}:${tplKey}`,
    setCacheEntry: (k, v) => cache.set(k, v),
    getCacheEntry: (k) => cache.get(k),
    setMemoryRecord: () => {},
    cropQuestion: (box, opts) => {
      cropCalls.push({ box, opts });
      return `data:image/png;base64,RECROPPED_${box.y}`;
    },
    hooks: { getPaperCanvas: () => originalCanvas, updateTotalsBar: () => {}, renderFolderQueue: () => {} },
  });
  overlay.onOverrideScore = (id, m) => controller.overrideScore(id, m);

  for (let p = 1; p <= 50; p++) {
    state = { sourceKind: 'folder', activeFileName: `卷${p}.jpg`, activeFileMtime: 1000 + p };
    const qs = makeQuestions();
    const items = qs.map((q) => ({ questionDef: q, image: `data:image/png;base64,${'A'.repeat(4000)}-${p}` }));
    overlay.setQuestions(items);
    overlay.restoreBatch({
      items,
      resultsById: Object.fromEntries(qs.map((q) => [q.id, { id: q.id, score: 2, status: 'scored' }])),
      manualScoresById: { q1: 0 },
    });
    controller.saveSnapshotToCache();
  }

  const imageBearingAfter50 = [...cache.values()].filter(entryHasCropImages).length;
  assert.equal(cache.size, 50, 'all 50 lightweight score entries retained');
  assert.ok(imageBearingAfter50 <= DEFAULT_MAX_IMAGE_CACHE_PAGES, `image-bearing cache entries bounded by ${DEFAULT_MAX_IMAGE_CACHE_PAGES}, got ${imageBearingAfter50}`);
  for (const entry of cache.values()) {
    assert.equal(entry.manualScoresById.q1, 0, 'manual 0 never evicted');
    assert.ok(entry.resultsById.q1, 'AI results never evicted');
  }

  // Return page 1: recrops from full original canvas, restores view, and keeps image budget bounded.
  state = { sourceKind: 'folder', activeFileName: '卷1.jpg', activeFileMtime: 1001 };
  const cached1 = cache.get('fk:folder:卷1.jpg:1001:tpl');
  assert.ok(cached1, 'page 1 lightweight entry exists');
  assert.equal(entryHasCropImages(cached1), false, 'page 1 images were evicted after 49 later pages');
  const materialized1 = controller.getRestorableCacheEntry(cached1);
  assert.equal(entryHasCropImages(materialized1), true);
  assert.ok(cropCalls.length >= 8);
  assert.ok(cropCalls.every((c) => c.opts.canvas === originalCanvas && c.opts.padding === 0.02));
  overlay.restoreBatch({ items: materialized1.items, resultsById: materialized1.resultsById, manualScoresById: materialized1.manualScoresById });
  assert.equal(entryHasCropImages(materialized1), true);
  assert.ok(session.getRows().every((r) => r.cropPng && r.cropPng.includes('RECROPPED')), 'session rows can view/regrade recropped images');
  assert.ok([...cache.values()].filter(entryHasCropImages).length <= DEFAULT_MAX_IMAGE_CACHE_PAGES, 'budget still holds after returning to page 1');

  // Non-folder (local/sample) images are never stripped.
  controller.storeCacheEntry('local:1', makeEntry('local:1', 'local', '本地1.jpg'));
  controller.storeCacheEntry('local:2', makeEntry('local:2', 'local', '本地2.jpg'));
  for (let i = 0; i < 20; i++) controller.storeCacheEntry(`local:x${i}`, makeEntry(`local:x${i}`, 'local', `本地x${i}.jpg`));
  assert.equal(entryHasCropImages(cache.get('local:1')), true, 'local entries keep their unrebuildable crops');

  // Even when an old page has an unconfirmed writer record, only its image strings are stripped:
  // manualScoresById in cache and writer's own frozen record remain untouched (proven in test below).
  pendingByFolder.fk['卷2.jpg'] = { fileName: '卷2.jpg', questions: [{ id: 'q1', manualScore: 0 }] };
  const k2 = 'fk:folder:卷2.jpg:1002:tpl';
  controller.storeCacheEntry(k2, makeEntry(k2, 'folder', '卷2.jpg'));
  pendingByFolder.fk['卷2.jpg'] = { fileName: '卷2.jpg' };
  for (let i = 0; i < 10; i++) {
    state = { sourceKind: 'folder', activeFileName: `other${i}.jpg`, activeFileMtime: 9000 + i };
    controller.storeCacheEntry(`fk:folder:other${i}.jpg:${9000 + i}:tpl`, makeEntry(`fk:folder:other${i}.jpg:${9000 + i}:tpl`, 'folder', `other${i}.jpg`));
  }
  assert.equal(cache.get(k2).manualScoresById.q1, 0, 'manual 0 in lightweight cache entry never evicted even if images stripped');

  // Active draft suppresses eviction altogether.
  draftActive = true;
  const beforeDraftEntries = [...cache.values()].filter(entryHasCropImages).length;
  controller.storeCacheEntry('fk:folder:draft.jpg:9998:tpl', makeEntry('fk:folder:draft.jpg:9998:tpl', 'folder', 'draft.jpg'));
  assert.equal([...cache.values()].filter(entryHasCropImages).length, beforeDraftEntries + 1);
});

test('B08 real recordWriter: image stripping never loses unconfirmed manual 0 and flush writes it to store mock', async () => {
  const { createRecordWriter } = await import('../public/grading/record-writer.js');
  const posted = [];
  const writer = createRecordWriter({
    debounceMs: 60000,
    post: async (url, body) => {
      posted.push(body);
      return body.records ? { ok: true, count: body.records.length } : { ok: true, record: body.record };
    },
  });
  const session = createGradingSession();
  const overlay = new ScoreOverlay({ layerEl: null, popoverEl: null, storage: null, session });
  const cache = new Map();
  let currentName = 'page-1.jpg';
  const rec = { fileName: 'page-1.jpg', mtimeMs: 1, questions: [{ id: 'q1', maxScore: 3, score: 3, manualScore: 0 }] };
  const controller = createGradingController({
    session, overlay, writer,
    commitCoordinator: { isUncommittedDraftActive: () => false },
    getPageSnapshot: () => ({ folderKey: 'fk', sourceKind: 'folder', activeFileName: currentName, activeFileMtime: 1, paperIndex: 1 }),
    getTemplate: () => ({ id: 'tpl', name: '模板' }),
    getActiveTemplateKey: () => 'tpl',
    buildCacheKey: () => 'active-cache-key',
    setCacheEntry: (k, v) => cache.set(k, v),
    getCacheEntry: (k) => cache.get(k),
    setMemoryRecord: () => {},
    cropQuestion: () => 'data:image/png;base64,R',
  });

  const qs = makeQuestions();
  // Keep page-1 NOT active when evicting by changing current active name later.
  const entry1 = makeEntry('active-cache-key', 'folder', 'page-1.jpg');
  writer.enqueue('fk', rec); // unconfirmed manual 0 in writer (no flush yet)
  controller.storeCacheEntry('active-cache-key', entry1);

  for (let p = 2; p <= 15; p++) {
    currentName = `page-${p}.jpg`;
    const e = makeEntry(`key-${p}`, 'folder', `page-${p}.jpg`);
    e.manualScoresById.q1 = 0;
    controller.storeCacheEntry(`key-${p}`, e);
  }
  assert.equal(writer.hasPending(), true, 'writer still holds unconfirmed record');
  assert.equal(writer.pendingForFolder('fk')['page-1.jpg'].questions[0].manualScore, 0);
  assert.equal(cache.get('active-cache-key').manualScoresById.q1, 0);

  const ok = await writer.flush();
  assert.equal(ok, true);
  const written = posted.at(-1).record || posted.at(-1).records[0];
  assert.equal(written.questions[0].manualScore, 0, 'unconfirmed manual 0 still persisted after image cache eviction');
});
