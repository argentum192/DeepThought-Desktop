// Single-writer in-memory grading session for current paper rows, results and manual scores.
// Pure data module: never calls persistence or UI callbacks by itself; renders are orchestrated by the caller.

import { effectiveScore as sharedEffectiveScore, computeRuntimeTotals, isScoreInRange } from '../shared/scores.js';

function toRow(it) {
  return {
    id: it.questionDef.id,
    questionDef: it.questionDef,
    box: it.questionDef.box,
    cropPng: it.image,
    state: 'queued',
    activeStage: 'queued',
    stageText: '等待判分…',
    result: null,
    manualScore: null,
  };
}

export function createGradingSession() {
  let sourceItems = []; // [{ questionDef, image }]
  let rows = []; // ScoreOverlay-compatible row objects
  let commitState = 'idle';
  let activeRun = null;

  function begin(items = []) {
    sourceItems = Array.isArray(items) ? items.slice() : [];
    rows = sourceItems.map(toRow);
    commitState = 'idle';
    return rows;
  }

  function setQuestions(items = []) {
    return begin(items);
  }

  function applyEvent(ev) {
    if (!ev) return false;
    if (ev.type === 'question_start') return updateStage(ev.id, '快判中…', 'decision');
    if (ev.type === 'question_stage') return updateStage(ev.id, ev.message || '判分中…', ev.stage || 'decision');
    if (ev.type === 'question_done') return ev.result ? setResult(ev.result.id, ev.result) : false;
    if (ev.type === 'error') {
      commitState = 'error';
      return true;
    }
    return false;
  }

  function setCommitState(status) {
    commitState = String(status || 'idle');
  }

  function setActiveRun(runInfo) {
    activeRun = runInfo ? { ...runInfo } : null;
  }

  function updateStage(id, stageText, stage = 'decision') {
    const item = rows.find((x) => x.id === id);
    if (!item) return false;
    item.state = 'grading';
    item.activeStage = stage || item.activeStage || 'decision';
    item.stageText = stageText || '判分中…';
    return true;
  }

  function setResult(id, result) {
    const item = rows.find((x) => x.id === id);
    if (!item) return false;
    item.state = 'done';
    item.activeStage = 'done';
    item.result = result;
    return true;
  }

  function override(id, score) {
    const item = rows.find((x) => x.id === id);
    if (!item || !isScoreInRange(score, item.questionDef.maxScore)) return false;
    item.manualScore = Number.isFinite(score) ? score : null;
    return true;
  }

  function setManualScore(id, score) {
    return override(id, score);
  }

  function clearManualScore(id) {
    const item = rows.find((x) => x.id === id);
    if (!item) return false;
    item.manualScore = null;
    return true;
  }

  /** Batch restore: applies all results and manual scores atomically in memory (no callbacks/renders). */
  function restore({ items = [], resultsById = {}, manualScoresById = {} } = {}) {
    sourceItems = Array.isArray(items) ? items.slice() : [];
    rows = sourceItems.map(toRow);
    for (const row of rows) {
      if (Object.prototype.hasOwnProperty.call(resultsById || {}, row.id)) {
        row.state = 'done';
        row.activeStage = 'done';
        row.result = resultsById[row.id];
      }
      if (Number.isFinite(manualScoresById?.[row.id])) {
        row.manualScore = manualScoresById[row.id];
      }
    }
    return rows;
  }

  function effectiveScore(item) {
    return sharedEffectiveScore({ score: item?.result?.score, manualScore: item?.manualScore });
  }

  return {
    begin,
    applyEvent,
    override,
    setCommitState,
    getCommitState: () => commitState,
    setActiveRun,
    getActiveRun: () => activeRun,
    setQuestions,
    updateStage,
    setResult,
    setManualScore,
    clearManualScore,
    restore,
    effectiveScore,
    computeTotals: () => computeRuntimeTotals(rows),
    getRows: () => rows,
    getSourceItems: () => sourceItems,
    getQuestions: () => rows.map((r) => r.questionDef),
    findRow: (id) => rows.find((x) => x.id === id) || null,
    snapshot: () => structuredClone({ questions: rows.map((r) => r.questionDef), sourceItems, rows, commitState, activeRun }),
  };
}
