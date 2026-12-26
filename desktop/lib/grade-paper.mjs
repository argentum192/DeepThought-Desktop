import crypto from 'node:crypto';
import { gradePaperQuestions } from './grading-service.mjs';
import { normalizePageSide } from './score-export.mjs';
import {
  buildPaperResultBundle,
  canCommitPaperResult,
} from './paper-result.mjs';
import { normalizePaperCode } from '../public/shared/paper-meta.js';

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
  runQuestions = gradePaperQuestions,
} = {}) {
  const started = performance.now();
  const results = await runQuestions({
    items,
    config,
    fetcher,
    signal,
    expectedConfigVersion,
    onProgress,
  });

  const totalMs = Math.round(performance.now() - started);
  const paperCode = normalizePaperCode(meta.paperCode);
  const pageSide = normalizePageSide(meta.pageSide);
  const sourceFile =
    typeof meta.sourceFile === 'string' ? meta.sourceFile.slice(0, 180) : '';
  const folderKey = String(
    meta.folderKey || config?.scanner?.folderPath || '__local__',
  ).trim();

  const bundle = buildPaperResultBundle({
    items,
    results,
    meta: {
      id: meta.id || crypto.randomUUID(),
      time: meta.time || new Date().toISOString(),
      sourceFile,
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
  // A legitimate human review is not an upstream request failure. Preserve
  // partial first passes, but never replace a committed paper with one.
  const failures = bundle.results.filter(
    (r) => r.status === 'error' || r.route === 'error' || r.reviewError || r.carbonError,
  );
  const rejectFailure = () => ({
    status: 'rejected',
    reason: 'model_failed',
    failedQuestions: failures.map((r) => r.question || r.id),
  });
  if (failures.length === bundle.results.length) return rejectFailure();

  let persisted = false;
  let persistError = '';
  if (sourceFile) {
    try {
      await store.upsertGradeRecord(
        folderKey,
        {
          fileName: meta.sourceFile,
          mtimeMs: Number(meta.sourceMtimeMs) || 0,
          ...(meta.pairing ? { pairing: meta.pairing } : {}),
          paperCode,
          pageSide,
          templateId: summary.templateId,
          templateName: summary.templateName,
          totalMs,
          questions: summary.questions.map((q) => ({ ...q, manualScore: null })),
        },
        { protectExisting: failures.length > 0 },
      );
      persisted = true;
    } catch (err) {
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
  };
}
