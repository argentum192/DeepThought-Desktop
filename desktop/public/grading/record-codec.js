// Pure conversions between in-memory grading snapshots and persisted grade records.
// Never serializes crop images, data URLs or API keys into persisted records.

export function buildGradeRecordFromOverlay(snapshot = {}) {
  const fileName = snapshot.fileName ?? snapshot.activeFileName;
  const sourceKind = snapshot.sourceKind ?? snapshot.activeSourceKind;
  const items = Array.isArray(snapshot.items) ? snapshot.items : [];
  if (!fileName || sourceKind === 'none' || !items.length) return null;

  const template = snapshot.template || null;
  const paperMeta = snapshot.paperMeta || {};
  const mtimeMs = snapshot.mtimeMs ?? snapshot.activeFileMtime ?? 0;

  return {
    fileName,
    mtimeMs: mtimeMs || 0,
    pageSide: snapshot.pageSide || '',
    templateId: template?.id || snapshot.matchedTemplateId || '',
    templateName: template?.name || paperMeta?.templateName || 'AI 自动切分试卷',
    totalMs: paperMeta?.totalMs || null,
    questions: items.map((item) => ({
      id: item.id,
      question: item.questionDef.question,
      title: item.questionDef.title || '',
      maxScore: Number(item.questionDef.maxScore) || 0,
      scoreStep: Number(item.questionDef.scoreStep || 1),
      box: item.box ? { ...item.box } : item.questionDef?.box ? { ...item.questionDef.box } : null,
      score: Number.isFinite(item.result?.score) ? item.result.score : null,
      manualScore: Number.isFinite(item.manualScore) ? item.manualScore : null,
      status:
        item.result?.status || (Number.isFinite(item.manualScore) ? 'manual' : 'needs_review'),
      shortReason: item.result?.shortReason || '',
      fullReason: item.result?.fullReason || '',
      transcription: item.result?.transcription || '',
      route: item.result?.route || '',
      pointSummary: item.result?.pointComparison?.summary || '',
    })),
  };
}

// Reserve every exact match before allowing a legacy or renamed question to
// claim a same-numbered template item. Each template question is used once.
export function matchTemplateQuestions(questions, templateQuestions, { byPosition = false } = {}) {
  const label = (q) => String(q.question ?? '').replace(/\s/g, '');
  const unused = new Set(templateQuestions);
  const matches = questions.map((q) => {
    const exact = q.id && templateQuestions.find((t) => unused.has(t) && t.id === q.id);
    if (exact) unused.delete(exact);
    return exact || null;
  });
  for (const [index, q] of questions.entries()) {
    if (matches[index]) continue;
    const next = templateQuestions.find((t) => unused.has(t) && label(t) === label(q));
    if (next) unused.delete(next);
    matches[index] = next;
  }
  // A layout model can rename a question. Positional fallback is safe only
  // after all stable ids and matching labels have claimed their own slots.
  if (byPosition) {
    for (const [i, item] of templateQuestions.entries()) {
      if (i < matches.length && !matches[i] && unused.delete(item)) matches[i] = item;
    }
  }
  return matches;
}

/**
 * Pure data preparation for restoring a cached or persisted grading snapshot.
 * `cropImage(canvas, box, { padding, maxSide })` is injected by the caller.
 */
export function buildRestorePlan(
  cached,
  { templates = [], paperCanvas = null, cropPadding = 0.012, cropImage = null } = {},
) {
  if (!cached) {
    return { questions: [], items: [], resultsById: {}, manualScoresById: {} };
  }
  const questions = [];
  const items = [];
  let resultsById = {};
  let manualScoresById = {};

  if (cached.fromPersistedRecord && cached.record) {
    const rec = cached.record;
    const tpl = (templates || []).find((t) => t.id === rec.templateId) || null;
    const padding = Number(cropPadding ?? 0.012);
    const matches = matchTemplateQuestions(rec.questions || [], tpl?.questions || []);
    for (const [idx, q] of (rec.questions || []).entries()) {
      const tplQ = matches[idx];
      const id = q.id || tplQ?.id || 'legacy-' + (idx + 1);
      const box = q.box || tplQ?.box || { x: 0.05, y: Math.min(0.85, idx * 0.1), w: 0.9, h: 0.1 };
      const qDef = {
        id,
        question: q.question,
        title: q.title || tplQ?.title || '',
        maxScore: Number(q.maxScore) || Number(tplQ?.maxScore) || 1,
        scoreStep: Number(q.scoreStep || tplQ?.scoreStep || 1),
        taskPackId: tplQ?.taskPackId || '',
        rubric: tplQ?.rubric || '',
        scoringPoints: tplQ?.scoringPoints || [],
        box,
      };
      questions.push(qDef);
      items.push({
        questionDef: qDef,
        image:
          paperCanvas && typeof cropImage === 'function'
            ? cropImage(paperCanvas, qDef.box, { padding, maxSide: 1600 })
            : '',
      });
      resultsById[id] = {
        id,
        question: q.question,
        title: q.title || '',
        maxScore: q.maxScore,
        scoreStep: q.scoreStep || 1,
        score: q.score,
        status: q.status || (Number.isFinite(q.score) ? 'scored' : 'needs_review'),
        shortReason: q.shortReason || '',
        fullReason: q.fullReason || '',
        transcription: q.transcription || '',
        route: q.route || 'decision',
        resolution: q.fullReason || q.shortReason || '已载入历史评分记录',
      };
      if (Number.isFinite(q.manualScore)) manualScoresById[id] = q.manualScore;
    }
  } else {
    for (const q of cached.questions || []) {
      questions.push({ ...q, box: q.box ? { ...q.box } : q.box });
    }
    for (const item of cached.items || []) items.push(item);
    resultsById = cached.resultsById || {};
    manualScoresById = cached.manualScoresById || {};
  }

  return { questions, items, resultsById, manualScoresById };
}
