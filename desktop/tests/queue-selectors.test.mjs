import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTO_MATCH_TEMPLATE,
  AI_AUTO_TEMPLATE,
  getActiveFolderKey,
  isAutoMatchSelected,
  inferTemplateSide,
  formatSideTag,
  resolveActiveTemplate,
  resolveActiveTemplateKey,
  hasConfiguredProviderKey,
  buildCacheKey,
  buildQueueFiles,
  sequenceMeta,
  getScanMetaForFile,
  getCachedEntryForQueueItem,
} from '../public/queue/selectors.js';

const templates = [
  { id: 'tpl-f', name: '正面模板', pageSide: 'front', questions: [{ id: 'q1', maxScore: 3 }] },
  { id: 'tpl-b', name: '背面模板', pageSide: 'auto', questions: [{ id: 'q1', maxScore: 2 }] },
];

test('B03.1 three template modes keep __ai_auto__, __auto_match__ and explicit IDs with explicit inputs', () => {
  assert.equal(isAutoMatchSelected(AUTO_MATCH_TEMPLATE), true);
  assert.equal(isAutoMatchSelected('tpl-f'), false);

  assert.equal(resolveActiveTemplate({ selectedTemplateId: '__ai_auto__', templates }), null);
  assert.equal(resolveActiveTemplateKey({ selectedTemplateId: '__ai_auto__' }), '__ai_auto__');

  assert.equal(resolveActiveTemplate({ selectedTemplateId: AUTO_MATCH_TEMPLATE, templates }), null);
  assert.equal(resolveActiveTemplateKey({ selectedTemplateId: AUTO_MATCH_TEMPLATE }), AUTO_MATCH_TEMPLATE);

  const autoResolved = { selectedTemplateId: AUTO_MATCH_TEMPLATE, templates, activeScanMeta: { matchedTemplateId: 'tpl-b' }, activeResolvedTemplateId: 'tpl-f' };
  assert.equal(resolveActiveTemplate(autoResolved)?.id, 'tpl-b');
  assert.equal(resolveActiveTemplateKey(autoResolved), 'tpl-b');

  const explicit = { selectedTemplateId: 'tpl-f', templates, activeScanMeta: { matchedTemplateId: 'tpl-b' } };
  assert.equal(resolveActiveTemplate(explicit)?.id, 'tpl-f');
  assert.equal(resolveActiveTemplateKey(explicit), 'tpl-f');

  // inferTemplateSide reads scanner front/back template mapping and name fallback explicitly.
  assert.equal(inferTemplateSide(templates[1], { backTemplateId: 'tpl-b' }), 'back');
  assert.equal(inferTemplateSide({ name: '化学正面卷', pageSide: 'auto' }, {}), 'front');
  assert.equal(formatSideTag('front'), '正面');
  assert.equal(formatSideTag('single'), '单面');
  assert.equal(hasConfiguredProviderKey({ provider: { hasGoogleApiKey: true } }), true);
  assert.equal(hasConfiguredProviderKey({ provider: { customKeyBases: ['http://127.0.0.1:1'] } }), true);
  assert.equal(hasConfiguredProviderKey({ provider: { customKeyBases: [] } }), false);
});

test('B03.1 same file name in different folders never shares cache or persisted fallback cross-folder', () => {
  const folderA = { configured: true, missing: false, displayPath: 'C:\\Scan\\A', files: [] };
  const folderB = { configured: true, missing: false, displayPath: 'C:\\Scan\\B', files: [] };
  const localQueue = [{ id: '1', name: 'x.jpg' }];
  assert.equal(getActiveFolderKey({ localQueue, folder: folderA }), 'C:\\Scan\\A');
  assert.equal(getActiveFolderKey({ localQueue, folder: { ...folderA, missing: true } }), '__local__');
  assert.equal(getActiveFolderKey({ localQueue: [], folder: folderA }), 'C:\\Scan\\A');
  assert.equal(getActiveFolderKey({ localQueue: [], folder: {} }), '__local__');

  const item = { name: '卷1.jpg', mtimeMs: 100, sourceKind: 'folder', key: 'folder:卷1.jpg', side: 'front', paperNumber: 1 };
  const keyA = buildCacheKey('C:\\Scan\\A', 'folder', '卷1.jpg', 100, 'tpl-f');
  const keyB = buildCacheKey('C:\\Scan\\B', 'folder', '卷1.jpg', 100, 'tpl-f');
  assert.notEqual(keyA, keyB);

  const entryA = { totals: { earned: 2, max: 3, unresolved: 0 } };
  const gradedCache = new Map([[keyA, entryA]]);
  assert.equal(getCachedEntryForQueueItem(item, { selectedTemplateId: 'tpl-f', activeFolderKey: 'C:\\Scan\\B', gradedCache }), null);
  assert.equal(getCachedEntryForQueueItem(item, { selectedTemplateId: 'tpl-f', activeFolderKey: 'C:\\Scan\\A', gradedCache }), entryA);
});

test('B03.1 mtime change invalidates both memory cache and persisted record fallback', () => {
  const itemOld = { name: '卷1.jpg', mtimeMs: 100, sourceKind: 'folder', key: 'folder:卷1.jpg', side: 'front', paperNumber: 1 };
  const itemNew = { ...itemOld, mtimeMs: 200 };
  const oldKey = buildCacheKey('dir', 'folder', '卷1.jpg', 100, '__ai_auto__');
  const gradedCache = new Map([[oldKey, { totals: { earned: 1, max: 2, unresolved: 0 } }]]);
  const gradeRecords = {
    '卷1.jpg': { fileName: '卷1.jpg', mtimeMs: 100, templateId: 'tpl-f', questions: [{ id: 'q1', maxScore: 2, score: 1 }] },
  };
  assert.equal(getCachedEntryForQueueItem(itemOld, { selectedTemplateId: '__ai_auto__', activeFolderKey: 'dir', gradedCache, gradeRecords })?.fromPersistedRecord, undefined);
  assert.equal(getCachedEntryForQueueItem(itemNew, { selectedTemplateId: '__ai_auto__', activeFolderKey: 'dir', gradedCache, gradeRecords }), null, 'mtime 200 does not hit mtime 100 record or cache');

  // Legacy record without mtimeMs still allowed by compatibility rule.
  const legacy = { '卷1.jpg': { ...gradeRecords['卷1.jpg'], mtimeMs: 0 } };
  assert.ok(getCachedEntryForQueueItem(itemNew, { selectedTemplateId: '__ai_auto__', activeFolderKey: 'dir', gradedCache: new Map(), gradeRecords: legacy }));
});

test('B03.1 manual template mismatch is rejected while legacy record missing templateId matches', () => {
  const item = { name: '卷1.jpg', mtimeMs: 100, sourceKind: 'folder', key: 'folder:卷1.jpg', side: 'front', paperNumber: 1 };
  const recMismatch = { fileName: '卷1.jpg', mtimeMs: 100, templateId: 'tpl-other', templateName: '其他模板', questions: [{ id: 'q1', question: '1', maxScore: 2, score: 2 }] };
  const base = { item: null, activeFolderKey: 'dir', gradeRecords: { '卷1.jpg': recMismatch }, gradedCache: new Map(), scanner: {} };

  assert.equal(getCachedEntryForQueueItem(item, { ...base, selectedTemplateId: 'tpl-f' }), null, 'manual tpl-f does not match record tpl-other');

  const legacyNoTpl = { '卷1.jpg': { ...recMismatch, templateId: '' } };
  const hit = getCachedEntryForQueueItem(item, { ...base, gradeRecords: legacyNoTpl, selectedTemplateId: 'tpl-f' });
  assert.ok(hit && hit.fromPersistedRecord === true, 'legacy record without templateId remains compatible');
  assert.equal(hit.totals.earned, 2);

  // Auto-match expected template from scanner frontTemplateId vs record templateId.
  const scanner = { frontTemplateId: 'tpl-f' };
  assert.equal(getCachedEntryForQueueItem(item, { ...base, scanner, selectedTemplateId: AUTO_MATCH_TEMPLATE }), null);
  const autoHit = getCachedEntryForQueueItem(item, { ...base, scanner, selectedTemplateId: AUTO_MATCH_TEMPLATE, gradeRecords: { '卷1.jpg': { ...recMismatch, templateId: 'tpl-f' } } });
  assert.ok(autoHit);
});

test('B03.1 full scanOrder runs before filter; filter never re-pairs or renumbers', () => {
  const folder = {
    configured: true,
    missing: false,
    files: [
      { name: '卷10.jpg', mtimeMs: 10 },
      { name: '卷2.jpg', mtimeMs: 20 },
      { name: '卷1.jpg', mtimeMs: 30 },
    ],
  };
  const queue = buildQueueFiles({ folder, localQueue: [], firstSide: 'back' });
  assert.deepEqual(queue.map((f) => f.name), ['卷1.jpg', '卷2.jpg', '卷10.jpg']);
  assert.deepEqual(queue.map((f) => [f.side, f.paperNumber]), [['back', 1], ['front', 1], ['back', 2]]);
  assert.deepEqual(queue.map((f) => f.sourceKind), ['folder', 'folder', 'folder']);

  const local = buildQueueFiles({ folder: { configured: false, missing: false, files: [] }, localQueue: [{ id: 'a', name: '本地10.jpg' }, { id: 'b', name: '本地2.jpg' }], firstSide: 'front' });
  assert.deepEqual(local.map((f) => f.name), ['本地2.jpg', '本地10.jpg']);
  assert.equal(local[0].key, 'local:b');

  assert.equal(sequenceMeta(queue[0], { backTemplateId: 'tpl-b' }).matchedTemplateId, 'tpl-b');
  assert.equal(sequenceMeta(queue[1], { frontTemplateId: 'tpl-f' }).matchedTemplateId, 'tpl-f');
  assert.deepEqual(getScanMetaForFile('卷10.jpg', { queueFiles: queue, scanner: { backTemplateId: 'tpl-b' } }), {
    matchedSide: 'back', paperNumber: 2, matchedTemplateId: 'tpl-b',
    pairing: { side: 'back', single: false, partner: '', partnerMtimeMs: 0 },
  });
});
