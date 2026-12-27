import { parseRules } from '../daily-rules.js';
import { autoCandidate, inkDisagreement, inkEligible, validInkRect } from './ink-rules.js';
import { buildPageKey } from './repository.js';

export const INK_SIDES = ['front', 'back'];
export const INK_ENDPOINT = '/api/daily/eduocr';

// Optional legacy overrides apply only to this exact sheet and side.
export function inkLayout(settings, side, rulesText) {
  if (settings?.preferAuto) return [];
  const saved = settings?.layouts?.[side];
  if (!saved || saved.rules !== rulesText.trim() || !Array.isArray(saved.boxes)) return [];
  try {
    const map = new Map(saved.boxes.filter(b => validInkRect(b?.rect)).map(b => [b.id, b.rect]));
    return parseRules(rulesText).filter(r => map.has(r.id)).map(r => ({ id: r.id, rect: map.get(r.id) }));
  } catch { return []; }
}

export function inkKey(context, page, layout) {
  if (context.paper) return ['paper-ink-v2', context.folder, page.name, page.size, page.mtimeMs,
    page.side, page.rotation || 0, JSON.stringify(page.pairing || null)];
  if (!layout.length) return [...buildPageKey(context.folder, page, context.rules[page.side]), 'automatic', 2];
  return [...buildPageKey(context.folder, page, context.rules[page.side]), JSON.stringify(layout), 1];
}

function groups(pages) {
  const rows = [];
  let size = 0, group = [];
  const limit = (pages[0]?.sourceKind === 'local' ? 24 : 80) * 1024 * 1024;
  for (const p of pages) {
    if (group.length && (group.length === 5 || size + p.size > limit)) {
      rows.push(group);
      group = [];
      size = 0;
    }
    group.push(p);
    size += p.size;
  }
  if (group.length) rows.push(group);
  return rows.map((targets, index) => {
    const scans = [...targets];
    // Keep the last one or two papers from losing their printed-text
    // references. Reuse only the pixels, not previously checked targets.
    if (index && scans.length < 3) {
      let bytes = scans.reduce((n, p) => n + p.size, 0);
      for (const previous of rows[index - 1].slice().reverse()) {
        if (scans.length === 5 || bytes + previous.size > limit) break;
        scans.unshift(previous);
        bytes += previous.size;
      }
    }
    return { scans, targets };
  });
}

// Locations only. The index includes numeric, formula, blank and manually
// graded answers even though these are never submitted for automatic review.
function dailyAreas(rulesText) {
  try {
    const rules = parseRules(rulesText);
    if (rules.length > 256) return [];
    return rules.map(({ id }, index) => ({ id, rect: [0, 0, 1, 1, rules.length, index] }));
  } catch { return []; }
}

function pageTargets(page, i, rows, layout, automatic, paper) {
  const items = [];
  const blanks = new Map(rows.map(b => [b.id, b]));
  const positions = paper ? rows.map(b => ({ id: b.id, rect: b.area })) : layout;
  const seen = new Map();
  for (const { id, rect } of positions) {
    const blank = blanks.get(id);
    if (automatic ? !autoCandidate(blank) : !inkEligible(blank)) continue;
    // Do not let duplicate question regions assign two different transcriptions
    // to the very same answer line.
    const key = JSON.stringify(rect);
    if (seen.has(key)) seen.set(key, null);
    else seen.set(key, { page, i, blank, rect });
  }
  for (const item of seen.values()) if (item) items.push(item);
  return items;
}

export function inkJobs(context, settings, selected) {
  const jobs = [];
  if (settings?.enabled !== true) return jobs;
  for (const side of INK_SIDES) {
    const rules = context.rules?.[side] || '';
    const layout = context.paper ? [] : inkLayout(settings, side, rules);
    const automatic = !layout.length;
    if (automatic && !settings.automatic) continue;
    const positions = automatic && !context.paper ? dailyAreas(rules) : layout;
    const pages = context.pages.filter(p => p.side === side);
    for (const { scans, targets } of groups(pages)) {
      const items = [];
      for (const page of targets) {
        if (selected && !selected.has(page) && !selected.has(page.name)) continue;
        items.push(...pageTargets(page, scans.indexOf(page), context.records.get(page.name) || [],
          positions, automatic, context.paper));
      }
      for (let start = 0; start < items.length; start += 90) {
        const batch = items.slice(start, start + 90);
        const boxes = [...new Set(batch.map(item => item.rect))];
        jobs.push({
          items: batch, layout, scans,
          body: {
            enabled: true, folder: context.folder, [automatic ? 'areas' : 'boxes']: boxes,
            pages: scans.map(({ name, size, mtimeMs, rotation }) =>
              ({ name, size, mtimeMs, ...(rotation ? { rotation } : {}) })),
            targets: batch.map(({ i, rect }) => [i, boxes.indexOf(rect)]),
          },
        });
      }
    }
  }
  return jobs;
}

export function inkEvidence(job, response) {
  const rows = response?.rows;
  if (!Array.isArray(rows) || rows.length !== job.items.length)
    throw new Error('笔迹复核结果不完整，已跳过本组。');
  const perPage = new Map();
  job.items.forEach(({ page, blank }, i) => {
    const row = rows[i];
    if (!perPage.has(page)) perPage.set(page, []);
    if (row === null && job.body.areas) {
      perPage.get(page).push({ id: blank.id, hint: null });
      return;
    }
    if (!validInkRect(row?.rect, true) || typeof row.ssm !== 'string' || typeof row.pph !== 'string')
      throw new Error('笔迹复核结果格式无效，已跳过本组。');
    const hint = inkDisagreement(blank, row);
    if (hint && blank.questionId) Object.assign(hint, {
      questionId: blank.questionId, binding: blank.binding, part: blank.part, count: blank.count,
    });
    perPage.get(page).push({
      id: blank.id,
      hint: hint && { ...hint, rect: row.rect, base: blank.transcription, id: blank.id },
    });
  });
  return perPage;
}

// Merge only the examined blanks, including when a page was split into several
// jobs. Acknowledgement follows the same transcription and pair of readings.
export function mergeInkEvidence(current, updates) {
  const hints = new Map((Array.isArray(current) ? current : []).map(h => [h.id, h]));
  for (const { id, hint } of updates) {
    const old = hints.get(id);
    if (!hint) hints.delete(id);
    else hints.set(id, { ...hint, reviewed: Boolean(old?.reviewed &&
      old.binding === hint.binding && old.base === hint.base && old.ssm === hint.ssm && old.pph === hint.pph) });
  }
  return [...hints.values()];
}

export function activeInkHints(blanks, saved) {
  const hints = new Map();
  if (!blanks || !Array.isArray(saved)) return hints;
  const byId = new Map(blanks.map(b => [b.id, b]));
  for (const h of saved) {
    const b = byId.get(h?.id);
    if (!b || h.reviewed || h.binding !== b.binding || h.base !== b.transcription ||
        h.questionId !== b.questionId || !validInkRect(h.rect, true)) continue;
    if (inkDisagreement(b, h)) hints.set(h.id, h);
  }
  return hints;
}
