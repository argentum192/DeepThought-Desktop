import { normalizeFolderKey, sanitizeGradeRecord } from './normalize.mjs';

export const MAX_FOLDER_BUCKETS = 30;

function trimBucketMap(safeAll) {
  const keys = Object.keys(safeAll);
  if (keys.length > MAX_FOLDER_BUCKETS) {
    for (const oldKey of keys.slice(0, keys.length - MAX_FOLDER_BUCKETS)) delete safeAll[oldKey];
  }
}

export function createGradeRecordsStore({ gradeRecordsFile, readJson, writeJson, withFileLock }) {
  return {
    async loadGradeRecords(folderKey) {
      return withFileLock(gradeRecordsFile, async () => {
        const key = normalizeFolderKey(folderKey);
        const all = await readJson(gradeRecordsFile, {});
        if (!all || typeof all !== 'object') return {};
        const bucket = all[key];
        return bucket && typeof bucket === 'object' ? bucket : {};
      });
    },

    async upsertGradeRecord(folderKey, rawRecord) {
      return withFileLock(gradeRecordsFile, async () => {
        const clean = sanitizeGradeRecord(rawRecord);
        if (!clean) throw Object.assign(new Error('评分记录无效'), { statusCode: 400 });
        const key = normalizeFolderKey(folderKey);
        const all = await readJson(gradeRecordsFile, {});
        const safeAll = all && typeof all === 'object' ? { ...all } : {};
        const bucket = safeAll[key] && typeof safeAll[key] === 'object' ? { ...safeAll[key] } : {};
        bucket[clean.fileName] = clean;
        safeAll[key] = bucket;
        trimBucketMap(safeAll);
        await writeJson(gradeRecordsFile, safeAll);
        return clean;
      });
    },

    async upsertGradeRecordsBatch(folderKey, rawRecords = []) {
      return withFileLock(gradeRecordsFile, async () => {
        const list = Array.isArray(rawRecords)
          ? rawRecords
          : rawRecords && typeof rawRecords === 'object'
            ? Object.values(rawRecords)
            : [];
        const cleaned = [];
        for (const raw of list) {
          const clean = sanitizeGradeRecord(raw);
          if (clean) cleaned.push(clean);
        }
        if (!cleaned.length) {
          throw Object.assign(new Error('没有有效的评分记录可保存'), { statusCode: 400 });
        }
        const key = normalizeFolderKey(folderKey);
        const all = await readJson(gradeRecordsFile, {});
        const safeAll = all && typeof all === 'object' ? { ...all } : {};
        const bucket = safeAll[key] && typeof safeAll[key] === 'object' ? { ...safeAll[key] } : {};
        for (const clean of cleaned) {
          bucket[clean.fileName] = clean;
        }
        safeAll[key] = bucket;
        trimBucketMap(safeAll);
        await writeJson(gradeRecordsFile, safeAll);
        return { count: cleaned.length, records: bucket };
      });
    },

    async patchGradeRecordMeta(folderKey, fileName, patch = {}) {
      return withFileLock(gradeRecordsFile, async () => {
        const name = String(fileName || '').trim();
        if (!name) return null;
        const key = normalizeFolderKey(folderKey);
        const all = await readJson(gradeRecordsFile, {});
        if (!all || typeof all !== 'object' || !all[key]?.[name]) return null;
        const cur = all[key][name];
        const next = sanitizeGradeRecord({
          ...cur,
          ...(patch.paperCode !== undefined ? { paperCode: patch.paperCode } : {}),
          ...(patch.pageSide !== undefined ? { pageSide: patch.pageSide } : {}),
          ...(patch.templateId !== undefined ? { templateId: patch.templateId } : {}),
          ...(patch.templateName !== undefined ? { templateName: patch.templateName } : {}),
        });
        if (!next) return null;
        all[key][name] = next;
        await writeJson(gradeRecordsFile, all);
        return next;
      });
    },

    async deleteGradeRecord(folderKey, fileName) {
      return withFileLock(gradeRecordsFile, async () => {
        const name = String(fileName || '').trim();
        if (!name) return false;
        const key = normalizeFolderKey(folderKey);
        const all = await readJson(gradeRecordsFile, {});
        if (!all || typeof all !== 'object' || !all[key]?.[name]) return false;
        delete all[key][name];
        await writeJson(gradeRecordsFile, all);
        return true;
      });
    },
  };
}
