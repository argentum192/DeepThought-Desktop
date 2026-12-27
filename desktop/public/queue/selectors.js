// Pure queue/template/cache selectors. All inputs explicit (never reads DOM or module state).
import { scanOrder, scanPairing } from '../scan-order.js';
import { computeRecordTotals } from '../shared/scores.js';

export const AI_AUTO_TEMPLATE = '__ai_auto__';
export const AUTO_MATCH_TEMPLATE = '__auto_match__';

export function getActiveFolderKey({ localQueue = [], folder = {} } = {}) {
  if (localQueue.length && !folder.configured) return '__local__';
  if (folder.configured && !folder.missing && folder.displayPath) return folder.displayPath;
  return '__local__';
}

export function isAutoMatchSelected(selectedTemplateId) {
  return selectedTemplateId === AUTO_MATCH_TEMPLATE;
}

export function inferTemplateSide(tpl, scanner = {}) {
  if (!tpl) return '';
  if (tpl.pageSide && tpl.pageSide !== 'auto') return tpl.pageSide;
  if (scanner?.frontTemplateId && tpl.id === scanner.frontTemplateId) return 'front';
  if (scanner?.backTemplateId && tpl.id === scanner.backTemplateId) return 'back';
  const name = String(tpl.name || '');
  if (/正面/.test(name)) return 'front';
  if (/背面|反面/.test(name)) return 'back';
  return '';
}

export function formatSideTag(side) {
  if (side === 'front') return '正面';
  if (side === 'back') return '背面';
  if (side === 'single') return '单面';
  return '';
}

export function resolveActiveTemplate({
  selectedTemplateId = AI_AUTO_TEMPLATE,
  templates = [],
  activeScanMeta = null,
  activeResolvedTemplateId = '',
} = {}) {
  const id = selectedTemplateId;
  if (id === AI_AUTO_TEMPLATE) return null;
  if (id === AUTO_MATCH_TEMPLATE) {
    const resolvedId = activeScanMeta?.matchedTemplateId || activeResolvedTemplateId || '';
    return (templates || []).find((t) => t.id === resolvedId) || null;
  }
  return (templates || []).find((t) => t.id === id) || null;
}

export function resolveActiveTemplateKey({
  selectedTemplateId = AI_AUTO_TEMPLATE,
  activeScanMeta = null,
  activeResolvedTemplateId = '',
} = {}) {
  const val = selectedTemplateId || AI_AUTO_TEMPLATE;
  if (val === AUTO_MATCH_TEMPLATE) {
    const resolvedId = activeScanMeta?.matchedTemplateId || activeResolvedTemplateId || '';
    return resolvedId || AUTO_MATCH_TEMPLATE;
  }
  return val;
}

export function hasConfiguredProviderKey(cfg) {
  const provider = cfg?.provider;
  if (!provider?.active) {
    // Older public configurations omitted the selector.
    return Boolean(provider?.hasGoogleApiKey || provider?.customKeyBases?.length);
  }
  return provider.active === 'google'
    ? Boolean(provider.hasGoogleApiKey)
    : Boolean(provider.customKeyBases?.includes(provider.active));
}

export function buildCacheKey(folderKey, sourceKind, name, mtimeMs = 0, templateKey = AI_AUTO_TEMPLATE) {
  return `${folderKey}:${sourceKind}:${name}:${mtimeMs || 0}:${templateKey}`;
}

/** Always runs scanOrder on the full source list first; filtering belongs after this step. */
export function buildQueueFiles({ folder = {}, localQueue = [], firstSide = 'front' } = {}) {
  const fromFolder = Boolean(folder.configured && !folder.missing);
  const files = fromFolder ? folder.files || [] : localQueue || [];
  return scanOrder(files, firstSide).map((file, i, ordered) => ({
    ...file,
    pairing: scanPairing(ordered, i),
    sourceKind: fromFolder ? 'folder' : 'local',
    key: fromFolder ? `folder:${file.name}` : `local:${file.id}`,
  }));
}

export function sequenceMeta(item, scanner = {}) {
  if (!item) return null;
  return {
    matchedSide: item.side,
    ...(item.pairing ? { pairing: item.pairing } : {}),
    paperNumber: item.paperNumber,
    matchedTemplateId:
      (item.side === 'front' ? scanner?.frontTemplateId : scanner?.backTemplateId) || '',
  };
}

export function getScanMetaForFile(name, { queueFiles = [], scanner = {} } = {}) {
  return sequenceMeta((queueFiles || []).find((f) => f.name === name), scanner);
}

export function getCachedEntryForQueueItem(
  item,
  {
    selectedTemplateId = AI_AUTO_TEMPLATE,
    activeFolderKey = '__local__',
    gradeRecords = {},
    gradedCache = new Map(),
    scanner = {},
  } = {},
) {
  if (!item) return null;
  const scanMeta = sequenceMeta(item, scanner);
  const selectedVal = selectedTemplateId || AI_AUTO_TEMPLATE;
  const expectedTplKey =
    selectedVal === AUTO_MATCH_TEMPLATE
      ? scanMeta?.matchedTemplateId || gradeRecords[item.name]?.templateId || AUTO_MATCH_TEMPLATE
      : selectedVal;

  const mem = gradedCache.get(
    buildCacheKey(activeFolderKey, item.sourceKind, item.name, item.mtimeMs, expectedTplKey),
  );
  if (mem) return mem;

  const rec = gradeRecords[item.name];
  if (
    rec &&
    (!rec.mtimeMs || rec.mtimeMs === item.mtimeMs) &&
    Array.isArray(rec.questions) &&
    rec.questions.length > 0
  ) {
    if (
      (selectedVal === AUTO_MATCH_TEMPLATE && rec.templateId === expectedTplKey) ||
      selectedVal === AI_AUTO_TEMPLATE ||
      !rec.templateId ||
      rec.templateId === selectedVal
    ) {
      return {
        fromPersistedRecord: true,
        record: rec,
        name: item.name,
        mtimeMs: rec.mtimeMs || item.mtimeMs,
        templateId: rec.templateId || '',
        templateName: rec.templateName || '已存记录',
        totals: computeRecordTotals(rec),
        totalMs: rec.totalMs || null,
      };
    }
  }
  return null;
}

/**
 * Derive visible items and pre-paired groups from ONE already computed full queue.
 * Cache entries and indices are looked up once per queue item; filtering never re-pairs.
 */
export function deriveQueueViewModel({
  queue = [],
  filter = 'all',
  viewMode = 'grouped',
  activeFileKey = '',
  getCached = () => null,
  getScanMeta = () => null,
} = {}) {
  const allQueue = Array.isArray(queue) ? queue : [];
  const single = Boolean(allQueue[0]?.singleSided);
  const pagesPerPaper = single ? 1 : 2;
  const entryByKey = new Map();
  const indexByKey = new Map();
  let gradedCount = 0;
  let pendingCount = 0;
  for (let i = 0; i < allQueue.length; i++) {
    const item = allQueue[i];
    indexByKey.set(item.key, i);
    const entry = getCached(item) || null;
    entryByKey.set(item.key, entry);
    if (entry) gradedCount += 1;
    if (entry?.totals?.unresolved > 0) pendingCount += 1;
  }

  const visible = allQueue.filter((item) => {
    const cached = entryByKey.get(item.key);
    if (filter === 'graded') return Boolean(cached);
    if (filter === 'ungraded') return !cached;
    if (filter === 'pending') return cached?.totals?.unresolved > 0;
    if (filter === 'finalized') return Boolean(cached) && cached.totals.unresolved === 0;
    return true;
  });

  const flatItems = visible.map((item) => {
    const cached = entryByKey.get(item.key) || null;
    const isActive = item.key === activeFileKey;
    return {
      item,
      fullIndex: indexByKey.get(item.key) ?? 0,
      isActive,
      cached,
      meta: getScanMeta(item),
    };
  });

  const groups = [];
  if (viewMode === 'grouped') {
    const visibleKeys = new Set(visible.map((item) => item.key));
    for (let i = 0; i < allQueue.length; i += pagesPerPaper) {
      const members = allQueue.slice(i, i + pagesPerPaper);
      if (!members.some((m) => visibleKeys.has(m.key))) continue;
      const frontItem = members.find((m) => m.side === 'front') || null;
      const backItem = members.find((m) => m.side === 'back') || null;
      let earnedSum = 0;
      let maxSum = 0;
      let gradedPages = 0;
      let unresolvedSum = 0;
      for (const m of members) {
        const c = entryByKey.get(m.key);
        if (c) {
          gradedPages += 1;
          earnedSum += c.totals.earned;
          maxSum += c.totals.max;
          unresolvedSum += c.totals.unresolved;
        }
      }
      earnedSum = Math.round(earnedSum * 10) / 10;
      maxSum = Math.round(maxSum * 10) / 10;
      groups.push({
        code: members[0].paperNumber,
        entriesByKey: entryByKey,
        members,
        firstMatch: members.find((m) => visibleKeys.has(m.key)),
        frontItem,
        backItem,
        hasActive: members.some((m) => m.key === activeFileKey),
        statusText: single ? '单面' : frontItem && backItem ? '正反齐全' : frontItem ? '缺背面' : '缺正面',
        statusComplete: single || Boolean(frontItem && backItem),
        gradedPages,
        earnedSum,
        maxSum,
        unresolvedSum,
      });
    }
  }

  return {
    queueLength: allQueue.length,
    gradedCount,
    pendingCount,
    finalizedCount: gradedCount - pendingCount,
    ungradedCount: Math.max(0, allQueue.length - gradedCount),
    paperCount: Math.ceil(allQueue.length / pagesPerPaper),
    visible,
    flatItems,
    groups,
  };
}
