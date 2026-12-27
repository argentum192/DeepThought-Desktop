import { scanOrder, scanPairing, singleScanSide } from '../../public/scan-order.js';
import { effectiveScore, isScoreInRange, round1 } from '../../public/shared/scores.js';
import { naturalNameCompare } from '../folder-service.mjs';

const SIDE_ORDER = { front: 0, single: 1, auto: 2, back: 3, '': 4 };

export function normalizePageSide(raw, fallback = '') {
  const s = String(raw || '')
    .trim()
    .toLowerCase();
  if (s === 'front' || s === '正面') return 'front';
  if (s === 'back' || s === '背面') return 'back';
  if (s === 'single' || s === '单面') return 'single';
  return fallback;
}

export function formatSideLabel(side) {
  if (side === 'front') return '正面';
  if (side === 'back') return '背面';
  if (side === 'single') return '单面';
  return '未定';
}

function makeQuestionColumnMeta(side, q, sideHasCollision, occurrence) {
  const qNum = String(q.question || '').trim() || '未命名';
  const maxScore = Number(q.maxScore) || 0;
  const sidePrefix = side === 'front' ? '正' : side === 'back' ? '背' : '';
  const key = occurrence === 1 ? `${side}:${qNum}` : `${side}#${occurrence}:${qNum}`;
  const prefix = sideHasCollision && sidePrefix ? `${sidePrefix}-` : '';
  const labelBase = prefix + qNum + (occurrence > 1 ? `（第${occurrence}项）` : '');
  const header = maxScore > 0 ? `${labelBase} (${round1(maxScore)}分)` : labelBase;
  return {
    key,
    qNum,
    side: side || '',
    label: labelBase,
    header,
    maxScore: round1(maxScore),
  };
}

function pairingChange(record, current) {
  const old = record.pairing;
  const side = old?.side || normalizePageSide(record.pageSide);
  if ((side === 'front' || side === 'back') && side !== current.side) {
    return `${formatSideLabel(side)}变为${formatSideLabel(current.side)}`;
  }
  if (!old) return '';
  if (old.single !== current.single) return '单面与双面模式发生变化';
  // An odd trailing sheet can acquire its missing side as scanning continues.
  if (old.partner && old.partner !== current.partner) {
    return `配对页从「${old.partner}」变为「${current.partner || '缺面'}」`;
  }
  if (old.partnerMtimeMs && current.partnerMtimeMs && old.partnerMtimeMs !== current.partnerMtimeMs) {
    return `配对页「${current.partner}」已更新`;
  }
  return '';
}

export function buildMergedScoreReport({
  files = [],
  firstSide = 'front',
  gradeRecords = {},
  templates = [],
  frontTemplateId = '',
  backTemplateId = '',
  allowPairingChange = false,
} = {}) {
  const templatesById = new Map((templates || []).map((t) => [t.id, t]));
  const single = singleScanSide(firstSide);
  const isPairedMode = !single;
  const pagesPerPaper = single ? 1 : 2;
  const changes = [];
  const pages = scanOrder(files, firstSide).map((file, i, ordered) => {
    const fileName = file.name;
    const saved = gradeRecords[fileName];
    const rec = saved && (!file.mtimeMs || !saved.mtimeMs || file.mtimeMs === saved.mtimeMs) ? saved : null;
    const paperCode = String(file.paperNumber).padStart(3, '0');
    const side = file.side;
    const templateId = rec?.templateId || (side === 'front' ? frontTemplateId : backTemplateId);
    const tpl = templatesById.get(templateId);
    const templateName = rec?.templateName || tpl?.name || '';

    const questions = Array.isArray(rec?.questions) ? rec.questions : [];
    if (questions.length && !allowPairingChange) {
      const current = scanPairing(ordered, i);
      const reason = pairingChange(rec, current);
      if (reason) changes.push({ fileName, reason, current });
    }
    let earned = 0;
    let maxTotal = 0;
    let unresolved = 0;
    let manualCount = 0;
    const unresolvedList = [];

    for (const q of questions) {
      const m = Number(q.maxScore) || 0;
      maxTotal += m;
      if (Number.isFinite(q.manualScore)) manualCount++;
      const eff = effectiveScore(q);
      if (!isScoreInRange(eff, m)) {
        throw Object.assign(new Error(`「${fileName}」第 ${q.question || '?'} 题的历史成绩超出 0 至 ${m} 分，请先修正再导出。`), {
          code: 'INVALID_SCORE', statusCode: 409,
        });
      }
      if (Number.isFinite(eff)) {
        earned += eff;
      } else {
        unresolved++;
        unresolvedList.push(String(q.question || '').trim() || '?');
      }
    }

    const graded = questions.length > 0;
    return {
      fileName,
      paperCode,
      side,
      sideLabel: formatSideLabel(side),
      sideSource: 'sequence',
      templateId,
      templateName,
      graded,
      earned: questions.length > unresolved ? round1(earned) : null,
      maxTotal: graded
        ? round1(maxTotal)
        : tpl
          ? round1(tpl.questions.reduce((s, q) => s + (Number(q.maxScore) || 0), 0))
          : 0,
      unresolved,
      unresolvedList,
      manualCount,
      questions,
      updatedAt: rec?.updatedAt || '',
    };
  });

  if (changes.length) {
    throw Object.assign(new Error('扫描配对已变化，请先核对受影响的试卷'), {
      code: 'PAIRING_CHANGED', statusCode: 409, changes,
    });
  }

  // Determine canonical ordered question columns:
  // 1) Front template questions (if configured), then Back template questions (if configured)
  // 2) Any additional graded questions observed in records
  const rawCols = [];
  const groups = new Map();
  const pageColumns = new Map();
  const qNumSides = new Map(); // qNum -> Set(side)

  // Match repeated labels by stable question id first. For legacy records
  // without matching ids, assign each occurrence its own unused column.
  const registerQuestions = (side, questions) => {
    const used = new Set();
    const slots = questions.map((q) => {
      const qNum = String(q.question || '').trim() || '未命名';
      const key = `${side}:${qNum}`;
      if (!qNumSides.has(qNum)) qNumSides.set(qNum, new Set());
      qNumSides.get(qNum).add(side);
      if (!groups.has(key)) groups.set(key, []);
      const group = groups.get(key);
      const maxScore = Number(q.maxScore) || 0;
      const exact = group.find((c) => q.id && c.id === q.id && c.maxScore === maxScore && !used.has(c));
      if (exact) used.add(exact);
      return { q, qNum, maxScore, group, exact };
    });
    // Reserve every exact match before an older question can claim its column.
    return slots.map(({ q, qNum, maxScore, group, exact }) => {
      if (exact) return exact;
      let col = group.find((c) => !used.has(c) && c.maxScore === maxScore);
      if (!col) {
        col = { side, id: q.id, question: qNum, maxScore, occurrence: group.length + 1 };
        group.push(col);
        rawCols.push(col);
      }
      used.add(col);
      return col;
    });
  };

  const frontTpl = frontTemplateId ? templatesById.get(frontTemplateId) : null;
  const backTpl = backTemplateId ? templatesById.get(backTemplateId) : null;
  if (frontTpl && single !== 'back') {
    registerQuestions('front', frontTpl.questions || []);
  }
  if (backTpl && single !== 'front') {
    registerQuestions('back', backTpl.questions || []);
  }

  // Also include graded questions not covered by front/back templates (sorted front -> single -> back, then natural qNum)
  const extraPages = [...pages].sort((a, b) => {
    const sa = SIDE_ORDER[a.side] ?? 4;
    const sb = SIDE_ORDER[b.side] ?? 4;
    if (sa !== sb) return sa - sb;
    return naturalNameCompare(a.fileName, b.fileName);
  });
  for (const p of extraPages) {
    pageColumns.set(p, registerQuestions(p.side, p.questions));
  }

  const columns = rawCols.map((c) => {
    const sidesForNum = qNumSides.get(c.question);
    const hasCollision = Boolean(sidesForNum && sidesForNum.size > 1);
    c.meta = makeQuestionColumnMeta(c.side, c, hasCollision, c.occurrence);
    return c.meta;
  });

  const buildPaperRow = (memberPages) => {
    const paperCode = memberPages[0].paperCode;
    const frontPage = memberPages.find(p => p.side === 'front');
    const backPage = memberPages.find(p => p.side === 'back');
    const hasFront = Boolean(frontPage);
    const hasBack = Boolean(backPage);
    const completeness = single ? '单面' : hasFront && hasBack ? '正反齐全' : hasFront ? '仅正面(缺背)' : '仅背面(缺正)';
    const questionScores = {};
    const unresolvedQuestions = [];
    let totalScore = 0;
    let maxTotal = 0;
    let gradedPageCount = 0;

    for (const p of memberPages) {
      if (p.graded) gradedPageCount++;
      for (const [i, q] of p.questions.entries()) {
        const col = pageColumns.get(p)[i].meta;
        const eff = effectiveScore(q);
        const m = Number(q.maxScore) || 0;
        maxTotal += m;
        if (Number.isFinite(eff)) {
          totalScore += eff;
        } else {
          unresolvedQuestions.push(col.label);
        }
        questionScores[col.key] = {
          score: eff,
          maxScore: round1(m),
          status: q.status || (Number.isFinite(eff) ? 'scored' : 'needs_review'),
          manual: Number.isFinite(q.manualScore),
        };
      }
    }

    let gradingStatus = '未评';
    if (gradedPageCount === 0) {
      gradingStatus = '未评';
    } else if (unresolvedQuestions.length > 0) {
      gradingStatus = `待核(${unresolvedQuestions.length}题)`;
    } else if (gradedPageCount < pagesPerPaper) {
      gradingStatus = '部分已评';
    } else {
      gradingStatus = '已完成';
    }

    const totalRounded = memberPages.some((p) => Number.isFinite(p.earned)) ? round1(totalScore) : null;
    const maxRounded = round1(maxTotal);
    const scoreRate =
      gradingStatus === '已完成' && totalRounded !== null && maxRounded > 0
        ? Math.round((totalRounded / maxRounded) * 1000) / 10
        : null;

    return {
      paperCode,
      displayCode: paperCode,
      hasFront, hasBack,
      completeness,
      gradingStatus,
      frontScore: frontPage?.graded ? frontPage.earned : null,
      frontMax: frontPage?.maxTotal || 0,
      backScore: backPage?.graded ? backPage.earned : null,
      backMax: backPage?.maxTotal || 0,
      totalScore: totalRounded,
      maxTotal: maxRounded,
      scoreRate,
      unresolvedQuestions,
      questionScores,
      frontFile: frontPage?.fileName || '',
      backFile: backPage?.fileName || '',
      otherFiles: [],
      pageCount: memberPages.length,
      gradedPageCount,
    };
  };

  const papers = [];
  for (let i = 0; i < pages.length; i += pagesPerPaper) {
    papers.push(buildPaperRow(pages.slice(i, i + pagesPerPaper)));
  }

  // Keep progress distinct from final results, including per-question averages.
  const scoredPapers = papers.filter((p) => p.gradingStatus === '已完成');
  const totals = scoredPapers.map((p) => p.totalScore);
  const avgTotal = totals.length ? round1(totals.reduce((s, v) => s + v, 0) / totals.length) : null;
  const maxEarned = totals.length ? Math.max(...totals) : null;
  const minEarned = totals.length ? Math.min(...totals) : null;
  const rates = scoredPapers.map((p) => p.scoreRate).filter((r) => Number.isFinite(r));
  const avgRate = rates.length ? round1(rates.reduce((s, v) => s + v, 0) / rates.length) : null;

  const questionAverages = {};
  for (const col of columns) {
    let sum = 0;
    let cnt = 0;
    for (const p of scoredPapers) {
      const cell = p.questionScores[col.key];
      if (cell && Number.isFinite(cell.score)) {
        sum += cell.score;
        cnt++;
      }
    }
    questionAverages[col.key] = {
      avg: cnt > 0 ? Math.round((sum / cnt) * 100) / 100 : null,
      maxScore: col.maxScore,
      count: cnt,
    };
  }

  const hasFrontBackSplit = isPairedMode;

  return {
    generatedAt: new Date().toISOString(),
    isPairedMode,
    hasFrontBackSplit,
    columns,
    papers,
    pages,
    stats: {
      totalFiles: pages.length,
      totalPapers: papers.length,
      completePapers: papers.filter((p) => p.pageCount === pagesPerPaper).length,
      gradedPapers: papers.filter((p) => p.gradedPageCount > 0).length,
      fullGradedPapers: scoredPapers.length,
      pendingPapers: papers.filter((p) => p.unresolvedQuestions.length > 0).length,
      partialPapers: papers.filter((p) => p.gradingStatus === '部分已评').length,
      unrecognizedCount: 0,
      needsReviewCodeCount: 0,
      avgTotal,
      maxEarned,
      minEarned,
      avgRate,
      questionAverages,
    },
  };
}
