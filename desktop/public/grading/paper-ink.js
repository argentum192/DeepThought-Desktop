import { autoCandidate, validInkRect } from '../daily/ink-rules.js';
import { hasModelFailure } from '../shared/scores.js';
import { matchTemplateQuestions } from './record-codec.js';

// Preserve non-Chinese slots: in “① 100 ② 玻璃棒” the writing is on line 2.
// Only use explicit separators. Never split a phrase by its expected answer.
export function splitInkTranscription(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048) return [];
  const text = value.trim().replace(/^(?:学生)?(?:作答|答案|填空)\s*[：:]\s*/u, '');
  const marks = [...text.matchAll(/[（(]\s*(\d{1,2})\s*[）)]|第\s*(\d{1,2})\s*空|[①-⑳]|(?:^|[\s；;，,])(\d{1,2})[、.．](?!\d)/gu)];
  if (marks.length) {
    if (marks[0].index !== 0) return [];
    const values = [];
    for (const [i, m] of marks.entries()) {
      const ordinal = Number(m[1] || m[2] || m[3] || m[0].codePointAt(0) - 0x245f);
      if (ordinal !== i + 1 && marks.length > 1) return [];
      const word = text.slice(m.index + m[0].length, marks[i + 1]?.index)
        .replace(/^[\s:：]+|[\s,，、;；。]+$/gu, '');
      if (!word || /[\n;；|]/u.test(word)) return [];
      values.push(word);
    }
    return values;
  }
  const parts = text.replace(/[。；;]$/u, '').split(/\s*(?:[;；|、，,]|\r?\n|\t| {2,})\s*/u).map(s => s.trim());
  return parts.length <= 64 && parts.every(Boolean) ? parts : [];
}

function questionArea(box) {
  if (!box || ![box.x, box.y, box.w, box.h].every(Number.isFinite)) return null;
  const rect = [box.x, box.y, Math.min(1, box.x + box.w), Math.min(1, box.y + box.h)];
  return validInkRect(rect, true) ? rect : null;
}

// Build independent advisory inputs from the committed snapshot only. A
// question with a partial score gives no safe per-blank full-score evidence.
export function paperInkBlanks(page, cached, templates = []) {
  const record = cached?.record || cached;
  if (!Array.isArray(record?.questions) || !record.questions.length || (record.fileName || cached.name) !== page.name ||
      (record.mtimeMs ?? cached.mtimeMs) !== page.mtimeMs) return [];
  const side = record.pairing?.side || record.pageSide;
  if (['front', 'back'].includes(side) && side !== page.side) return [];
  if (record.pairing && page.pairing && ['single', 'partner', 'partnerMtimeMs'].some(
    key => record.pairing[key] !== page.pairing[key])) return [];
  const template = templates.find(t => t.id === record.templateId);
  const matches = matchTemplateQuestions(record.questions, template?.questions || []);
  const blanks = [];
  for (const [index, q] of record.questions.entries()) {
    const id = q.id || matches[index]?.id || 'legacy-' + (index + 1);
    const result = cached.fromPersistedRecord ? q : cached.resultsById?.[id];
    const box = questionArea(q.box || matches[index]?.box);
    if (!box || !result || q.done === false || hasModelFailure(result) ||
        ['pending', 'queued', 'grading', 'needs_review', 'manual'].includes(result.status) ||
        result.route === 'human' || result.pendingReview || result.manual || result.scoreEdited ||
        Number.isFinite(q.manualScore) || Number.isFinite(cached.manualScoresById?.[id])) continue;
    const parts = splitInkTranscription(result.transcription);
    const rubric = q.rubric || matches[index]?.rubric || '';
    // Use only a clearly enumerated list for accepted variants. The layout
    // and number of blanks come entirely from the scan and transcription.
    const rules = parts.length > 1 && /^\s*(?:[①（(]|第\s*1\s*空)/u.test(rubric)
      ? splitInkTranscription(rubric) : [rubric];
    for (const [part, transcription] of parts.entries()) {
      const area = [...box, parts.length, part];
      const blank = {
        id: JSON.stringify([id, part]), questionId: id, part, count: parts.length, area,
        binding: JSON.stringify([record.templateId, index, area, result.transcription]),
        transcription, max: Number(q.maxScore), score: result.score,
        answer: parts.length === rules.length ? rules[part] : '',
      };
      if (autoCandidate(blank)) blanks.push(blank);
    }
  }
  return blanks;
}
