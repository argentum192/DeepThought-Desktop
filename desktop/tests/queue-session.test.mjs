import test from 'node:test';
import assert from 'node:assert/strict';
import { createQueueSession, mergeFolderRecords } from '../public/queue/session.js';
import { createDeferred, flushMicrotasks } from './helpers/deferred.mjs';

function makeListing(folderPath, names = ['卷1.jpg', '卷2.jpg']) {
  return {
    configured: true,
    missing: false,
    error: '',
    folderPath,
    displayPath: folderPath,
    folderName: folderPath.split(/[\\/]/).pop(),
    sortOrder: 'name-asc',
    unsupportedCount: 0,
    totalCount: names.length,
    files: names.map((name, i) => ({
      name,
      mtimeMs: 1000 + i * 100,
      size: 100,
      url: `/api/folder/image?name=${encodeURIComponent(name)}`,
    })),
  };
}

function makeHarness({
  fetchImpl,
  getJson,
  postJson,
  writerPending = {},
  createBitmap,
} = {}) {
  const state = {
    folder: { configured: false, missing: false, folderPath: '', displayPath: '', folderName: '', files: [] },
    localQueue: [],
    activeSourceKind: 'none',
    activeFileKey: '',
    activeFileName: '',
    activeFileMtime: 0,
    activeScanMeta: null,
    activeResolvedTemplateId: '',
    rawBitmap: null,
    paperCanvas: { width: 800, height: 1000 },
    gradeRecords: {},
    gradeAbort: null,
    gradingBusy: false,
    view: 'grade',
    stageMode: 'preview',
    config: { scanner: { sortOrder: 'name-asc', frontTemplateId: 'tplF', backTemplateId: 'tplB' } },
  };
  const events = {
    status: [],
    aborts: 0,
    cancels: 0,
    bitmapsSet: [],
    restored: [],
    graded: 0,
    clearedRecords: 0,
    stages: [],
  };
  const makeBitmap = createBitmap || (async (blob) => {
    const b = { tag: blob?.tag || 'bmp', closed: false, close() { this.closed = true; } };
    return b;
  });

  const hooks = {
    onStatus: (m, kind) => events.status.push([m, kind]),
    cancelAutoNext: () => { events.cancels += 1; },
    abortActiveGrade: () => {
      events.aborts += 1;
      if (state.gradeAbort) state.gradeAbort.abort();
      state.gradeAbort = null;
      state.gradingBusy = false;
    },
    getActiveFolderKey: () => {
      if (state.localQueue.length && !state.folder.configured) return '__local__';
      if (state.folder.configured && !state.folder.missing && state.folder.displayPath) return state.folder.displayPath;
      return '__local__';
    },
    getActiveQueueFiles: () => {
      const fromFolder = state.folder.configured && !state.folder.missing;
      const files = fromFolder ? state.folder.files : state.localQueue;
      return files.map((f, i) => ({
        ...f,
        side: i % 2 === 0 ? state.config.scanner.firstSide || 'front' : (state.config.scanner.firstSide === 'back' ? 'front' : 'back'),
        paperNumber: Math.floor(i / 2) + 1,
        sourceKind: fromFolder ? 'folder' : 'local',
        key: fromFolder ? 'folder:' + f.name : 'local:' + (f.id || f.name),
      }));
    },
    getScanMetaForItem: (item) => {
      if (!item) return null;
      const inQueue = hooks.getActiveQueueFiles().find((q) => q.key === item.key || q.name === item.name) || item;
      return { matchedSide: inQueue.side || 'front', paperNumber: inQueue.paperNumber || 1, matchedTemplateId: 'tplF' };
    },
    getCachedEntryForQueueItem: (item) => {
      const rec = state.gradeRecords[item.name];
      return rec ? { fromPersistedRecord: true, record: rec, templateName: 'cached' } : null;
    },
    setLoadedBitmap: (bitmap, info) => {
      state.rawBitmap?.close?.();
      state.rawBitmap = bitmap;
      state.activeSourceKind = info.sourceKind;
      state.activeFileKey = info.key || `${info.sourceKind}:${info.name}`;
      state.activeFileName = info.name;
      state.activeFileMtime = info.mtimeMs || 0;
      events.bitmapsSet.push(info);
    },
    analyzeActivePaper: () => {
      const q = hooks.getActiveQueueFiles().find((x) => x.key === state.activeFileKey);
      state.activeScanMeta = q ? { matchedSide: q.side, paperNumber: q.paperNumber, matchedTemplateId: 'tplF' } : null;
    },
    restoreCachedGrading: (c) => { events.restored.push(c.record.fileName); state.stageMode = 'graded'; },
    setStageMode: (m) => { state.stageMode = m; events.stages.push(m); },
    updatePreviewUi: () => {},
    renderFolderQueue: () => {},
    renderPaperMetaStrip: () => {},
    renderSettingsForm: () => {},
    updateAppStatusBadge: () => {},
    gradeCurrentPaper: async () => { events.graded += 1; },
    canAutoGrade: () => state.view === 'grade',
    onPageNeedsRecheck: (msg) => { state.pageNeedsRecheck = true; events.status.push([msg, 'warning']); },
  };

  const fakeWriter = {
    pendingForFolder: (fk) => writerPending[fk] || {},
  };

  const session = createQueueSession({
    state,
    writer: fakeWriter,
    fetchImpl: fetchImpl || (async () => ({ ok: true, blob: async () => ({ tag: 'img' }), json: async () => ({}) })),
    getJson: getJson || (async () => ({ records: {} })),
    postJson: postJson || (async (url) => {
      if (url === '/api/folder/pick') return { cancelled: true };
      throw new Error('unexpected post ' + url);
    }),
    createBitmap: makeBitmap,
    hooks,
  });

  return { session, state, events, hooks };
}

function getGate(map, prefix) {
  const entry = [...map.entries()].find(([k]) => k.startsWith(prefix));
  if (!entry) throw new Error('No fetch gate for ' + prefix + ' keys=' + [...map.keys()].join(','));
  return entry[1];
}

function itemFor(name, mtimeMs = 1100, key = `folder:${name}`) {
  return { name, key, mtimeMs, size: 10, url: `/api/folder/image?name=${name}`, sourceKind: 'folder' };
}

test('重选同一目录重新载入人工零分，读取失败时不自动打开未核实的试卷', async () => {
  let reads = 0;
  const listing = makeListing('A');
  const { session, state, events } = makeHarness({
    getJson: async () => {
      if (++reads === 4) throw new Error('disk busy');
      return { records: { '卷1.jpg': { fileName: '卷1.jpg', questions: [{ manualScore: 0 }] } } };
    },
    postJson: async () => ({ folder: listing }),
  });
  await session.applyFolderListing(listing, { autoOpenFirst: true });
  assert.equal(await session.openFolderByPath('A'), true);
  assert.equal(await session.pickFolderViaDialog(), true);
  assert.equal(state.gradeRecords['卷1.jpg'].questions[0].manualScore, 0);
  assert.equal(reads, 3);
  assert.equal(await session.pickFolderViaDialog(), false);
  assert.deepEqual(events.bitmapsSet.map((f) => f.name), ['卷2.jpg', '卷2.jpg', '卷2.jpg']);
  assert.match(events.status.at(-1)[0], /未能读取/);
});

test('A03 mergeFolderRecords keeps newer local edit over stale GET and overlays writer pending records', () => {
  const current = {
    '卷1.jpg': { fileName: '卷1.jpg', updatedAt: '2026-12-23T10:00:05.000Z', questions: [{ id: 'q1', score: 3, manualScore: 0 }] },
    '卷2.jpg': { fileName: '卷2.jpg', updatedAt: '2026-12-23T10:00:01.000Z', questions: [{ id: 'q1', score: 1 }] },
  };
  const fetched = {
    '卷1.jpg': { fileName: '卷1.jpg', updatedAt: '2026-12-23T10:00:02.000Z', questions: [{ id: 'q1', score: 3, manualScore: null }] },
    '卷2.jpg': { fileName: '卷2.jpg', updatedAt: '2026-12-23T10:00:09.000Z', questions: [{ id: 'q1', score: 2 }] },
    '卷3.jpg': { fileName: '卷3.jpg', updatedAt: '2026-12-23T10:00:03.000Z' },
  };
  const pending = {
    '卷3.jpg': { fileName: '卷3.jpg', updatedAt: '2026-12-23T10:00:10.000Z', questions: [{ id: 'q1', manualScore: 0 }] },
  };
  const merged = mergeFolderRecords(current, fetched, pending);
  assert.equal(merged['卷1.jpg'].questions[0].manualScore, 0); // local newer manual 0 preserved
  assert.equal(merged['卷2.jpg'].questions[0].score, 2); // genuinely newer server write accepted
  assert.equal(merged['卷3.jpg'].questions[0].manualScore, 0); // writer pending wins over everything
});

test('A03 hydrate A -> switch to B -> A GET arrives last cannot overwrite B records; A->B->A rejects first A', async () => {
  const held = [];
  let holdCount = 0;
  const getJson = () => {
    if (holdCount > 0) {
      holdCount -= 1;
      const d = createDeferred();
      held.push(d);
      return d.promise;
    }
    return Promise.resolve({ records: {} });
  };
  const { session, state } = makeHarness({ getJson });

  state.folder = { configured: true, missing: false, folderPath: 'A', displayPath: 'A', folderName: 'A', files: [] };
  holdCount = 1;
  const p1 = session.hydrateFolderPersistentState('A');
  await flushMicrotasks();

  // Switch to B via listing (its own hydrate resolves normally)
  await session.applyFolderListing(makeListing('B'), { autoOpenFirst: false });
  assert.equal(state.folder.displayPath, 'B');
  // Now resolve A's GET -> must be ignored
  held[0].resolve({ records: { 'A.jpg': { fileName: 'A.jpg', questions: [{ manualScore: 0 }] } } });
  await p1;
  assert.equal(state.gradeRecords['A.jpg'], undefined);

  // Switch A -> B -> A: start first A hydrate (hold 1 GET), switch B, switch back A, then resolve first A's GET
  await session.applyFolderListing(makeListing('A'), { autoOpenFirst: false });
  holdCount = 1;
  const pA1 = session.hydrateFolderPersistentState('A');
  await flushMicrotasks();
  await session.applyFolderListing(makeListing('B'), { autoOpenFirst: false });
  await session.applyFolderListing(makeListing('A'), { autoOpenFirst: false });
  held[1].resolve({ records: { 'firstA.jpg': { fileName: 'firstA.jpg' } } });
  await pA1;
  assert.equal(state.gradeRecords['firstA.jpg'], undefined);
});

test('A03 open A then open B: A image/blob/decode/failure arriving last never mutates B', async () => {
  const fetchGates = new Map();
  const fetchImpl = (url) => {
    const d = createDeferred();
    fetchGates.set(url, d);
    return d.promise;
  };
  const decodeGates = [];
  const closedBitmaps = [];
  const createBitmap = (blob) => {
    if (blob?.mustDecodeLate) {
      const d = createDeferred();
      decodeGates.push({ d, bitmap: null });
      d.promise.then(() => {});
      return d.promise.then((bmp) => bmp);
    }
    const bmp = { tag: blob.tag, closed: false, close() { this.closed = true; closedBitmaps.push(this.tag); } };
    return Promise.resolve(bmp);
  };

  const { session, state, events } = makeHarness({ fetchImpl, createBitmap });
  state.folder = { configured: true, missing: false, folderPath: 'A', displayPath: 'A', folderName: 'A', files: [] };

  const itemA = { ...itemFor('卷1.jpg', 1001, 'folder:卷1.jpg'), url: '/img/A1' };
  const itemB = { ...itemFor('卷1.jpg', 2001, 'folder:卷1.jpg'), name: 'B卷1.jpg', url: '/img/B1' };

  const openA = session.openQueueItem(itemA);
  await flushMicrotasks();
  const openB = session.openQueueItem(itemB);
  await flushMicrotasks();

  // Let B fetch, blob, decode and apply first
  getGate(fetchGates, '/img/B1').resolve({ ok: true, blob: async () => ({ tag: 'B-bitmap' }) });
  await openB;
  assert.equal(state.activeFileName, 'B卷1.jpg');
  assert.equal(state.rawBitmap.tag, 'B-bitmap');
  const statusCountAfterB = events.status.length;

  // Now A resolves late with success
  getGate(fetchGates, '/img/A1').resolve({ ok: true, blob: async () => ({ tag: 'A-bitmap' }) });
  await openA;
  assert.equal(state.activeFileName, 'B卷1.jpg');
  assert.equal(state.rawBitmap.tag, 'B-bitmap');
  assert.equal(events.status.length, statusCountAfterB); // no late A success status overwriting B

  // Case 2: A2 starts before C, A2 fails last -> error must not show over C
  const itemA2 = { ...itemFor('卷1.jpg'), name: 'A2.jpg', url: '/img/A2' };
  const itemC = { ...itemFor('卷1.jpg'), name: 'C.jpg', url: '/img/C' };
  const openA2 = session.openQueueItem(itemA2);
  await flushMicrotasks();
  const openC = session.openQueueItem(itemC);
  await flushMicrotasks();
  getGate(fetchGates, '/img/C').resolve({ ok: true, blob: async () => ({ tag: 'C-bitmap' }) });
  await openC;
  const statusBeforeLateErr = events.status.length;
  getGate(fetchGates, '/img/A2').resolve({ ok: false, json: async () => ({ error: 'A2 read 500' }) });
  await openA2;
  assert.equal(state.activeFileName, 'C.jpg');
  assert.equal(events.status.length, statusBeforeLateErr);
});

test('A03 expired bitmap after slow decode is closed immediately and not applied', async () => {
  let resolveDecode;
  const decodePromise = new Promise((r) => { resolveDecode = r; });
  const closed = [];
  const fetchImpl = async (url) => ({
    ok: true,
    blob: async () => (String(url).includes('slow') ? { tag: 'slow' } : { tag: 'fast' }),
  });
  const createBitmap = async (blob) => {
    if (blob.tag === 'slow') {
      const bmp = { tag: 'slow-bmp', closed: false, close() { this.closed = true; closed.push('slow-bmp'); } };
      await decodePromise;
      return bmp;
    }
    return { tag: 'fast-bmp', closed: false, close() {} };
  };
  const { session, state } = makeHarness({ fetchImpl, createBitmap });
  state.folder = { configured: true, missing: false, folderPath: 'A', displayPath: 'A', folderName: 'A', files: [] };

  const pSlow = session.openQueueItem(itemFor('slow.jpg', 100, 'folder:slow.jpg'));
  await flushMicrotasks();
  // Switch to fast page while slow decode pending
  await session.openQueueItem(itemFor('fast.jpg', 200, 'folder:fast.jpg'));
  assert.equal(state.rawBitmap.tag, 'fast-bmp');
  resolveDecode();
  await pSlow;
  assert.deepEqual(closed, ['slow-bmp']);
  assert.equal(state.rawBitmap.tag, 'fast-bmp');
});

test('A03 3s polling on unchanged folder does not abort grading or invalidate page token or clear records', async () => {
  const fetchImpl = async () => ({ ok: true, blob: async () => ({ tag: 'A1' }), json: async () => ({}) });
  const { session, state, events } = makeHarness({
    fetchImpl,
    getJson: async (url) => {
      if (url.startsWith('/api/folder/files')) return makeListing('A');
      return { records: { '卷1.jpg': { fileName: '卷1.jpg', updatedAt: '2026-12-23T10:00:00Z', questions: [{ manualScore: 0 }] } } };
    },
  });
  await session.applyFolderListing(makeListing('A'), { autoOpenFirst: true });
  assert.equal(state.activeFileName, '卷2.jpg'); // 卷1.jpg already has persisted record in mock GET

  // Simulate active grading run
  state.gradingBusy = true;
  const ac = new AbortController();
  state.gradeAbort = ac;
  const token = session.makePageToken();
  const recRef = state.gradeRecords;

  const beforeAborts = events.aborts;
  const beforeOpenSeq = session.getDebugState().openSeq;
  for (let i = 0; i < 3; i += 1) {
    await session.refreshFolderFiles({ silent: true, autoOpenFirst: false });
  }
  assert.equal(ac.signal.aborted, false);
  assert.equal(state.gradingBusy, true);
  assert.equal(events.aborts, beforeAborts);
  assert.equal(session.getDebugState().openSeq, beforeOpenSeq);
  assert.equal(session.isPageTokenCurrent(token), true);
  assert.equal(state.gradeRecords, recRef); // unchanged listing keeps record object
});

test('A03 stale refresh listing discarded after directory switch or newer refresh request', async () => {
  const fileGates = [];
  const getJson = (url) => {
    if (url.startsWith('/api/folder/files')) {
      const d = createDeferred();
      fileGates.push(d);
      return d.promise;
    }
    return Promise.resolve({ records: {} });
  };
  const { session, state } = makeHarness({ getJson });
  await session.applyFolderListing(makeListing('A'), { autoOpenFirst: false });

  // Two overlapping refreshes: older (#0) resolves after newer (#1)
  const r1 = session.refreshFolderFiles({ silent: true });
  const r2 = session.refreshFolderFiles({ silent: true });
  await flushMicrotasks();
  fileGates[1].resolve(makeListing('A', ['卷9.jpg']));
  await r2;
  assert.deepEqual(state.folder.files.map((f) => f.name), ['卷9.jpg']);
  fileGates[0].resolve(makeListing('A', ['卷旧.jpg']));
  await r1;
  assert.deepEqual(state.folder.files.map((f) => f.name), ['卷9.jpg']); // stale refresh ignored

  // Refresh started under A resolves after switching to B -> discarded
  const r3 = session.refreshFolderFiles({ silent: true });
  await flushMicrotasks();
  await session.applyFolderListing(makeListing('B'), { autoOpenFirst: false });
  fileGates[2].resolve(makeListing('A', ['卷A.jpg']));
  await r3;
  assert.equal(state.folder.displayPath, 'B');
  assert.deepEqual(state.folder.files.map((f) => f.name), ['卷1.jpg', '卷2.jpg']);
});

test('A03 poll detecting mtime replacement or side shift prompts recheck and stops current run attribution', async () => {
  const { session, state, events } = makeHarness({
    getJson: async (url) => {
      if (url.startsWith('/api/folder/files')) {
        const listing = makeListing('A');
        listing.files[0] = { ...listing.files[0], mtimeMs: 999999 }; // replaced on disk
        return listing;
      }
      return { records: {} };
    },
  });
  await session.applyFolderListing(makeListing('A'), { autoOpenFirst: true });
  assert.equal(Boolean(state.pageNeedsRecheck), false);

  state.gradingBusy = true;
  const ac = new AbortController();
  state.gradeAbort = ac;
  const token = session.makePageToken();

  await session.refreshFolderFiles({ silent: true });
  assert.equal(state.pageNeedsRecheck, true);
  assert.equal(ac.signal.aborted, true);
  assert.equal(session.isPageTokenCurrent(token), false); // in-flight results cannot write under new mtime
  assert.ok(events.status.some(([m]) => String(m).includes('核对')));

  // Side shift scenario (queue insertion before current item flips parity)
  const h2 = makeHarness({
    getJson: async (url) => {
      if (url.startsWith('/api/folder/files')) {
        const listing = makeListing('A', ['新插页.jpg', '卷1.jpg', '卷2.jpg']);
        // Same original file. Only its position changes, not its timestamp.
        listing.files[1].mtimeMs = 1000;
        return listing;
      }
      return { records: {} };
    },
  });
  await h2.session.applyFolderListing(makeListing('A'), { autoOpenFirst: true });
  // Current active was index 0 front; inserting a page before it shifts it to index 1 back
  const preInsertToken = h2.session.makePageToken();
  await h2.session.refreshFolderFiles({ silent: true });
  assert.equal(h2.state.pageNeedsRecheck, true);
  assert.ok(h2.events.status.some(([msg]) => msg.includes('配对页')));
  assert.equal(h2.session.isPageTokenCurrent(preInsertToken), false);
});

test('A03 select and pick POSTs serialized in user order; cancelled pick preserves folder, records and page', async () => {
  const postOrder = [];
  let activePosts = 0;
  const postJson = async (url, body) => {
    activePosts += 1;
    assert.equal(activePosts, 1, 'config-mutating select/pick requests must not overlap');
    postOrder.push([url, body.folderPath || null]);
    await new Promise((r) => setTimeout(r, 5));
    activePosts -= 1;
    if (url === '/api/folder/pick') return { cancelled: true };
    if (body.folderPath === 'B') {
      return {
        config: { scanner: { folderPath: 'B' } },
        folder: makeListing('B'),
      };
    }
    return { config: { scanner: { folderPath: 'A' } }, folder: makeListing('A') };
  };
  const { session, state } = makeHarness({ postJson });
  await session.applyFolderListing(makeListing('Original'), { autoOpenFirst: true });
  const origEpoch = session.getDebugState().folderEpoch;
  state.gradeRecords['卷1.jpg'] = { fileName: '卷1.jpg', questions: [{ manualScore: 0 }] };
  const bmpBefore = state.rawBitmap;

  // Cancel pick: must not lose current folder / records / bitmap / epoch
  const cancelled = await session.pickFolderViaDialog();
  assert.equal(cancelled, false);
  assert.equal(state.folder.displayPath, 'Original');
  assert.equal(state.gradeRecords['卷1.jpg'].questions[0].manualScore, 0);
  assert.equal(state.rawBitmap, bmpBefore);
  assert.equal(session.getDebugState().folderEpoch, origEpoch);

  // Concurrent select B and select A: serialize and only latest intent applies
  const pB = session.openFolderByPath('B');
  const pA = session.openFolderByPath('A');
  const [rb, ra] = await Promise.all([pB, pA]);
  assert.equal(ra, true);
  assert.equal(rb, false); // B superseded by A
  assert.equal(state.folder.displayPath, 'A');
  // pick was first, then B (skipped POST if superseded before start), then A
  assert.ok(postOrder.length >= 2 && postOrder.length <= 3);
  assert.equal(postOrder[0][0], '/api/folder/pick');
  assert.equal(postOrder[postOrder.length - 1][1], 'A');
});

test('真实目录、本地导入与从示例返回时隔离演示选择，保留队列已有人工分', async () => {
  const { session, state, hooks, events } = makeHarness();
  let choice;
  hooks.prepareRealTemplates = () => { choice = 'real'; };
  hooks.selectSampleTemplate = () => { choice = 'demo'; };
  await session.applyFolderListing(makeListing('folder'), { autoOpenFirst: true });
  assert.equal(choice, 'real');
  state.gradeRecords['卷1.jpg'] = { fileName: '卷1.jpg', questions: [{ manualScore: 0 }] };
  assert.equal(await session.loadSamplePaper(), true);
  assert.equal(choice, 'demo');
  assert.equal(state.gradeRecords['卷1.jpg'].questions[0].manualScore, 0);
  await session.openQueueItem(hooks.getActiveQueueFiles()[1], { autoGrade: true });
  assert.equal(choice, 'real');
  assert.equal(events.graded, 0);
  await session.loadSamplePaper();
  await session.loadLocalPaperFiles([{ name: 'local.jpg', type: 'image/jpeg', size: 1, lastModified: 123 }]);
  assert.equal(choice, 'real');
});

test('A03 loadLocalPaperFiles and loadSamplePaper invalidate old page tokens and stale sample bitmap closes', async () => {
  const sampleGate = createDeferred();
  const closedTags = [];
  const fetchImpl = (url) => {
    if (url.includes('/api/samples/')) return sampleGate.promise;
    return Promise.resolve({ ok: true, blob: async () => ({ tag: 'local-bmp' }) });
  };
  const createBitmap = async (blob) => ({
    tag: blob.tag,
    closed: false,
    close() {
      this.closed = true;
      closedTags.push(this.tag);
    },
  });
  const { session, state, events } = makeHarness({ fetchImpl, createBitmap });

  const pSample = session.loadSamplePaper();
  await flushMicrotasks();
  // Load local files while sample fetch still pending
  await session.loadLocalPaperFiles([{ name: '本地1.jpg', type: 'image/jpeg', size: 10, lastModified: 123 }]);
  assert.equal(state.activeSourceKind, 'local');
  assert.equal(state.activeFileName, '本地1.jpg');
  const token = session.makePageToken();

  // Now sample arrives late -> must close bitmap and not touch current page
  sampleGate.resolve({ ok: true, blob: async () => ({ tag: 'sample-bmp' }) });
  await pSample;
  assert.equal(state.activeSourceKind, 'local');
  assert.equal(state.activeFileName, '本地1.jpg');
  // Either aborted before decode (no bitmap allocated) or closed after decode: never applied to screen
  assert.ok(events.bitmapsSet.every((b) => b.sourceKind !== 'sample'));
  assert.ok(closedTags.length === 0 || closedTags.includes('sample-bmp'));
  assert.equal(session.isPageTokenCurrent(token), true);

  // Slow decode path: abort arrives DURING createBitmap -> allocated sample bitmap must be closed
  const slowDecodeGate = createDeferred();
  const h2 = makeHarness({
    fetchImpl: async () => ({ ok: true, blob: async () => ({ tag: 'sample-late-bmp' }) }),
    createBitmap: async (blob) => {
      if (blob.tag === 'sample-late-bmp') await slowDecodeGate.promise;
      return { tag: blob.tag, closed: false, close() { this.closed = true; closedTags.push(blob.tag); } };
    },
  });
  const ps = h2.session.loadSamplePaper();
  await flushMicrotasks();
  h2.session.beginSwitchSideEffects({ clearRecords: true });
  slowDecodeGate.resolve();
  await ps;
  assert.deepEqual(closedTags, ['sample-late-bmp']);
  assert.equal(h2.state.activeSourceKind, 'none');
});
