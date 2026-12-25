// Pure paper-result completeness validation and summary construction.
// Ensures boxes pair by original input index and rejects partial/sparse/misaligned results.

export function validatePaperResults({ items, results } = {}) {
  if (!Array.isArray(items) || items.length === 0) {
    return { ok: false, reason: 'invalid_items' };
  }
  if (!Array.isArray(results) || results.length !== items.length) {
    return {
      ok: false,
      reason: 'length_mismatch',
      expectedLength: items.length,
      actualLength: Array.isArray(results) ? results.length : -1,
    };
  }

  const orderedResults = new Array(items.length);
  const missingIndices = [];
  for (let i = 0; i < items.length; i += 1) {
    // Explicit index loop + hasOwnProperty check (Array.every/filter skip holes in sparse arrays!)
    if (!Object.prototype.hasOwnProperty.call(results, i) || !results[i] || typeof results[i] !== 'object') {
      missingIndices.push(i);
      continue;
    }
    const slot = results[i];
    const expectedId = items[i]?.questionDef?.id;
    if (expectedId !== undefined && expectedId !== null && String(expectedId) !== '') {
      if (String(slot.id ?? '') !== String(expectedId)) {
        return {
          ok: false,
          reason: 'question_id_mismatch',
          index: i,
          expectedId: String(expectedId),
          actualId: String(slot.id ?? ''),
        };
      }
    } else if (slot.id === undefined || slot.id === null || slot.id === '') {
      return { ok: false, reason: 'missing_question_id', index: i };
    }
    orderedResults[i] = slot;
  }

  if (missingIndices.length > 0) {
    return { ok: false, reason: 'missing_slot', missingIndices };
  }
  return { ok: true, orderedResults };
}

export function buildPaperResultBundle({ items, results, meta = {} } = {}) {
  const validation = validatePaperResults({ items, results });
  if (!validation.ok) return { ...validation, summary: null, results: [] };

  const ordered = validation.orderedResults;
  const totalScore = ordered.reduce((sum, r) => sum + (Number.isFinite(r.score) ? r.score : 0), 0);
  const maxTotal = ordered.reduce((sum, r) => sum + (Number(r.maxScore) || 0), 0);
  const unresolvedCount = ordered.filter((r) => !Number.isFinite(r.score)).length;

  const summary = {
    id: meta.id || '',
    time: meta.time || '',
    sourceFile: meta.sourceFile || '',
    paperCode: meta.paperCode || '',
    pageSide: meta.pageSide || '',
    templateId: meta.templateId || '',
    templateName: meta.templateName || '未命名试卷',
    totalScore: Math.round(totalScore * 10) / 10,
    maxTotal: Math.round(maxTotal * 10) / 10,
    unresolvedCount,
    totalMs: meta.totalMs || 0,
    questions: ordered.map((r, idx) => ({
      id: r.id,
      question: r.question,
      title: r.title || '',
      score: r.score,
      maxScore: r.maxScore,
      scoreStep: r.scoreStep || 1,
      box: items[idx]?.questionDef?.box || null,
      status: r.status,
      shortReason: r.shortReason,
      fullReason: r.fullReason || '',
      transcription: r.transcription || '',
      pointSummary: r.pointComparison?.summary || '',
      route: r.route,
    })),
  };

  return { ok: true, summary, results: ordered };
}

export function canCommitPaperResult({ signal, responseDestroyed, bundle } = {}) {
  if (signal?.aborted) return { ok: false, reason: 'aborted' };
  if (responseDestroyed) return { ok: false, reason: 'response_closed' };
  if (!bundle?.ok) return { ok: false, reason: bundle?.reason || 'incomplete_results' };
  return { ok: true };
}
