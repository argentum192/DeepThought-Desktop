import { normalizeFolderKey, sanitizeScanIndexEntry } from './normalize.mjs';

export const MAX_FOLDER_BUCKETS = 30;

function trimBucketMap(safeAll) {
  const keys = Object.keys(safeAll);
  if (keys.length > MAX_FOLDER_BUCKETS) {
    for (const oldKey of keys.slice(0, keys.length - MAX_FOLDER_BUCKETS)) delete safeAll[oldKey];
  }
}

export function createScanIndexStore({ scanIndexFile, readJson, writeJson, withFileLock }) {
  return {
    async loadScanIndex(folderKey) {
      return withFileLock(scanIndexFile, async () => {
        const key = normalizeFolderKey(folderKey);
        const all = await readJson(scanIndexFile, {});
        if (!all || typeof all !== 'object') return {};
        const bucket = all[key];
        return bucket && typeof bucket === 'object' ? bucket : {};
      });
    },

    async upsertScanIndexEntries(folderKey, entries = [], { preserveManual = true } = {}) {
      return withFileLock(scanIndexFile, async () => {
        const key = normalizeFolderKey(folderKey);
        const all = await readJson(scanIndexFile, {});
        const safeAll = all && typeof all === 'object' ? { ...all } : {};
        const bucket = safeAll[key] && typeof safeAll[key] === 'object' ? { ...safeAll[key] } : {};

        const list = Array.isArray(entries) ? entries : [entries];
        for (const raw of list) {
          const clean = sanitizeScanIndexEntry(raw);
          if (!clean) continue;
          const prev = bucket[clean.fileName];
          if (preserveManual && prev) {
            if (prev.codeManual && !clean.codeManual) {
              clean.paperCode = prev.paperCode;
              clean.codeManual = true;
              clean.codeNeedsReview = false;
              clean.codeConfidence = prev.codeConfidence || 1;
            }
            if (prev.sideManual && !clean.sideManual) {
              clean.matchedTemplateId = prev.matchedTemplateId;
              clean.matchedTemplateName = prev.matchedTemplateName;
              clean.matchedSide = prev.matchedSide;
              clean.sideSource = 'manual';
              clean.sideManual = true;
              clean.sideAmbiguous = false;
              clean.sideConfidence = 1;
            }
          }
          bucket[clean.fileName] = clean;
        }

        safeAll[key] = bucket;
        trimBucketMap(safeAll);
        await writeJson(scanIndexFile, safeAll);
        return bucket;
      });
    },
  };
}
