import { createHash } from 'node:crypto';
import { normalizeFolderKey, sanitizeGradeRecord } from './normalize.mjs';

// Includes the full saved record so two edits in the same millisecond cannot
// share a version. Old records need no migration or timestamp.
export function gradeRecordVersion(record) {
  return record == null ? 'missing' : createHash('sha256').update(JSON.stringify(record)).digest('hex');
}

function checkRecordGuard(previous, guard) {
  if (guard === undefined) return;
  const hasManual = previous?.questions?.some((q) => Number.isFinite(q.manualScore));
  // Legacy paper clients have no revision, so they cannot authorize erasing a manual score.
  if (guard === null && !hasManual) return;
  if (
    guard?.version !== gradeRecordVersion(previous) ||
    (hasManual && guard?.confirmManualOverwrite !== true)
  ) {
    throw Object.assign(new Error('本页成绩已变化或人工分未经确认，已保留原记录。请重新打开本页核对。'), {
      statusCode: 409, code: 'GRADE_RECORD_CHANGED',
    });
  }
}

// Manual edits and legacy clients may send a record without the original scan pairing.
function saveInBucket(bucket, clean, protectExisting = false, guard) {
  const previous = bucket[clean.fileName];
  const sameFile = previous && (!clean.mtimeMs || !previous.mtimeMs || clean.mtimeMs === previous.mtimeMs);
  if (protectExisting && sameFile && previous.questions?.length) {
    throw Object.assign(new Error('模型请求失败，已保留原成绩和人工分'), {
      code: 'REGRADE_FAILED',
    });
  }
  checkRecordGuard(previous, guard);
  if (sameFile && !clean.pairing) {
    if (previous.pairing) clean.pairing = previous.pairing;
    else if (previous.pageSide) clean.pageSide = previous.pageSide;
  }
  bucket[clean.fileName] = clean;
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

    async upsertGradeRecord(folderKey, rawRecord, { protectExisting = false, onlyUngraded = false, signal, recordGuard = rawRecord?.recordGuard } = {}) {
      return withFileLock(gradeRecordsFile, async () => {
        const clean = sanitizeGradeRecord(rawRecord);
        if (!clean) throw Object.assign(new Error('评分记录无效'), { statusCode: 400 });
        const key = normalizeFolderKey(folderKey);
        const all = await readJson(gradeRecordsFile, {});
        const safeAll = all && typeof all === 'object' ? { ...all } : {};
        const bucket = safeAll[key] && typeof safeAll[key] === 'object' ? { ...safeAll[key] } : {};
        // Concurrent batch requests and manual writes can race after the initial lookup.
        // An existing name wins even when the scan time or template has changed.
        if (onlyUngraded && Object.hasOwn(bucket, clean.fileName)) {
          throw Object.assign(new Error('本页已有成绩'), { code: 'ALREADY_GRADED' });
        }
        signal?.throwIfAborted();
        saveInBucket(bucket, clean, protectExisting, recordGuard);
        safeAll[key] = bucket;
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
          if (clean) cleaned.push({ clean, guard: raw?.recordGuard });
        }
        if (!cleaned.length) {
          throw Object.assign(new Error('没有有效的评分记录可保存'), { statusCode: 400 });
        }
        const key = normalizeFolderKey(folderKey);
        const all = await readJson(gradeRecordsFile, {});
        const safeAll = all && typeof all === 'object' ? { ...all } : {};
        const bucket = safeAll[key] && typeof safeAll[key] === 'object' ? { ...safeAll[key] } : {};
        for (const { clean, guard } of cleaned) {
          saveInBucket(bucket, clean, false, guard);
        }
        safeAll[key] = bucket;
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
