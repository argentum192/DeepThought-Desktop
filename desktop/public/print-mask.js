import { markKind } from './daily-rules.js';

// All PDF objects are ASCII. String indices are therefore exact byte offsets for xref.
const pt = mm => mm * 72 / 25.4;
const number = n => n.toFixed(3);
const rateLeft = 10, rateBaseline = 15; // mm from paper edges, independent of mark calibration
const rateSize = 16; // PDF points

export function pageAccuracy(blanks) {
  if (!blanks?.length || blanks.some(b =>
    !Number.isFinite(b.score) || !Number.isFinite(b.max) ||
    b.max <= 0 || b.score < 0 || b.score > b.max
  )) return null;
  const correct = blanks.filter(b => markKind(b) === 'correct').length;
  return Math.round(1000 * correct / blanks.length) / 10 + '%';
}

export function accuracyPreview(blanks, width, height) {
  const rate = pageAccuracy(blanks);
  if (!rate || ![width, height].every(n => Number.isFinite(n) && n >= 50)) return '';
  return `<svg viewBox="0 0 ${pt(width)} ${pt(height)}" preserveAspectRatio="none" width="100%" height="100%" aria-label="本面正确率 ${rate}"><text x="${pt(rateLeft)}" y="${pt(rateBaseline)}" fill="#d1141f" font-size="${rateSize}" font-family="Helvetica, Arial, sans-serif" font-weight="bold">${rate}</text></svg>`;
}

// PDF points relative to the selected center, with positive y pointing up.
const pen = 2.2;
const check = [[-10, 0], [-4, -8], [10, 8]];
const marks = {
  correct: [check],
  wrong: [[[-8.5, 8.5], [8.5, -8.5]], [[-8.5, -8.5], [8.5, 8.5]]],
  // Cross the long arm at its midpoint, perpendicular to the stroke.
  partial: [check, [[-1.5, 4], [7.5, -4]]],
};

// Round caps and joins extend half a pen width beyond the outermost points.
const bounds = {};
for (const [kind, paths] of Object.entries(marks)) {
  const points = paths.flat();
  bounds[kind] = {
    x: Math.max(...points.map(([x]) => Math.abs(x))) + pen / 2,
    y: Math.max(...points.map(([, y]) => Math.abs(y))) + pen / 2,
  };
}

export function maskPreview(kind, paperWidth, paperHeight) {
  const path = marks[kind].map(line =>
    line.map(([x, y], i) => (i ? 'L' : 'M') + x + ' ' + (-y)).join(' ')
  ).join(' ');
  return {
    width: 100 * 24 / pt(paperWidth > 0 ? paperWidth : 210) + '%',
    height: 100 * 24 / pt(paperHeight > 0 ? paperHeight : 297) + '%',
    svg: `<svg viewBox="-12 -12 24 24" preserveAspectRatio="none" aria-hidden="true"><path d="${path}" fill="none" stroke="#d1141f" stroke-width="${pen}" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  };
}

// The sheet correction is applied in normalized scan space first. Global
// printer offsets are always the final step and never enter a saved preset.
export function maskCenter(b, side, { width, height, frontX = 0, frontY = 0, backX = 0, backY = 0 }) {
  const dx = side === 'back' ? backX : frontX;
  const dy = side === 'back' ? backY : frontY;
  return { x: width * b.x + dx, y: height * b.y + dy };
}

// Preflight and PDF generation must agree on calibrated, full-stroke bounds.
// Without a consumer this walks the marks without constructing any PDF data.
function visitMaskPages(pages, dimensions, allowPending, consume) {
  const { width, height, frontX = 0, frontY = 0, backX = 0, backY = 0 } = dimensions;
  if (![width,height].every(n => Number.isFinite(n) && n >= 50 && n <= 1200) ||
      ![frontX,frontY,backX,backY].every(n => Number.isFinite(n) && Math.abs(n) <= 50))
    throw new Error('请核对纸张尺寸和套印偏移量（毫米）');
  if (!pages.length) throw new Error('没有可打印的扫描页');
  for (const page of pages) {
    if (!page.blanks?.length) throw new Error(page.name + ' 尚未完成批阅');
    const fit = page.blanks[0].pageRegistration;
    if (fit && (fit.width !== width || fit.height !== height))
      throw new Error(page.name + ' 纸张尺寸已改变，请重新校准或重置本页。');
    const rate = pageAccuracy(page.blanks);
    const pending = b => allowPending && b.score === null;
    if (!rate && (!allowPending || page.blanks.some(b => !pending(b) && !pageAccuracy([b]))))
      throw new Error(page.name + ' 请先确认分数和落笔位置');
    const points = consume && [];
    for (const b of page.blanks) {
      if (pending(b)) continue;
      if (![b.x,b.y].every(n => Number.isFinite(n) && n >= 0 && n <= 1))
        throw new Error(page.name + ' · ' + b.id + ' 请先确认分数和落笔位置');
      const center = maskCenter(b, page.side, dimensions);
      const x = pt(center.x);
      const y = pt(height - center.y);
      const kind = markKind(b);
      const margin = bounds[kind];
      if (x < margin.x || y < margin.y || x > pt(width)-margin.x || y > pt(height)-margin.y)
        throw new Error(page.name + ' · ' + b.id + ' 标记超出纸边，请调整位置或偏移');
      points?.push({ x, y, kind });
    }
    consume?.(rate, points);
  }
}

export function validateMaskLayout(pages, dimensions, { allowPending = false } = {}) {
  visitMaskPages(pages, dimensions, allowPending);
}

export function createMaskPdf(pages, dimensions, { allowPending = false } = {}) {
  const { width, height } = dimensions;
  const objects = [];
  const add = value => { objects.push(value); return objects.length; };
  add('<< /Type /Catalog /Pages 2 0 R >>');
  add('');
  const font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>');
  const kids = [];
  visitMaskPages(pages, dimensions, allowPending, (rate, points) => {
    const strokes = [`0.82 0.08 0.12 RG ${pen} w 1 J 1 j`];
    for (const { x, y, kind } of points) {
      const path = marks[kind].map(line =>
        line.map(([a, c], i) => number(x + a) + ' ' + number(y + c) + (i ? ' l' : ' m')).join(' ')
      ).join(' ');
      strokes.push(path + ' S');
    }
    if (rate) strokes.push(`BT /F1 ${rateSize} Tf 0.82 0.08 0.12 rg ${number(pt(rateLeft))} ${number(pt(height - rateBaseline))} Td (${rate}) Tj ET`);
    const stream = strokes.join('\n') + '\n';
    const content = add('<< /Length '+stream.length+' >>\nstream\n'+stream+'endstream');
    kids.push(add('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 '+number(pt(width))+' '+number(pt(height))+'] /Resources << /Font << /F1 '+font+' 0 R >> >> /Contents '+content+' 0 R >>')+' 0 R');
  });
  objects[1] = '<< /Type /Pages /Count '+kids.length+' /Kids ['+kids.join(' ')+'] >>';
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((obj,i) => {
    offsets.push(pdf.length);
    pdf += (i+1)+' 0 obj\n'+obj+'\nendobj\n';
  });
  const xref = pdf.length;
  pdf += 'xref\n0 '+offsets.length+'\n0000000000 65535 f \n' +
    offsets.slice(1).map(n=>String(n).padStart(10,'0')+' 00000 n \n').join('') +
    'trailer\n<< /Size '+offsets.length+' /Root 1 0 R >>\nstartxref\n'+xref+'\n%%EOF\n';
  return new TextEncoder().encode(pdf);
}

