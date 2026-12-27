import crypto from 'node:crypto';
import { buildScoreLevels } from '../task-factory.mjs';
import { isScoreInRange } from '../../public/shared/scores.js';
import {
  clampCodeRegion,
  normalizePaperCode,
  sanitizeLayoutFingerprint,
} from '../../public/shared/paper-meta.js';

export const VALID_DETAIL_FILTERS = ['all', 'attention', 'unresolved'];
export const VALID_ROTATIONS = [0, 90, 180, 270];
export const VALID_PAGE_SIDES = ['auto', 'front', 'back', 'single'];
export const VALID_AUTO_MATCH_MODES = ['pair', 'all'];
export const VALID_QUEUE_VIEWS = ['grouped', 'flat'];

export function normalizeRotation(val, fallback = 0) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  const snapped = (((Math.round(n / 90) * 90) % 360) + 360) % 360;
  return VALID_ROTATIONS.includes(snapped) ? snapped : fallback;
}

export function sanitizeTemplate(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('模板数据无效');
  const name = String(raw.name || '').trim();
  if (!name || name.length > 80) throw new Error('模板名称不能为空且不超过 80 字');
  const questions = Array.isArray(raw.questions) ? raw.questions : [];
  const normalized = questions.map((q, idx) => {
    const question = String(q.question || `${idx + 1}`)
      .trim()
      .slice(0, 40);
    const maxScore = Number(q.maxScore);
    if (!Number.isFinite(maxScore) || maxScore <= 0 || maxScore > 50) {
      throw new Error(`第 ${question} 题满分无效`);
    }
    const scoreStep = Number(q.scoreStep ?? 1);
    try {
      if (!Number.isFinite(scoreStep) || scoreStep <= 0) throw new Error('分值步长无效');
      buildScoreLevels(maxScore, scoreStep);
    } catch (err) {
      throw Object.assign(new Error(`第 ${question} 题：${err.message}`), { statusCode: 400 });
    }
    const box = q.box || {};
    const x = Math.max(0, Math.min(0.98, Number(box.x) || 0));
    const y = Math.max(0, Math.min(0.98, Number(box.y) || 0));
    const w = Math.max(0.02, Math.min(1 - x, Number(box.w) || 0.2));
    const h = Math.max(0.02, Math.min(1 - y, Number(box.h) || 0.1));
    return {
      id: String(q.id || crypto.randomUUID()),
      question,
      title: String(q.title || '')
        .trim()
        .slice(0, 80),
      maxScore,
      scoreStep,
      taskPackId: String(q.taskPackId || ''),
      box: { x, y, w, h },
      rubric: String(q.rubric || '').trim(),
      scoringPoints: Array.isArray(q.scoringPoints)
        ? q.scoringPoints
            .filter((p) => p && String(p.label || '').trim())
            .map((p, i) => ({
              id: String(p.id || `p_${i + 1}`).trim(),
              label: String(p.label).trim().slice(0, 40),
              instruction: String(p.instruction || '').trim(),
              ...(p.requires ? { requires: String(p.requires) } : {}),
            }))
        : [],
    };
  });

  const pageSide = VALID_PAGE_SIDES.includes(raw.pageSide) ? raw.pageSide : 'auto';
  const codeRegion =
    raw.codeRegion && typeof raw.codeRegion === 'object' ? clampCodeRegion(raw.codeRegion) : null;
  const layoutFingerprint = sanitizeLayoutFingerprint(raw.layoutFingerprint);

  return {
    id: String(raw.id || `tpl-${crypto.randomUUID().slice(0, 8)}`),
    name,
    description: String(raw.description || '')
      .trim()
      .slice(0, 240),
    pageSide,
    codeRegion,
    layoutFingerprint,
    aspectRatio:
      Number.isFinite(Number(raw.aspectRatio)) &&
      Number(raw.aspectRatio) > 0.2 &&
      Number(raw.aspectRatio) < 4
        ? Number(raw.aspectRatio)
        : 0.707,
    updatedAt: new Date().toISOString(),
    questions: normalized,
  };
}

export function normalizeFolderKey(folderKey) {
  const raw = String(folderKey || '').trim();
  if (!raw) return '__local__';
  return raw.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
}

export function sanitizeScanIndexEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const fileName = String(raw.fileName || raw.name || '')
    .trim()
    .slice(0, 240);
  if (!fileName) return null;
  const sideRaw = String(raw.matchedSide || '')
    .trim()
    .toLowerCase();
  const matchedSide = ['front', 'back', 'single'].includes(sideRaw) ? sideRaw : '';
  const sideSource = ['local', 'ai', 'manual'].includes(raw.sideSource) ? raw.sideSource : '';
  const codeBox =
    raw.codeBox && typeof raw.codeBox === 'object'
      ? {
          x: Math.max(0, Math.min(1, Number(raw.codeBox.x) || 0)),
          y: Math.max(0, Math.min(1, Number(raw.codeBox.y) || 0)),
          w: Math.max(0, Math.min(1, Number(raw.codeBox.w) || 0)),
          h: Math.max(0, Math.min(1, Number(raw.codeBox.h) || 0)),
        }
      : null;

  return {
    fileName,
    size: Number.isFinite(Number(raw.size)) ? Math.max(0, Math.round(Number(raw.size))) : 0,
    mtimeMs: Number.isFinite(Number(raw.mtimeMs))
      ? Math.max(0, Math.round(Number(raw.mtimeMs)))
      : 0,
    rotation: normalizeRotation(raw.rotation, 0),
    paperCode: normalizePaperCode(raw.paperCode),
    codeConfidence: Number.isFinite(Number(raw.codeConfidence))
      ? Math.max(0, Math.min(1, Math.round(Number(raw.codeConfidence) * 1000) / 1000))
      : 0,
    codeMinScore: Number.isFinite(Number(raw.codeMinScore))
      ? Math.max(0, Math.min(1, Math.round(Number(raw.codeMinScore) * 1000) / 1000))
      : 0,
    codeNeedsReview: Boolean(raw.codeNeedsReview),
    codeBox,
    codeManual: Boolean(raw.codeManual),
    matchedTemplateId: String(raw.matchedTemplateId || '')
      .trim()
      .slice(0, 80),
    matchedTemplateName: String(raw.matchedTemplateName || '')
      .trim()
      .slice(0, 80),
    matchedSide,
    sideConfidence: Number.isFinite(Number(raw.sideConfidence))
      ? Math.max(0, Math.min(1, Math.round(Number(raw.sideConfidence) * 1000) / 1000))
      : 0,
    sideMargin: Number.isFinite(Number(raw.sideMargin))
      ? Math.round(Number(raw.sideMargin) * 10000) / 10000
      : 0,
    sideAmbiguous: Boolean(raw.sideAmbiguous),
    sideSource,
    sideManual: Boolean(raw.sideManual),
    matchScopeKey: String(raw.matchScopeKey || '')
      .trim()
      .slice(0, 200),
    updatedAt: new Date().toISOString(),
  };
}

function readScore(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number') return value;
  // Retain numeric strings from older clients. Invalid input must not be
  // silently converted to an unresolved score or accidental zero.
  return typeof value === 'string' && value.trim() ? Number(value) : NaN;
}

export function sanitizeGradeRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const fileName = String(raw.fileName || raw.sourceFile || '')
    .trim()
    .slice(0, 255);
  if (!fileName) return null;
  const sideRaw = String(raw.pageSide || '')
    .trim()
    .toLowerCase();
  const pageSide = ['front', 'back', 'single'].includes(sideRaw) ? sideRaw : '';
  const questions = Array.isArray(raw.questions)
    ? raw.questions.map((q, idx) => {
        const score = readScore(q?.score);
        const manualScore = readScore(q?.manualScore);
        const maxScore = Number.isFinite(Number(q?.maxScore)) ? Number(q.maxScore) : 0;
        if (!isScoreInRange(score, maxScore) || !isScoreInRange(manualScore, maxScore)) {
          throw Object.assign(new Error(
            `「${fileName}」第 ${q?.question || idx + 1} 题成绩无效，应为 0 至 ${maxScore} 分，请核对满分并修正成绩。`,
          ), { statusCode: 400, code: 'SCORE_OUT_OF_RANGE' });
        }
        const box =
          q?.box && typeof q.box === 'object'
            ? {
                x: Math.max(0, Math.min(1, Number(q.box.x) || 0)),
                y: Math.max(0, Math.min(1, Number(q.box.y) || 0)),
                w: Math.max(0.01, Math.min(1, Number(q.box.w) || 0.1)),
                h: Math.max(0.01, Math.min(1, Number(q.box.h) || 0.1)),
              }
            : null;
        return {
          id: String(q?.id || `q-${idx + 1}`).slice(0, 80),
          question: String(q?.question || `${idx + 1}`)
            .trim()
            .slice(0, 40),
          title: String(q?.title || '')
            .trim()
            .slice(0, 80),
          maxScore,
          scoreStep: [0.5, 1, 2].includes(Number(q?.scoreStep)) ? Number(q.scoreStep) : 1,
          ...(box ? { box } : {}),
          score,
          manualScore,
          status: String(q?.status || '').slice(0, 32),
          shortReason: String(q?.shortReason || '').slice(0, 80),
          fullReason: String(q?.fullReason || '').slice(0, 600),
          transcription: String(q?.transcription || '').slice(0, 600),
          route: String(q?.route || '').slice(0, 32),
          pointSummary: String(q?.pointSummary || '').slice(0, 200),
        };
      })
    : [];

  return {
    fileName,
    mtimeMs: Number.isFinite(Number(raw.mtimeMs))
      ? Math.max(0, Math.round(Number(raw.mtimeMs)))
      : 0,
    paperCode: normalizePaperCode(raw.paperCode),
    pageSide,
    ...(['front', 'back'].includes(raw.pairing?.side)
      ? {
          pairing: {
            side: raw.pairing.side,
            single: raw.pairing.single === true,
            partner: String(raw.pairing.partner || '').slice(0, 255),
            partnerMtimeMs: Number(raw.pairing.partnerMtimeMs) || 0,
          },
        }
      : {}),
    templateId: String(raw.templateId || '')
      .trim()
      .slice(0, 80),
    templateName: String(raw.templateName || '')
      .trim()
      .slice(0, 80),
    totalMs: Number.isFinite(Number(raw.totalMs))
      ? Math.max(0, Math.round(Number(raw.totalMs)))
      : null,
    questions,
    updatedAt: new Date().toISOString(),
  };
}
