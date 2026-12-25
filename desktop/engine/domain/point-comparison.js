// The rubric and score classes still apply when a run asks only for the total.
export function assessmentTask(task, settings) {
  return settings.pointComparisonEnabled === false ? { ...task, scoringPoints: [] } : task;
}

// Evaluate per-point marks and detect internal contradictions against dependencies or total score.
export function evaluatePointMarks(points = [], raw, score) {
  if (!points.length || !raw || typeof raw !== 'object')
    return { marks: null, conflict: false, reason: '' };
  const marks = Object.fromEntries(
    points.map(({ id }) => [id, ['earned', 'missed'].includes(raw[id]) ? raw[id] : 'unknown']),
  );
  let earnedPts = 0;
  let unknownPts = 0;
  for (const point of points) {
    const weight = Number.isFinite(point.points) ? point.points : 1;
    if (marks[point.id] === 'earned') earnedPts += weight;
    else if (marks[point.id] === 'unknown') unknownPts += weight;
  }
  const brokenDependency = points.some(
    ({ id, requires }) => marks[id] === 'earned' && requires && marks[requires] === 'missed',
  );
  const scoreMismatch =
    Number.isFinite(score) && (earnedPts > score + 1e-6 || earnedPts + unknownPts < score - 1e-6);
  if (brokenDependency || scoreMismatch) {
    return {
      marks: null,
      conflict: true,
      reason: brokenDependency ? '得分点前置依赖矛盾' : '得分点合计与总分不一致',
    };
  }
  return { marks, conflict: false, reason: '' };
}

// A missing vote stays unknown. Never reconstruct individual marks from a total.
export function readPointMarks(points = [], raw, score) {
  return evaluatePointMarks(points, raw, score).marks;
}

export function comparePoints(points, decision, review) {
  const rows = points.map(({ id, label }) => {
    const first = decision?.pointMarks?.[id] || 'unknown';
    const second = review?.pointMarks?.[id] || 'unknown';
    const status = [first, second].includes('unknown')
      ? 'unknown'
      : first === second
        ? first
        : 'disputed';
    return { id, label, first, second, status };
  });
  const groups = [
    ['earned', '双方认可'],
    ['disputed', '分歧在'],
    ['missed', '双方均未给分'],
    ['unknown', '明细不足，需核对'],
  ];
  const summary = groups
    .flatMap(([status, prefix]) => {
      const labels = rows.filter((row) => row.status === status).map((row) => row.label);
      return labels.length ? [prefix + labels.join('、')] : [];
    })
    .join('。');
  return { rows, summary };
}
