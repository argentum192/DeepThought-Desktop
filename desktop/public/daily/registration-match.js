import { fitAnchorPair, transformPoint } from './registration.js';

// A preset imported from JSON has no verifiable reference image. A reference
// is established only when the teacher reuses a page in this directory.
export function referenceFor(page, preset) {
  const { name, side, size, mtimeMs } = page;
  return { name, side, size, mtimeMs, positions: JSON.stringify(preset) };
}

export function findReference(page, pages, preset, reference) {
  if (
    !page ||
    !preset ||
    !reference ||
    reference.side !== page.side ||
    page.name === reference.name ||
    reference.positions !== JSON.stringify(preset)
  )
    return null;
  return (
    pages.find(
      (p) =>
        p.side === reference.side &&
        p.name === reference.name &&
        p.size === reference.size &&
        p.mtimeMs === reference.mtimeMs,
    ) || null
  );
}

const uncertain = () =>
  new Error('样卷匹配依据不足，未应用校准。请用两点定位或手动输入偏移。');

// Normalized correlation on small, distributed patches. Reject patches with
// nearly tied peaks (e.g. ruled lines) instead of guessing a row or column.
function matchPatch(a, b, w, offsets, cx, cy, radius) {
  const origin = cy * w + cx;
  const ink = offsets.filter((d) => a[origin + d] > 0);
  if (ink.length < 35 || ink.length > offsets.length * 0.62) return;
  const energy = ink.reduce((sum, d) => sum + a[origin + d] ** 2, 0);
  if (energy < 8) return;
  const side = radius * 2 + 1;
  const scores = new Float32Array(side * side);
  let best = 0,
    mx = 0,
    my = 0,
    index = 0;
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      const pos = origin + dy * w + dx;
      let ab = 0,
        bb = 0;
      for (const d of ink) ab += a[origin + d] * b[pos + d];
      if (ab === 0) {
        index++;
        continue;
      }
      for (const d of offsets) bb += b[pos + d] ** 2;
      const score = ab / Math.sqrt(energy * bb);
      scores[index++] = score;
      if (score > best) {
        best = score;
        mx = dx;
        my = dy;
      }
    }
  }
  if (best < 0.66 || Math.max(Math.abs(mx), Math.abs(my)) >= radius - 1) return;
  for (let i = 0; i < scores.length; i++) {
    const dx = (i % side) - radius - mx;
    const dy = Math.floor(i / side) - radius - my;
    if (dx * dx + dy * dy > 9 && best - scores[i] < 0.08) return;
  }
  return [mx, my];
}

function residual({ from, to }, fit) {
  const [x, y] = transformPoint(from, fit);
  return Math.hypot((x - to[0]) * fit.width, (y - to[1]) * fit.height);
}

// Least-squares rotation on physical paper, restricted to consensus inliers.
function refine(matches, paper) {
  const { width, height } = paper;
  const mean = (key, i) =>
    matches.reduce((sum, m) => sum + m[key][i], 0) / matches.length;
  const a = [mean('from', 0), mean('from', 1)];
  const b = [mean('to', 0), mean('to', 1)];
  let dot = 0,
    cross = 0;
  for (const { from, to } of matches) {
    const x = (from[0] - a[0]) * width,
      y = (from[1] - a[1]) * height;
    const u = (to[0] - b[0]) * width,
      v = (to[1] - b[1]) * height;
    dot += x * u + y * v;
    cross += x * v - y * u;
  }
  const angle = (Math.atan2(cross, dot) * 180) / Math.PI;
  const [x, y] = transformPoint(a, { width, height, angle, dx: 0, dy: 0 });
  return {
    width,
    height,
    angle,
    dx: (b[0] - x) * width,
    dy: (b[1] - y) * height,
  };
}

// Independently check ink over the entire sheet, not only at the patches
// selected above. A common letterhead alone cannot establish a good fit.
function overlap(a, b, w, h, fit) {
  const theta = (fit.angle * Math.PI) / 180;
  const c = Math.cos(theta),
    s = Math.sin(theta);
  let ab = 0,
    aa = 0,
    bb = 0;
  for (let y = 0; y < h; y++) {
    const v = ((y + 0.5) / h - 0.5) * fit.height;
    for (let x = 0; x < w; x++) {
      const val = a[y * w + x];
      aa += val * val;
      bb += b[y * w + x] ** 2;
      if (!val) continue;
      const u = ((x + 0.5) / w - 0.5) * fit.width;
      const px = Math.floor(((u * c - v * s + fit.dx) / fit.width + 0.5) * w);
      const py = Math.floor(((u * s + v * c + fit.dy) / fit.height + 0.5) * h);
      if (px >= 0 && py >= 0 && px < w && py < h) ab += val * b[py * w + px];
    }
  }
  return (2 * ab) / (aa + bb);
}

export function matchInk(a, b, w, h, paper) {
  if (a.length !== w * h || b.length !== w * h || Math.min(w, h) < 240)
    throw uncertain();
  const radius = Math.min(32, Math.round(Math.min(w, h) * 0.06));
  const margin = radius + 16;
  const offsets = [];
  for (let y = -15; y <= 15; y++)
    for (let x = -15; x <= 15; x++) offsets.push(y * w + x);
  const matches = [];
  for (let i = 0; i < 6; i++) {
    const y = Math.round(margin + ((h - 1 - 2 * margin) * i) / 5);
    for (let j = 0; j < 5; j++) {
      const x = Math.round(margin + ((w - 1 - 2 * margin) * j) / 4);
      const d = matchPatch(a, b, w, offsets, x, y, radius);
      if (d)
        matches.push({
          from: [(x + 0.5) / w, (y + 0.5) / h],
          to: [(x + d[0] + 0.5) / w, (y + d[1] + 0.5) / h],
        });
    }
  }
  if (matches.length < 8) throw uncertain();
  let best = [];
  for (let i = 0; i < matches.length; i++) {
    for (let j = i + 1; j < matches.length; j++) {
      const pair = [matches[i], matches[j]];
      let fit;
      try {
        fit = {
          ...paper,
          ...fitAnchorPair(
            pair.map((m) => m.from),
            pair.map((m) => m.to),
            paper,
          ),
        };
      } catch {
        continue;
      }
      const inliers = matches.filter((m) => residual(m, fit) <= 1.5);
      if (inliers.length > best.length) best = inliers;
    }
  }
  const span = (v) => Math.max(...v) - Math.min(...v);
  const quadrants = new Set(
    best.map(({ from: [x, y] }) => Number(x > 0.5) + 2 * Number(y > 0.5)),
  );
  if (
    best.length < Math.max(8, matches.length * 0.75) ||
    quadrants.size < 3 ||
    span(best.map((m) => m.from[0])) < 0.4 ||
    span(best.map((m) => m.from[1])) < 0.4
  )
    throw uncertain();
  const fit = refine(best, paper);
  const rms = Math.sqrt(
    best.reduce((s, m) => s + residual(m, fit) ** 2, 0) / best.length,
  );
  if (
    rms > 0.85 ||
    Math.abs(fit.angle) > 4 ||
    Math.max(Math.abs(fit.dx), Math.abs(fit.dy)) > 18 ||
    !(overlap(a, b, w, h, fit) >= 0.62)
  )
    throw uncertain();
  return { ...fit, rms, count: best.length };
}

async function readInk(url, width, height) {
  const response = await fetch(url);
  if (!response.ok)
    throw new Error('无法读取本地样卷或当前页，请核对扫描目录。');
  const bitmap = await createImageBitmap(await response.blob());
  try {
    if (Math.min(bitmap.width, bitmap.height) < 240) throw uncertain();
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, width, height);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, width, height);
    const data = ctx.getImageData(0, 0, width, height).data;
    const ink = new Float32Array(width * height);
    for (let i = 0; i < ink.length; i++) {
      const gray = (data[4 * i] + 2 * data[4 * i + 1] + data[4 * i + 2]) / 4;
      ink[i] = Math.max(0, (236 - gray) / 236);
    }
    return { aspect: bitmap.width / bitmap.height, ink };
  } finally {
    bitmap.close();
  }
}

export async function matchScans(referenceUrl, pageUrl, paper) {
  const ratio = Math.min(2, 720 / Math.max(paper.width, paper.height));
  const w = Math.round(paper.width * ratio),
    h = Math.round(paper.height * ratio);
  if (![w, h].every((v) => Number.isFinite(v) && v >= 240 && v <= 720))
    throw uncertain();
  const a = await readInk(referenceUrl, w, h);
  const b = await readInk(pageUrl, w, h);
  if (
    Math.abs(a.aspect / b.aspect - 1) > 0.025 ||
    Math.abs(a.aspect / (w / h) - 1) > 0.08
  )
    throw uncertain();
  return matchInk(a.ink, b.ink, w, h, paper);
}
