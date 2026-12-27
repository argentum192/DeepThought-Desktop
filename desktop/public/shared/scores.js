// Pure shared score rules for browser and backend (no DOM, no Node imports, no side effects).
// Manual score (including 0) wins over model score; null is unresolved only when done.

// Genuine uncertainty is a valid result. Transport failures can also arrive
// inside a successful model envelope when only a later review stage failed.
export function hasModelFailure(result) {
  return Boolean(!result || result.status === 'error' || result.route === 'error' ||
    result.reviewError || result.carbonError);
}

export function isScoreInRange(value, maxScore) {
  if (value == null) return true; // A pending grade or no manual override.
  const max = Number(maxScore);
  return Number.isFinite(value) && Number.isFinite(max) && max > 0 && value >= 0 && value <= max;
}

export function round1(n) {
  return Math.round(n * 10) / 10;
}

export function effectiveScore({ score, manualScore } = {}) {
  if (Number.isFinite(manualScore)) return manualScore;
  if (Number.isFinite(score)) return score;
  return null;
}

function isExplicitlyDone({ done, status, manualScore }) {
  if (typeof done === 'boolean') return done || Number.isFinite(manualScore);
  if (Number.isFinite(manualScore)) return true;
  if (status) return !['pending', 'queued', 'grading'].includes(status);
  return false;
}

export function scoreTone({ score, manualScore, done, maxScore = 0, status = '' } = {}) {
  const isManual = Number.isFinite(manualScore);
  if (!isExplicitlyDone({ done, status, manualScore })) return 'pending';
  const s = effectiveScore({ score, manualScore });
  if (!Number.isFinite(s)) return 'warn';
  const m = Number(maxScore) || 0;
  if (s >= m) return 'full';
  if (s === 0) return 'zero';
  return 'deduct';
}

function accumulateEntry(acc, { done, maxScore, score, manualScore, status }) {
  const m = Number(maxScore) || 0;
  acc.max += m;
  const isManual = Number.isFinite(manualScore);
  if (isManual) acc.manualCount += 1;
  const s = effectiveScore({ score, manualScore });
  if (done) {
    acc.doneCount += 1;
    if (Number.isFinite(s)) {
      acc.earned += s;
      acc.scoredMax += m;
      if (s >= m) acc.fullCount += 1;
      else if (s === 0) acc.zeroCount += 1;
      else acc.partialCount += 1;
    } else {
      acc.unresolved += 1;
      if (status === 'error') acc.errorCount += 1;
    }
  }
}

function freshAcc() {
  return {
    earned: 0,
    max: 0,
    scoredMax: 0,
    doneCount: 0,
    unresolved: 0,
    fullCount: 0,
    partialCount: 0,
    zeroCount: 0,
    manualCount: 0,
    errorCount: 0,
  };
}

function finishTotals(acc, totalCount) {
  const earnedRounded = round1(acc.earned);
  const maxRounded = round1(acc.max);
  const deducted = Math.max(0, round1(acc.scoredMax - acc.earned));
  const rate = maxRounded > 0 && acc.doneCount === totalCount && acc.unresolved === 0
    ? round1((earnedRounded / maxRounded) * 100) : null;
  return {
    earned: earnedRounded,
    max: maxRounded,
    deducted,
    rate,
    totalCount,
    doneCount: acc.doneCount,
    unresolved: acc.unresolved,
    fullCount: acc.fullCount,
    partialCount: acc.partialCount,
    zeroCount: acc.zeroCount,
    manualCount: acc.manualCount,
    errorCount: acc.errorCount,
  };
}

/** Runtime adapter for ScoreOverlay/session items: [{ state, questionDef, result, manualScore }]. */
export function computeRuntimeTotals(items = []) {
  const list = Array.isArray(items) ? items : [];
  const acc = freshAcc();
  for (const item of list) {
    const isManual = Number.isFinite(item.manualScore);
    const done = item.state === 'done' || isManual;
    accumulateEntry(acc, {
      done,
      maxScore: item.questionDef?.maxScore,
      score: item.result?.score,
      manualScore: item.manualScore,
      status: item.result?.status,
    });
  }
  return finishTotals(acc, list.length);
}

/**
 * Record adapter for persisted question entries (or { questions }).
 * Explicit `done:false` or status pending/queued/grading is never counted as unresolved.
 */
export function computeRecordTotals(recordOrQuestions = [], { defaultDone = true } = {}) {
  const qs = Array.isArray(recordOrQuestions)
    ? recordOrQuestions
    : Array.isArray(recordOrQuestions?.questions)
      ? recordOrQuestions.questions
      : [];
  const acc = freshAcc();
  for (const q of qs) {
    const done =
      typeof q?.done === 'boolean'
        ? q.done
        : q?.status && ['pending', 'queued', 'grading'].includes(q.status)
          ? false
          : defaultDone;
    accumulateEntry(acc, {
      done,
      maxScore: q?.maxScore,
      score: q?.score,
      manualScore: q?.manualScore,
      status: q?.status,
    });
  }
  const full = finishTotals(acc, qs.length);
  // Keep the historical record-totals shape (11 keys) used by queue/cache callers.
  return {
    earned: full.earned,
    max: full.max,
    rate: full.rate,
    totalCount: full.totalCount,
    doneCount: full.doneCount,
    unresolved: full.unresolved,
    fullCount: full.fullCount,
    partialCount: full.partialCount,
    zeroCount: full.zeroCount,
    manualCount: full.manualCount,
  };
}
