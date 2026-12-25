// Pure bounded image-reference cache policy. Never drops scores, manual scores or results;
// strips only in-memory crop data URL strings from cache entries and rebuilds them from the
// original full-resolution canvas + question boxes on restore.

export const DEFAULT_MAX_IMAGE_CACHE_PAGES = 5; // Current page + most recent 4 pages

export function entryHasCropImages(entry) {
  if (!Array.isArray(entry?.items)) return false;
  return entry.items.some((it) => {
    const img = it?.image || it?.cropPng || '';
    return typeof img === 'string' && img.length > 0;
  });
}

export function sumEntryCropChars(entry) {
  if (!Array.isArray(entry?.items)) return 0;
  let sum = 0;
  for (const it of entry.items) {
    const s = it?.image || it?.cropPng || '';
    if (typeof s === 'string') sum += s.length;
  }
  return sum;
}

export function stripCacheEntryImages(entry) {
  const items = (entry?.items || []).map((it) => ({ questionDef: it.questionDef }));
  return {
    ...entry,
    items,
    imagesEvicted: true,
  };
}

export function materializeCacheEntryImages(entry, { canvas = null, cropImage = null } = {}) {
  if (!entry) return entry;
  if (!entry.imagesEvicted && entryHasCropImages(entry)) return entry;
  const questions = Array.isArray(entry.questions) && entry.questions.length
    ? entry.questions
    : (entry.items || []).map((it) => it.questionDef);
  const padding = Number(entry.cropPadding ?? 0.012);
  const items = questions.map((qDef) => ({
    questionDef: qDef,
    image:
      canvas && typeof cropImage === 'function'
        ? cropImage(qDef.box, { padding, canvas, maxSide: 1600 })
        : '',
  }));
  return {
    ...entry,
    items,
    imagesEvicted: false,
  };
}

/**
 * Enforce an upper bound on cache entries that still hold crop strings.
 * `recentFirstKeys` is ordered most-recent -> least-recent; eviction starts from the tail (oldest).
 * Protected entries are never stripped even if that temporarily keeps count above keepCount.
 */
export function enforceImageCacheBudget({
  recentFirstKeys = [],
  getEntry = () => null,
  keepCount = DEFAULT_MAX_IMAGE_CACHE_PAGES,
  canEvict = () => false,
  replaceEntry = () => {},
} = {}) {
  let imageCount = 0;
  for (const key of recentFirstKeys) {
    if (entryHasCropImages(getEntry(key))) imageCount += 1;
  }
  const evictedKeys = [];
  for (let i = recentFirstKeys.length - 1; i >= 0 && imageCount > keepCount; i--) {
    const key = recentFirstKeys[i];
    const entry = getEntry(key);
    if (!entryHasCropImages(entry)) continue;
    if (!canEvict(key, entry)) continue;
    replaceEntry(key, stripCacheEntryImages(entry));
    evictedKeys.push(key);
    imageCount -= 1;
  }
  return { evictedKeys, remainingImageBearingEntries: imageCount };
}
