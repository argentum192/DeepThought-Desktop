import { MAX_PAGE_SECTIONS, MAX_PAGE_SIDE } from './vision-strategy.js';

// A separate image gets its own vision resolution budget. Keep small pages whole.
export const SINGLE_IMAGE_AREA = 1300 ** 2;

// Raster statistics only. There is no access to rules, answers, page numbers or predictions.
// Otsu thresholding followed by an 8-connected component scan.
// Reuse the luminance buffer as the foreground mask.
function projectInk({ data, width: w, height: h }) {
  const gray = new Uint8Array(w * h),
    hist = new Uint32Array(256);
  let full = 0;
  for (let i = 0, j = 0; i < gray.length; i++, j += 4) {
    const val = (data[j] * 77 + data[j + 1] * 150 + data[j + 2] * 29) >>> 8;
    gray[i] = val;
    hist[val]++;
    full += val;
  }
  let best = -1,
    cut = 150,
    ink = 0,
    pop = 0;
  for (let t = 0; t < 255; t++) {
    ink += t * hist[t];
    pop += hist[t];
    if (!pop || pop === w * h) continue;
    const diff = ink / pop - (full - ink) / (w * h - pop);
    const between = pop * (w * h - pop) * diff * diff;
    if (between > best) {
      best = between;
      cut = t;
    }
  }
  const threshold = Math.min(196, Math.max(105, cut));
  const rows = new Int32Array(h),
    longest = new Int32Array(h),
    edge = new Int32Array(h + 1),
    mask = gray;
  let count = 0;
  for (let y = 0; y < h; y++) {
    edge[y + 1] = edge[y];
    let run = 0;
    for (let x = 0; x < w; x++) {
      const k = y * w + x;
      if (gray[k] <= threshold) {
        rows[y]++;
        if (x < w * 0.05 || x >= w * 0.95) edge[y + 1]++;
        mask[k] = 1;
        count++;
        run++;
        if (run > longest[y]) longest[y] = run;
      } else {
        mask[k] = 0;
        run = 0;
      }
    }
  }
  // Connected foreground components for typical visible character height.
  const heights = new Uint32Array(h + 1),
    stack = new Int32Array(count);
  let top = h,
    bottom = 0,
    left = w,
    right = 0,
    components = 0;
  for (let k = 0; k < mask.length; k++) {
    if (!mask[k]) continue;
    let n = 0,
      area = 0,
      xmin = w,
      xmax = 0,
      ymin = h,
      ymax = 0;
    stack[n++] = k;
    mask[k] = 0;
    while (n) {
      const z = stack[--n],
        x = z % w,
        y = (z / w) | 0;
      if (x < xmin) xmin = x;
      if (x > xmax) xmax = x;
      if (y < ymin) ymin = y;
      if (y > ymax) ymax = y;
      area++;
      for (let r = Math.max(0, y - 1); r <= Math.min(y + 1, h - 1); r++) {
        for (
          let j = r * w + Math.max(0, x - 1),
            end = r * w + Math.min(w - 1, x + 1);
          j <= end;
          j++
        ) {
          if (mask[j]) {
            mask[j] = 0;
            stack[n++] = j;
          }
        }
      }
    }
    const ch = ymax - ymin + 1,
      cw = xmax - xmin + 1;
    if (
      ch >= w * 0.006 &&
      ch <= w * 0.05 &&
      cw >= ch * 0.28 &&
      cw <= ch * 1.8 &&
      area >= ch * 1.5
    ) {
      heights[ch]++;
      components++;
    }
    if (area >= Math.max(3, w / 400)) {
      top = Math.min(top, ymin);
      bottom = Math.max(bottom, ymax + 1);
      left = Math.min(left, xmin);
      right = Math.max(right, xmax + 1);
    }
  }
  if (!bottom) {
    top = left = 0;
    right = w;
    bottom = h;
  }
  let medianH = w / 60,
    seen = 0;
  for (let ch = 1; ch <= h; ch++) {
    seen += heights[ch];
    if (seen > components / 2) {
      medianH = ch;
      break;
    }
  }
  return { w, h, rows, longest, edge, top, bottom, left, right, medianH };
}

// The only input is the page raster. Coordinates use half-open intervals.
const policy = {
  imageArea: SINGLE_IMAGE_AREA,
  desiredHeight: 30,
  inkBudgetFraction: 0.085,
  maxParts: MAX_PAGE_SECTIONS,
};
const clamp = (v, l, h) => Math.max(l, Math.min(v, h));
/** Ordered, half-open crop rectangles in scaled page pixels. No rules or OCR input. */
export function planPageSections(pixels) {
  const { data, width, height } = pixels;
  if (
    ![width, height].every(
      (x) => Number.isInteger(x) && x > 0 && x <= MAX_PAGE_SIDE,
    ) ||
    data?.length !== width * height * 4
  )
    throw new Error('扫描图像素数据无效');
  if (width * height <= SINGLE_IMAGE_AREA)
    return [{ left: 0, right: width, top: 0, bottom: height }];
  const {
    rows,
    w,
    h,
    medianH,
    longest: horizontal,
    edge,
    left: x0,
    right: x1,
    top: y0,
    bottom: y1,
  } = projectInk(pixels);
  const g = Math.max(1, Math.round(medianH));
  const left = Math.max(0, x0 - g),
    right = Math.min(w, x1 + g);
  const top = Math.max(0, y0 - g),
    bottom = Math.min(h, y1 + g);
  const prefix = new Float64Array(h + 1);
  for (let y = 0; y < h; y++) prefix[y + 1] = prefix[y] + rows[y];
  const above = new Int32Array(h + 1),
    below = new Int32Array(h + 1);
  for (let y = 0; y < h; y++) above[y + 1] = rows[y] ? 0 : above[y] + 1;
  for (let y = h - 1; y >= 0; y--) below[y] = rows[y] ? 0 : below[y + 1] + 1;
  const total = prefix[bottom] - prefix[top];
  // Express actual ink at a common character scale. Both density and scale
  // can change how many independent vision windows are worth supplying.
  const demand =
    (total * Math.min(1, (policy.desiredHeight / g) ** 2)) /
    (policy.imageArea * policy.inkBudgetFraction);
  const areaLimit = Math.ceil(
    ((right - left) * (bottom - top)) / policy.imageArea,
  );
  const n = clamp(
    Math.ceil(demand),
    1,
    Math.min(
      policy.maxParts,
      areaLimit,
      Math.max(1, Math.floor((bottom - top) / (6 * g))),
    ),
  );
  const seams = [];
  let prev = top;
  for (let k = 1; k < n; k++) {
    const radius = Math.max(1, Math.round(0.25 * g));
    let best;
    const first = prev + 2 * g;
    const last = bottom - 2 * g * (n - k);
    for (let y = first; y <= last; y++) {
      const mass =
        0.5 * ((y - top) / (bottom - top) + (prefix[y] - prefix[top]) / total);
      const delta = mass * n - k;
      if (Math.abs(delta) > 0.42) continue;
      const near = prefix[y + radius] - prefix[y - radius];
      const center = rows[y] + rows[y - 1];
      const gap = Math.min(above[y], below[y]);
      // A broad line below the gap is more likely to begin a new block
      // than a short, indented continuation. No text or IDs are detected.
      const start = y + below[y];
      let peak = 0;
      for (
        let r = start;
        r < Math.min(start + Math.round(1.6 * g), bottom);
        r++
      )
        peak = Math.max(peak, rows[r]);
      const weakStart = Math.max(0, 1 - peak / ((right - left) * 0.2));
      const stop = y - above[y];
      let previous = 0;
      for (
        let r = stop - 1;
        r >= Math.max(top, stop - Math.round(1.6 * g));
        r--
      )
        previous = Math.max(previous, horizontal[r]);
      const afterLine = previous > (right - left) * 0.12;
      // Avoid separating continuations in the outer margins.
      const marginInk =
        edge[y] - edge[y - 2 * g] > g && edge[y + 2 * g] - edge[y] > g;
      const loss =
        delta * delta +
        (marginInk ? 0.2 : 0) +
        0.18 * Math.exp(-gap / (g * 0.4)) +
        0.3 * weakStart +
        Math.min(2, near / (2 * radius * g)) +
        0.25 * Math.min(2, center / g) -
        (afterLine ? 0.12 : 0);
      if (!best || loss < best.loss) best = { y, loss, center };
    }
    if (!best) continue;
    let { y, center } = best;
    if (center === 0 && Math.min(above[y], below[y]) < 0.1 * g) {
      // A large blank band may extend past an adjacent cut on irregular pages.
      y = clamp(y + Math.round((below[y] - above[y]) / 2), first, last);
    }
    if (prefix[y] === prefix[prev] || prefix[y] === prefix[bottom]) continue;
    // Share only an empty margin across clean cuts. If the line is occupied,
    // keep a full neighbouring line on both sides to avoid losing strokes.
    let u = y,
      d = y;
    while (u > prev && rows[u - 1] === 0) u--;
    while (d < bottom && rows[d] === 0) d++;
    const clear = center === 0 && Math.min(y - u, d - y) >= Math.ceil(0.1 * g);
    const overlap = clear
      ? Math.min(y - u, d - y, Math.ceil(0.8 * g))
      : Math.ceil(1.6 * g);
    seams.push({ y, overlap });
    prev = y;
  }
  if (!seams.length) return [{ left: 0, right: w, top: 0, bottom: h }];
  const tiles = [];
  // Dark ink predicts good seams, not the page boundary. Pale pencil marks
  // can fall entirely outside the detected ink rectangle.
  for (let j = 0; j <= seams.length; j++) {
    const a = seams[j - 1],
      b = seams[j];
    tiles.push({
      left: 0,
      right: w,
      top: a ? Math.max(0, a.y - a.overlap) : 0,
      bottom: b ? Math.min(h, b.y + b.overlap) : h,
    });
  }
  return tiles;
}
