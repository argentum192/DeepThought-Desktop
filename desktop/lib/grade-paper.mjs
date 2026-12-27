import crypto from 'node:crypto';
import { gradePaperQuestions } from './grading-service.mjs';
import { normalizePageSide } from './score-export.mjs';
import {
  buildPaperResultBundle,
  canCommitPaperResult,
} from './paper-result.mjs';
import { normalizePaperCode } from '../public/shared/paper-meta.js';
import { gradeRecordVersion } from './store/grade-records.mjs';
import { hasModelFailure } from '../public/shared/scores.js';

/**
 * Whole-paper grading use case (transport-independent).
 * Orchestrates concurrent question grading, A06 result validation, summary construction,
 * and independent history / grade-record persistence.
 *
 * Never emits NDJSON or writes HTTP responses: returns a plain outcome for the route:
 * - { status: 'complete', summary, results, persisted, persistError }
 * - { status: 'rejected', reason } — route closes silently for abort/closed or emits NDJSON error for incomplete results
 */
export async function gradePaper({
  items,
  meta = {},
  config,
  signal,
  onProgress = () => {},
  fetcher,
  store,
  isResponseClosed = () => false,
  expectedConfigVersion = '',
  onlyUngraded = false,
  recordGuard,
  runLimited,
  runQuestions = gradePaperQuestions,
} = {}) {
  const folderKey = String(
    meta.folderKey || config?.scanner?.folderPath || '__local__',
  ).trim();
  const sourceFile = typeof meta.sourceFile === 'string' ? meta.sourceFile : '';
  if (onlyUngraded) {
    // Use the record key, not the shortened history label. Recheck under
    // the write lock after grading to protect edits made during the request.
    const fileName = sourceFile.trim();
    if (!fileName || fileName.length > 255) {
      return { status: 'rejected', reason: 'invalid_source' };
    }
    const records = await store.loadGradeRecords(folderKey);
    if (Object.hasOwn(records, fileName)) {
      return { status: 'rejected', reason: 'already_graded' };
    }
    if (signal?.aborted) return { status: 'rejected', reason: 'aborted' };
    if (isResponseClosed()) return { status: 'rejected', reason: 'response_closed' };
  }

  const started = performance.now();
  const results = await runQuestions({
    items,
    config,
    fetcher,
    signal,
    expectedConfigVersion,
    onProgress,
    runLimited,
  });

  const totalMs = Math.round(performance.now() - started);
  const paperCode = normalizePaperCode(meta.paperCode);
  const pageSide = normalizePageSide(meta.pageSide);
  const bundle = buildPaperResultBundle({
    items,
    results,
    meta: {
      id: meta.id || crypto.randomUUID(),
      time: meta.time || new Date().toISOString(),
      sourceFile: sourceFile.slice(0, 180),
      paperCode,
      pageSide,
      templateId: meta.templateId || '',
      templateName: meta.templateName || '未命名试卷',
      totalMs,
    },
  });

  const commitGate = canCommitPaperResult({
    signal,
    responseDestroyed: Boolean(isResponseClosed()),
    bundle,
  });

  if (!commitGate.ok) {
    return { status: 'rejected', reason: commitGate.reason };
  }

  const summary = bundle.summary;
  // A pending human review is valid. Batch failures leave the whole page
  // available for retry. The interactive first pass can keep partial results.
  const failures = bundle.results.filter(hasModelFailure);
  const rejectFailure = () => ({
    status: 'rejected',
    reason: 'model_failed',
    failedQuestions: failures.map((r) => r.question || r.id),
  });
  if (
    failures.length === bundle.results.length ||
    (onlyUngraded && failures.length > 0)
  ) {
    return rejectFailure();
  }

  let persisted = false;
  let persistError = '';
  let recordVersion;
  if (sourceFile) {
    try {
      const saved = await store.upsertGradeRecord(
        folderKey,
        {
          fileName: sourceFile,
          mtimeMs: Number(meta.sourceMtimeMs) || 0,
          ...(meta.pairing ? { pairing: meta.pairing } : {}),
          paperCode,
          pageSide,
          templateId: summary.templateId,
          templateName: summary.templateName,
          totalMs,
          questions: summary.questions.map((q) => ({ ...q, manualScore: null })),
        },
        onlyUngraded
          ? { onlyUngraded, signal }
          : { protectExisting: failures.length > 0, recordGuard, signal },
      );
      persisted = true;
      if (recordGuard && saved) recordVersion = gradeRecordVersion(saved);
    } catch (err) {
      if (err?.code === 'GRADE_RECORD_CHANGED') {
        return { status: 'rejected', reason: 'record_changed' };
      }
      if (signal?.aborted) return { status: 'rejected', reason: 'aborted' };
      // A batch must never ask the browser to retry an unguarded write.
      if (onlyUngraded) {
        return {
          status: 'rejected',
          reason: err?.code === 'ALREADY_GRADED' ? 'already_graded' : 'persist_failed',
        };
      }
      // Do not let the browser retry an unguarded write on a failed regrade.
      if (failures.length) return rejectFailure();
      persistError = err?.message || '评分记录写入失败';
      console.error('[store] upsertGradeRecord failed:', persistError);
    }
  }

  await store.appendHistory(summary).catch((err) => {
    console.error('[store] appendHistory failed:', err?.message || err);
  });

  return {
    status: 'complete',
    summary,
    results: bundle.results,
    persisted,
    persistError,
    ...(recordVersion ? { recordVersion } : {}),
  };
}
