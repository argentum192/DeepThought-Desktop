import { buildGradeRecordFromOverlay } from './record-codec.js';
import { isScoreInRange } from '../shared/scores.js';

export function isSingleModelResult(result) {
  return result?.executionStrategy === 'single-model' || result?.route === 'single_model';
}

export function canAdoptTrial(item, result) {
  return Number.isFinite(result?.score) &&
    isScoreInRange(result.score, item.questionDef.maxScore);
}

// After explicit adoption, save just the revised question against the latest
// matching page. A failed or stale trial must never enter the retry queue.
export async function saveSingleTrial({ entry, result, isCurrent, rows, writer, apiJson }) {
  const { folderKey, fileName, mtimeMs, item } = entry;
  if (writer.hasPending() && !(await writer.flush())) {
    throw new Error('请先处理尚未保存的成绩。');
  }
  if (!isCurrent()) return null;
  const expectedVersion = writer.savedVersion?.(folderKey, fileName);
  const { record, version } = await apiJson(
    '/api/folder/records?' + new URLSearchParams({ folderKey, fileName }),
  );
  if (!isCurrent()) return null;
  const index = rows.indexOf(item);
  if (
    !version || (expectedVersion && version !== expectedVersion) ||
    record?.fileName !== fileName || index < 0 ||
    (record.mtimeMs && record.mtimeMs !== Math.round(mtimeMs)) ||
    record.questions?.length !== rows.length ||
    !record.questions.every((q, i) => q.id === rows[i].id &&
      q.maxScore === Number(rows[i].questionDef.maxScore) &&
      (q.score ?? null) === (rows[i].result?.score ?? null) &&
      (q.manualScore ?? null) === (rows[i].manualScore ?? null))
  ) {
    throw new Error('已保存成绩与当前页不一致，请刷新核对后再试判。');
  }
  const updated = buildGradeRecordFromOverlay({
    fileName, items: [{ ...item, result, manualScore: null }],
  }).questions[0];
  const next = {
    ...record,
    questions: record.questions.map((q, i) => i === index ? updated : q),
    recordGuard: { version, confirmManualOverwrite: true },
  };
  const saved = await apiJson('/api/folder/records', {
    method: 'POST', body: JSON.stringify({ folderKey, record: next }),
  });
  if (!saved?.ok || saved.record?.fileName !== fileName || !saved.version) {
    throw new Error('没有收到保存确认，请刷新核对。');
  }
  writer.bindSavedVersion(folderKey, fileName, saved.version);
  return { ...saved.record, recordVersion: saved.version };
}
