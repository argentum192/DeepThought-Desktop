// Zero-AI, zero-dependency scanned paper analyzer (isomorphic ES module: Browser Canvas + Node.js).
// Provides:
//   1. 3-digit Exam Identification Code (001-999) localization & recognition in the top-left corner.
//   2. Visual layout fingerprinting & multi-template (Front/Back) auto-matching immune to handwriting.

import {
  DIGIT_PROTOTYPES_B64,
  PROTO_HEIGHT,
  PROTO_WIDTH,
} from "./digit-prototypes.js";
import {
  DEFAULT_CODE_REGION,
  FINGERPRINT_VERSION,
  FP_WORK_W,
  FP_WORK_H,
  FP_GRID_W,
  FP_GRID_H,
  FP_COL_COUNT,
  clampCodeRegion,
} from "./shared/paper-meta.js";

export {
  DEFAULT_CODE_REGION,
  FINGERPRINT_VERSION,
  FP_WORK_W,
  FP_WORK_H,
  FP_GRID_W,
  FP_GRID_H,
  FP_COL_COUNT,
  normalizePaperCode,
  clampCodeRegion,
  sanitizeLayoutFingerprint,
} from "./shared/paper-meta.js";

// ---- Cross-platform Base64 <-> Uint8Array helpers ----
function base64ToBytes(b64) {
  if (typeof Buffer !== "undefined" && typeof Buffer.from === "function") {
    const buf = Buffer.from(b64, "base64");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToBase64(bytes) {
  if (typeof Buffer !== "undefined" && typeof Buffer.from === "function") {
    return Buffer.from(
      bytes.buffer,
      bytes.byteOffset,
      bytes.byteLength,
    ).toString("base64");
  }
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

// ---- Grayscale & Resampling Helpers ----
export function rgbaToGray(rgba, width, height) {
  const n = width * height;
  const gray = new Uint8Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    // Rec. 601 luminance
    gray[i] = (rgba[p] * 77 + rgba[p + 1] * 150 + rgba[p + 2] * 29) >> 8;
  }
  return gray;
}

export function resizeGrayBox(gray, srcW, srcH, dstW, dstH) {
  if (srcW === dstW && srcH === dstH) return gray;
  const out = new Uint8Array(dstW * dstH);
  const sx = srcW / dstW;
  const sy = srcH / dstH;
  for (let y = 0; y < dstH; y++) {
    const y0 = Math.floor(y * sy);
    const y1 = Math.max(y0 + 1, Math.min(srcH, Math.floor((y + 1) * sy)));
    for (let x = 0; x < dstW; x++) {
      const x0 = Math.floor(x * sx);
      const x1 = Math.max(x0 + 1, Math.min(srcW, Math.floor((x + 1) * sx)));
      let sum = 0;
      for (let yy = y0; yy < y1; yy++) {
        const row = yy * srcW;
        for (let xx = x0; xx < x1; xx++) sum += gray[row + xx];
      }
      out[y * dstW + x] = Math.round(sum / ((y1 - y0) * (x1 - x0)));
    }
  }
  return out;
}

function estimateWhiteLevel(gray, percentile = 0.85, stride = 7) {
  const hist = new Uint32Array(256);
  let total = 0;
  for (let i = 0; i < gray.length; i += stride) {
    hist[gray[i]]++;
    total++;
  }
  const target = Math.floor(total * percentile);
  let acc = 0;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= target) return Math.max(140, v);
  }
  return 240;
}

// =============================================================================
// PART 1: VISUAL LAYOUT FINGERPRINTING & MULTI-TEMPLATE (FRONT/BACK) MATCHING
// =============================================================================

export function extractLayoutFingerprintFromGray(
  gray,
  width,
  height,
  { aspectRatio = 0 } = {},
) {
  const work = resizeGrayBox(gray, width, height, FP_WORK_W, FP_WORK_H);
  const white = estimateWhiteLevel(work, 0.8, 3);
  const invWhite = 1 / white;
  const n = FP_WORK_W * FP_WORK_H;
  const ink = new Float32Array(n);

  // Clip faint bleed-through (<= 0.06) and heavy marker scribbles (>= 0.45)
  // so printed text structure dominates over student handwriting.
  for (let i = 0; i < n; i++) {
    const v = (white - work[i]) * invWhite;
    if (v <= 0.06) ink[i] = 0;
    else if (v >= 0.45) ink[i] = 0.45;
    else ink[i] = v;
  }

  const gridLen = FP_GRID_W * FP_GRID_H;
  const gridBytes = new Uint8Array(gridLen);
  const edgeBytes = new Uint8Array(gridLen);
  const invCap = 255 / 0.45;

  for (let y = 0; y < FP_GRID_H; y++) {
    const r0 = y * 2 * FP_WORK_W;
    const r1 = (y * 2 + 1) * FP_WORK_W;
    for (let x = 0; x < FP_GRID_W; x++) {
      const x2 = x * 2;
      const gAvg =
        (ink[r0 + x2] + ink[r0 + x2 + 1] + ink[r1 + x2] + ink[r1 + x2 + 1]) *
        0.25;
      gridBytes[y * FP_GRID_W + x] = Math.min(255, Math.round(gAvg * invCap));

      let eSum = 0;
      for (let dy = 0; dy < 2; dy++) {
        const yy = Math.min(FP_WORK_H - 2, Math.max(1, y * 2 + dy));
        const up = (yy - 1) * FP_WORK_W;
        const dn = (yy + 1) * FP_WORK_W;
        eSum += Math.abs(ink[dn + x2] - ink[up + x2]);
        eSum += Math.abs(ink[dn + x2 + 1] - ink[up + x2 + 1]);
      }
      edgeBytes[y * FP_GRID_W + x] = Math.min(
        255,
        Math.round(eSum * 0.25 * invCap),
      );
    }
  }

  // 4-column horizontal printed-line profiles (4 x 90 bytes)
  const profBytes = new Uint8Array(FP_COL_COUNT * FP_WORK_H);
  for (let c = 0; c < FP_COL_COUNT; c++) {
    const cx0 = Math.floor((c * FP_WORK_W) / FP_COL_COUNT);
    const cx1 = Math.floor(((c + 1) * FP_WORK_W) / FP_COL_COUNT);
    const colW = Math.max(1, cx1 - cx0);
    const baseOff = c * FP_WORK_H;
    for (let y = 0; y < FP_WORK_H; y++) {
      const row = y * FP_WORK_W;
      let s = 0;
      for (let x = cx0; x < cx1; x++) s += ink[row + x];
      profBytes[baseOff + y] = Math.min(255, Math.round((s / colW) * invCap));
    }
  }

  const ratio =
    Number.isFinite(aspectRatio) && aspectRatio > 0.2 && aspectRatio < 4
      ? Math.round(aspectRatio * 1000) / 1000
      : Math.round((width / Math.max(1, height)) * 1000) / 1000;

  return {
    v: FINGERPRINT_VERSION,
    gw: FP_GRID_W,
    gh: FP_GRID_H,
    ph: FP_WORK_H,
    cols: FP_COL_COUNT,
    aspectRatio: ratio,
    gridB64: bytesToBase64(gridBytes),
    edgeB64: bytesToBase64(edgeBytes),
    profB64: bytesToBase64(profBytes),
  };
}

export function extractLayoutFingerprintFromCanvas(canvas) {
  if (!canvas || !canvas.width || !canvas.height) {
    throw new Error("试卷画布无效，无法提取版面特征");
  }
  const tmp = document.createElement("canvas");
  tmp.width = FP_WORK_W;
  tmp.height = FP_WORK_H;
  const ctx = tmp.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, FP_WORK_W, FP_WORK_H);
  ctx.drawImage(canvas, 0, 0, FP_WORK_W, FP_WORK_H);
  const imgData = ctx.getImageData(0, 0, FP_WORK_W, FP_WORK_H);
  const gray = rgbaToGray(imgData.data, FP_WORK_W, FP_WORK_H);
  return extractLayoutFingerprintFromGray(gray, FP_WORK_W, FP_WORK_H, {
    aspectRatio: canvas.width / canvas.height,
  });
}

const decodedFpCache = new WeakMap();

function decodeFingerprint(fp) {
  if (!fp || typeof fp !== "object") return null;
  let cached = decodedFpCache.get(fp);
  if (cached) return cached;
  const grid = base64ToBytes(fp.gridB64);
  const edge = base64ToBytes(fp.edgeB64);
  const prof = base64ToBytes(fp.profB64);
  if (
    grid.length !== FP_GRID_W * FP_GRID_H ||
    edge.length !== FP_GRID_W * FP_GRID_H ||
    prof.length !== FP_COL_COUNT * FP_WORK_H
  ) {
    return null;
  }
  cached = { grid, edge, prof, aspectRatio: Number(fp.aspectRatio) || 1 };
  decodedFpCache.set(fp, cached);
  return cached;
}

function ncc2dBytes(w, h, a, b, dx, dy) {
  const y0 = Math.max(0, -dy);
  const y1 = Math.min(h, h - dy);
  const x0 = Math.max(0, -dx);
  const x1 = Math.min(w, w - dx);
  const n = (y1 - y0) * (x1 - x0);
  if (n <= 4) return 0;

  let sa = 0;
  let sb = 0;
  for (let y = y0; y < y1; y++) {
    const ra = y * w;
    const rb = (y + dy) * w + dx;
    for (let x = x0; x < x1; x++) {
      sa += a[ra + x];
      sb += b[rb + x];
    }
  }
  const ma = sa / n;
  const mb = sb / n;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let y = y0; y < y1; y++) {
    const ra = y * w;
    const rb = (y + dy) * w + dx;
    for (let x = x0; x < x1; x++) {
      const va = a[ra + x] - ma;
      const vb = b[rb + x] - mb;
      num += va * vb;
      da += va * va;
      db += vb * vb;
    }
  }
  const denom = Math.sqrt(da * db);
  return denom > 1e-6 ? num / denom : 0;
}

function ncc1dShiftedBytes(a, offA, b, offB, len, maxShift = 4) {
  let best = -1;
  for (let dy = -maxShift; dy <= maxShift; dy++) {
    const y0 = Math.max(0, -dy);
    const y1 = Math.min(len, len - dy);
    const n = y1 - y0;
    let sa = 0;
    let sb = 0;
    for (let y = y0; y < y1; y++) {
      sa += a[offA + y];
      sb += b[offB + y + dy];
    }
    const ma = sa / n;
    const mb = sb / n;
    let num = 0;
    let da = 0;
    let db = 0;
    for (let y = y0; y < y1; y++) {
      const va = a[offA + y] - ma;
      const vb = b[offB + y + dy] - mb;
      num += va * vb;
      da += va * va;
      db += vb * vb;
    }
    const denom = Math.sqrt(da * db);
    const c = denom > 1e-6 ? num / denom : 0;
    if (c > best) best = c;
  }
  return best;
}

export function compareLayoutFingerprints(pageFp, tplFp) {
  const a = decodeFingerprint(pageFp);
  const b = decodeFingerprint(tplFp);
  if (!a || !b) {
    return {
      score: 0,
      globalScore: 0,
      edgeScore: 0,
      profileScore: 0,
      shiftX: 0,
      shiftY: 0,
    };
  }

  let bestGlobal = -1;
  let bestDx = 0;
  let bestDy = 0;
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      const c = ncc2dBytes(FP_GRID_W, FP_GRID_H, a.grid, b.grid, dx, dy);
      if (c > bestGlobal) {
        bestGlobal = c;
        bestDx = dx;
        bestDy = dy;
      }
    }
  }

  const edgeScore = ncc2dBytes(
    FP_GRID_W,
    FP_GRID_H,
    a.edge,
    b.edge,
    bestDx,
    bestDy,
  );

  // 4-column horizontal text-line profile correlation (drop worst 1 of 4 columns to resist local scribbles)
  const colCorrs = [];
  for (let c = 0; c < FP_COL_COUNT; c++) {
    const off = c * FP_WORK_H;
    colCorrs.push(ncc1dShiftedBytes(a.prof, off, b.prof, off, FP_WORK_H, 4));
  }
  colCorrs.sort((x, y) => x - y);
  const profileScore = (colCorrs[1] + colCorrs[2] + colCorrs[3]) / 3;

  // Mild penalty if page aspect ratio differs significantly (e.g. portrait vs landscape)
  const ratioDiff = Math.abs(
    Math.log(Math.max(0.2, a.aspectRatio) / Math.max(0.2, b.aspectRatio)),
  );
  const aspectPenalty =
    ratioDiff > 0.25 ? Math.min(0.25, (ratioDiff - 0.25) * 0.4) : 0;

  const score = Math.max(
    0,
    Math.min(
      1,
      0.4 * bestGlobal + 0.3 * edgeScore + 0.3 * profileScore - aspectPenalty,
    ),
  );

  return {
    score: Math.round(score * 10000) / 10000,
    globalScore: Math.round(bestGlobal * 10000) / 10000,
    edgeScore: Math.round(edgeScore * 10000) / 10000,
    profileScore: Math.round(profileScore * 10000) / 10000,
    shiftX: bestDx,
    shiftY: bestDy,
  };
}

export function matchTemplateByFingerprint(
  pageFp,
  candidates = [],
  { ambiguityMargin = 0.06 } = {},
) {
  const valid = candidates.filter(
    (c) => c && c.layoutFingerprint && decodeFingerprint(c.layoutFingerprint),
  );
  if (!pageFp || !valid.length) {
    return {
      matched: false,
      bestTemplateId: "",
      bestTemplateName: "",
      bestSide: "",
      bestScore: 0,
      secondScore: 0,
      margin: 0,
      confidence: 0,
      ambiguous: true,
      candidates: [],
    };
  }

  const scored = valid
    .map((tpl) => {
      const cmp = compareLayoutFingerprints(pageFp, tpl.layoutFingerprint);
      return {
        templateId: tpl.id,
        templateName: tpl.name || "",
        side: tpl.side || tpl.pageSide || "",
        score: cmp.score,
        globalScore: cmp.globalScore,
        edgeScore: cmp.edgeScore,
        profileScore: cmp.profileScore,
      };
    })
    .sort((x, y) => y.score - x.score);

  const best = scored[0];
  const second = scored[1] || null;
  const margin = second
    ? Math.round((best.score - second.score) * 10000) / 10000
    : best.score;

  // Map (best.score, margin) smoothly to a human-intuitive 0..1 confidence
  const confidence = second
    ? Math.max(
        0,
        Math.min(
          0.999,
          0.5 + margin * 2.6 + Math.max(0, best.score - 0.35) * 0.25,
        ),
      )
    : Math.max(0, Math.min(0.999, best.score));

  const ambiguous =
    Boolean(second && margin < ambiguityMargin) || best.score < 0.22;

  return {
    matched: best.score >= 0.22,
    bestTemplateId: best.templateId,
    bestTemplateName: best.templateName,
    bestSide: best.side || "",
    bestScore: best.score,
    secondScore: second ? second.score : 0,
    margin,
    confidence: Math.round(confidence * 1000) / 1000,
    ambiguous,
    candidates: scored,
  };
}

// =============================================================================
// PART 2: ZERO-AI 3-DIGIT EXAM IDENTIFICATION CODE (001-999) RECOGNIZER
// =============================================================================

const PROTO_LEN = PROTO_WIDTH * PROTO_HEIGHT;
let compiledProtosCache = null;

function buildPatchFeature(vec, minMean = 0.015) {
  let sum = 0;
  for (let i = 0; i < PROTO_LEN; i++) sum += vec[i];
  const mean = sum / PROTO_LEN;
  if (mean < minMean) return null;

  const g = new Float32Array(PROTO_LEN);
  let gsq = 0;
  for (let i = 0; i < PROTO_LEN; i++) {
    const d = vec[i] - mean;
    g[i] = d;
    gsq += d * d;
  }
  if (gsq < 1e-4) return null;
  const invG = 1 / Math.sqrt(gsq);
  for (let i = 0; i < PROTO_LEN; i++) g[i] *= invG;

  const gx = new Float32Array(PROTO_LEN);
  const gy = new Float32Array(PROTO_LEN);
  let esq = 0;
  for (let y = 1; y < PROTO_HEIGHT - 1; y++) {
    const r0 = (y - 1) * PROTO_WIDTH;
    const r1 = y * PROTO_WIDTH;
    const r2 = (y + 1) * PROTO_WIDTH;
    for (let x = 1; x < PROTO_WIDTH - 1; x++) {
      const dx =
        vec[r0 + x + 1] +
        2 * vec[r1 + x + 1] +
        vec[r2 + x + 1] -
        (vec[r0 + x - 1] + 2 * vec[r1 + x - 1] + vec[r2 + x - 1]);
      const dy =
        vec[r2 + x - 1] +
        2 * vec[r2 + x] +
        vec[r2 + x + 1] -
        (vec[r0 + x - 1] + 2 * vec[r0 + x] + vec[r0 + x + 1]);
      gx[r1 + x] = dx;
      gy[r1 + x] = dy;
      esq += dx * dx + dy * dy;
    }
  }
  const invE = esq > 1e-6 ? 1 / Math.sqrt(esq) : 1;
  for (let i = 0; i < PROTO_LEN; i++) {
    gx[i] *= invE;
    gy[i] *= invE;
  }
  return { g, gx, gy, mean };
}

function getCompiledPrototypes() {
  if (compiledProtosCache) return compiledProtosCache;
  const compileList = (entries) =>
    entries.map((entry) => {
      const bytes = base64ToBytes(entry.b64);
      const vec = new Float32Array(PROTO_LEN);
      for (let i = 0; i < PROTO_LEN; i++) vec[i] = bytes[i] / 255;
      return { digit: entry.digit, feat: buildPatchFeature(vec, 0.001) };
    });
  compiledProtosCache = {
    serif: compileList(DIGIT_PROTOTYPES_B64.serif),
    sans: compileList(DIGIT_PROTOTYPES_B64.sans),
  };
  return compiledProtosCache;
}

function featSimilarity(f1, f2) {
  const g1 = f1.g;
  const gx1 = f1.gx;
  const gy1 = f1.gy;
  const g2 = f2.g;
  const gx2 = f2.gx;
  const gy2 = f2.gy;
  let dg = 0;
  let de = 0;
  for (let i = 0; i < PROTO_LEN; i++) {
    dg += g1[i] * g2[i];
    de += gx1[i] * gx2[i] + gy1[i] * gy2[i];
  }
  return 0.55 * dg + 0.45 * de;
}

function samplePatchInto(ink, w, h, cx, cy, boxW, boxH, outVec) {
  const x0 = cx - boxW * 0.5;
  const y0 = cy - boxH * 0.5;
  const sx = boxW / PROTO_WIDTH;
  const sy = boxH / PROTO_HEIGHT;
  for (let py = 0; py < PROTO_HEIGHT; py++) {
    const fy = y0 + (py + 0.5) * sy;
    const iy = Math.floor(fy);
    const outRow = py * PROTO_WIDTH;
    if (iy < 0 || iy >= h - 1) {
      outVec.fill(0, outRow, outRow + PROTO_WIDTH);
      continue;
    }
    const ty = fy - iy;
    const ity = 1 - ty;
    const r0 = iy * w;
    const r1 = r0 + w;
    for (let px = 0; px < PROTO_WIDTH; px++) {
      const fx = x0 + (px + 0.5) * sx;
      const ix = Math.floor(fx);
      if (ix < 0 || ix >= w - 1) {
        outVec[outRow + px] = 0;
        continue;
      }
      const tx = fx - ix;
      outVec[outRow + px] =
        (ink[r0 + ix] * (1 - tx) + ink[r0 + ix + 1] * tx) * ity +
        (ink[r1 + ix] * (1 - tx) + ink[r1 + ix + 1] * tx) * ty;
    }
  }
}

function patchBoxMean(vec, x0, y0, x1, y1) {
  let s = 0;
  let c = 0;
  for (let y = y0; y < y1; y++) {
    const row = y * PROTO_WIDTH;
    for (let x = x0; x < x1; x++) {
      s += vec[row + x];
      c++;
    }
  }
  return c > 0 ? s / c : 0;
}

function regionInkMean(ink, w, h, x0, y0, x1, y1) {
  const ix0 = Math.max(0, Math.floor(x0));
  const ix1 = Math.min(w, Math.ceil(x1));
  const iy0 = Math.max(0, Math.floor(y0));
  const iy1 = Math.min(h, Math.ceil(y1));
  if (ix1 <= ix0 || iy1 <= iy0) return 0;
  let s = 0;
  for (let y = iy0; y < iy1; y++) {
    const row = y * w;
    for (let x = ix0; x < ix1; x++) s += ink[row + x];
  }
  return s / ((ix1 - ix0) * (iy1 - iy0));
}

function findInkBlobs(ink, w, h, thresh = 0.25) {
  const visited = new Uint8Array(w * h);
  const stackX = new Int32Array(w * h);
  const stackY = new Int32Array(w * h);
  const blobs = [];

  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const idx = row + x;
      if (visited[idx] || ink[idx] < thresh) continue;
      visited[idx] = 1;
      let sp = 0;
      stackX[sp] = x;
      stackY[sp] = y;
      sp++;

      let minX = x;
      let maxX = x;
      let minY = y;
      let maxY = y;
      let area = 0;
      let inkSum = 0;

      while (sp > 0) {
        sp--;
        const cx = stackX[sp];
        const cy = stackY[sp];
        area++;
        inkSum += ink[cy * w + cx];
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;

        const yStart = cy > 0 ? cy - 1 : 0;
        const yEnd = cy + 1 < h ? cy + 1 : h - 1;
        const xStart = cx > 0 ? cx - 1 : 0;
        const xEnd = cx + 1 < w ? cx + 1 : w - 1;
        for (let ny = yStart; ny <= yEnd; ny++) {
          const nrow = ny * w;
          for (let nx = xStart; nx <= xEnd; nx++) {
            const nidx = nrow + nx;
            if (!visited[nidx] && ink[nidx] >= thresh) {
              visited[nidx] = 1;
              stackX[sp] = nx;
              stackY[sp] = ny;
              sp++;
            }
          }
        }
      }

      const bw = maxX - minX + 1;
      const bh = maxY - minY + 1;
      blobs.push({
        x: minX,
        y: minY,
        w: bw,
        h: bh,
        cx: minX + bw * 0.5,
        cy: minY + bh * 0.5,
        area,
        meanInk: inkSum / Math.max(1, area),
      });
    }
  }
  return blobs;
}

const COARSE_SHIFTS = [
  [0, 0],
  [-2, 0],
  [2, 0],
  [0, -2],
  [0, 2],
];
const FINE_OFFSETS = [
  [-1, -1],
  [0, -1],
  [1, -1],
  [-1, 0],
  [1, 0],
  [-1, 1],
  [0, 1],
  [1, 1],
];

function evaluateSlotAllStyles(
  ink,
  w,
  h,
  cx,
  cy,
  dh,
  protos,
  scratchVec,
  allowFaint = false,
) {
  const boxW = dh * (PROTO_WIDTH / 20);
  const boxH = dh * (PROTO_HEIGHT / 20);
  const minMean = allowFaint ? 0.004 : 0.015;

  const scoresSerif = new Float32Array(10).fill(-1);
  const scoresSans = new Float32Array(10).fill(-1);
  const vecSerif = new Array(10);
  const vecSans = new Array(10);

  let bestAny = -1;
  let bestDx = 0;
  let bestDy = 0;

  const evalShift = (dx, dy) => {
    samplePatchInto(ink, w, h, cx + dx, cy + dy, boxW, boxH, scratchVec);
    const feat = buildPatchFeature(scratchVec, minMean);
    if (!feat) return;

    for (let i = 0; i < protos.serif.length; i++) {
      const p = protos.serif[i];
      const s = featSimilarity(feat, p.feat);
      const dIdx = p.digit.charCodeAt(0) - 48;
      if (s > scoresSerif[dIdx]) {
        scoresSerif[dIdx] = s;
        vecSerif[dIdx] = new Float32Array(scratchVec);
      }
      if (s > bestAny) {
        bestAny = s;
        bestDx = dx;
        bestDy = dy;
      }
    }
    for (let i = 0; i < protos.sans.length; i++) {
      const p = protos.sans[i];
      const s = featSimilarity(feat, p.feat);
      const dIdx = p.digit.charCodeAt(0) - 48;
      if (s > scoresSans[dIdx]) {
        scoresSans[dIdx] = s;
        vecSans[dIdx] = new Float32Array(scratchVec);
      }
      if (s > bestAny) {
        bestAny = s;
        bestDx = dx;
        bestDy = dy;
      }
    }
  };

  for (let i = 0; i < COARSE_SHIFTS.length; i++) {
    evalShift(COARSE_SHIFTS[i][0], COARSE_SHIFTS[i][1]);
  }
  if (bestAny < 0) return null;

  const anchorX = bestDx;
  const anchorY = bestDy;
  for (let i = 0; i < FINE_OFFSETS.length; i++) {
    evalShift(anchorX + FINE_OFFSETS[i][0], anchorY + FINE_OFFSETS[i][1]);
  }

  const pickBest = (scores, vecs) => {
    let topD = 0;
    let topS = -1;
    let secD = 0;
    let secS = -1;
    for (let d = 0; d < 10; d++) {
      const s = scores[d];
      if (s > topS) {
        secD = topD;
        secS = topS;
        topD = d;
        topS = s;
      } else if (s > secS) {
        secD = d;
        secS = s;
      }
    }
    if (topS < 0) return null;

    // Universal Arabic-numeral topological tie-breaker only when top-2 are close
    const margin = topS - secS;
    const vec = vecs[topD];
    if (margin < 0.08 && vec) {
      const a = Math.min(topD, secD);
      const b = Math.max(topD, secD);
      if (a === 3 && b === 8) {
        // '8' has closed upper-left and lower-left arcs; '3' is open on left wall
        const ul = patchBoxMean(vec, 1, 5, 5, 11);
        const ll = patchBoxMean(vec, 1, 13, 5, 19);
        const leftWall = Math.min(ul, ll);
        if (leftWall > 0.28) topD = 8;
        else if (leftWall < 0.14) topD = 3;
      } else if (a === 6 && b === 8) {
        // '8' has solid upper-right arc (x=11..15, y=6..11); '6' has clear gap there
        const ur = patchBoxMean(vec, 11, 6, 15, 11);
        if (ur > 0.32) topD = 8;
        else if (ur < 0.16) topD = 6;
      } else if (a === 2 && b === 4) {
        // '2' has a solid bottom-left base bar; '4' is white at bottom-left
        const bl = patchBoxMean(vec, 2, 18, 7, 22);
        if (bl < 0.14) topD = 4;
        else if (bl > 0.35) topD = 2;
      } else if (a === 4 && b === 7) {
        // '7' has a heavy horizontal top bar across upper-left; '4' is white at upper-left corner
        const topLeft = patchBoxMean(vec, 2, 2, 7, 6);
        if (topLeft < 0.14) topD = 4;
        else if (topLeft > 0.35) topD = 7;
      }
    }

    return {
      digit: String(topD),
      score: topS,
      secondScore: Math.max(0, secS),
      margin: Math.max(0, margin),
    };
  };

  return {
    serif: pickBest(scoresSerif, vecSerif),
    sans: pickBest(scoresSans, vecSans),
  };
}

/**
 * Detect and recognize a 3-digit exam identification code (001-999) inside a top-left ROI grayscale buffer.
 * `roiNorm` is the normalized full-page rectangle that `gray` was cropped from (used to return full-page `codeBox`).
 */
export function recognizePaperCodeFromGray(
  gray,
  srcW,
  srcH,
  { roiNorm = DEFAULT_CODE_REGION } = {},
) {
  if (!gray || srcW < 24 || srcH < 24) {
    return {
      found: false,
      code: "",
      confidence: 0,
      meanScore: 0,
      minScore: 0,
      minMargin: 0,
      needsReview: true,
      style: "",
      digitScores: [],
      codeBox: null,
    };
  }

  // Normalize ROI width to ~420px so digit height thresholds remain resolution-independent
  const targetW =
    srcW > 480 ? 420 : srcW < 240 ? Math.min(420, srcW * 2) : srcW;
  const scale = targetW / srcW;
  const w = Math.round(srcW * scale);
  const h = Math.max(24, Math.round(srcH * scale));
  const workGray =
    w === srcW && h === srcH ? gray : resizeGrayBox(gray, srcW, srcH, w, h);

  const white = estimateWhiteLevel(workGray, 0.85, 7);
  const invWhite = 1 / white;
  const ink = new Float32Array(w * h);
  for (let i = 0; i < ink.length; i++) {
    const v = (white - workGray[i]) * invWhite;
    ink[i] = v > 0.05 ? v : 0;
  }

  const blobs = findInkBlobs(ink, w, h, 0.25);

  // Digit height range relative to working ROI height (handles A3/A4 and 200-300 DPI)
  const minDh = Math.max(14, Math.round(h * 0.075));
  const maxDh = Math.min(64, Math.round(h * 0.28));
  const digitBlobs = blobs.filter(
    (b) =>
      b.h >= minDh &&
      b.h <= maxDh &&
      b.w >= Math.max(5, Math.round(minDh * 0.28)) &&
      b.w <= Math.round(maxDh * 0.9) &&
      b.meanInk >= 0.32,
  );

  // Generate triplet hypotheses (cx0, cy0, pitch, dyStep, dh)
  const hyps = [];
  const seen = new Set();
  const addHyp = (cx0, cy0, pitch, dyStep, dh) => {
    if (cx0 < 4 || cx0 + 2 * pitch > w - 4 || cy0 < 5 || cy0 > h - 5) return;
    if (dh < minDh || dh > maxDh) return;
    const key = `${Math.round(cx0 / 4)},${Math.round(cy0 / 4)},${Math.round(pitch / 3)},${Math.round(dh / 3)}`;
    if (seen.has(key)) return;
    seen.add(key);
    hyps.push({ cx0, cy0, pitch, dyStep, dh });
  };

  for (let i = 0; i < digitBlobs.length; i++) {
    const a = digitBlobs[i];
    for (let j = 0; j < digitBlobs.length; j++) {
      if (i === j) continue;
      const b = digitBlobs[j];
      const dx = b.cx - a.cx;
      if (dx <= 0) continue;
      const dh = (a.h + b.h) * 0.5;
      if (Math.abs(a.h - b.h) > 0.26 * dh) continue;
      const dy = b.cy - a.cy;

      // Adjacent pair: pitch in [0.66..1.06] * dh
      if (dx >= 0.66 * dh && dx <= 1.06 * dh && Math.abs(dy) <= 0.32 * dh) {
        addHyp(a.cx, a.cy, dx, dy, dh); // (d0, d1) -> infer d2
        addHyp(a.cx - dx, a.cy - dy, dx, dy, dh); // (d1, d2) -> infer d0
      } else if (
        dx >= 1.38 * dh &&
        dx <= 2.08 * dh &&
        Math.abs(dy) <= 0.45 * dh
      ) {
        // Outer pair: (d0, d2) -> infer d1
        addHyp(a.cx, a.cy, dx * 0.5, dy * 0.5, dh);
      }
    }
  }

  // Fallback: single merged blob of width ~1.8..3.0 * h (all 3 digits touching)
  for (const b of blobs) {
    if (
      b.h >= minDh &&
      b.h <= maxDh &&
      b.w >= 1.75 * b.h &&
      b.w <= 3.1 * b.h &&
      b.meanInk >= 0.3
    ) {
      const pitch = b.w / 3;
      addHyp(b.x + pitch * 0.5, b.cy, pitch, 0, b.h);
    }
  }

  const protos = getCompiledPrototypes();
  const scratchVec = new Float32Array(PROTO_LEN);
  let best = null;

  for (let hi = 0; hi < hyps.length; hi++) {
    const { cx0, cy0, pitch, dyStep, dh } = hyps[hi];
    // Reject positions embedded inside a printed line to the left
    const leftInk = regionInkMean(
      ink,
      w,
      h,
      cx0 - pitch * 1.25,
      cy0 - dh * 0.45,
      cx0 - pitch * 0.55,
      cy0 + dh * 0.45,
    );
    if (leftInk > 0.22) continue;

    const r0 = evaluateSlotAllStyles(
      ink,
      w,
      h,
      cx0,
      cy0,
      dh,
      protos,
      scratchVec,
      false,
    );
    if (!r0) continue;
    const maxS0 = Math.max(r0.serif?.score ?? -1, r0.sans?.score ?? -1);
    if (maxS0 < 0.28) continue;

    const r1 = evaluateSlotAllStyles(
      ink,
      w,
      h,
      cx0 + pitch,
      cy0 + dyStep,
      dh,
      protos,
      scratchVec,
      false,
    );
    if (!r1) continue;
    const maxS1 = Math.max(r1.serif?.score ?? -1, r1.sans?.score ?? -1);
    if (maxS1 < 0.28) continue;

    // If first two digits are crisp (>= 0.72), allow faint/partially-inked 3rd digit recovery (e.g. dry stamp wheel)
    const allowFaintThird = maxS0 >= 0.72 && maxS1 >= 0.72;
    const r2 = evaluateSlotAllStyles(
      ink,
      w,
      h,
      cx0 + 2 * pitch,
      cy0 + 2 * dyStep,
      dh,
      protos,
      scratchVec,
      allowFaintThird,
    );
    if (!r2) continue;

    const aboveInk = regionInkMean(
      ink,
      w,
      h,
      cx0 - pitch * 0.3,
      cy0 - dh * 1.1,
      cx0 + 2.3 * pitch,
      cy0 - dh * 0.6,
    );
    const belowInk = regionInkMean(
      ink,
      w,
      h,
      cx0 - pitch * 0.3,
      cy0 + dh * 0.6,
      cx0 + 2.3 * pitch,
      cy0 + dh * 1.1,
    );
    const rightInk = regionInkMean(
      ink,
      w,
      h,
      cx0 + 2.55 * pitch,
      cy0 - dh * 0.45,
      cx0 + 3.25 * pitch,
      cy0 + dh * 0.45,
    );

    for (const style of ["serif", "sans"]) {
      const s0 = r0[style];
      const s1 = r1[style];
      const s2 = r2[style];
      if (!s0 || !s1 || !s2) continue;
      if (s0.score < 0.28 || s1.score < 0.28) continue;
      const minThirdFloor = s0.score >= 0.72 && s1.score >= 0.72 ? 0.1 : 0.2;
      if (s2.score < minThirdFloor) continue;

      const code = `${s0.digit}${s1.digit}${s2.digit}`;
      if (code === "000") continue;

      const meanScore = (s0.score + s1.score + s2.score) / 3;
      const minScore = Math.min(s0.score, s1.score, s2.score);
      const minMargin = Math.min(s0.margin, s1.margin, s2.margin);
      const styleBonus = style === "serif" ? 0.02 : 0;
      const total =
        meanScore +
        0.12 * minScore +
        styleBonus -
        0.12 * leftInk -
        0.05 * (aboveInk + belowInk) -
        0.03 * rightInk;

      if (!best || total > best.total) {
        best = {
          code,
          total,
          meanScore,
          minScore,
          minMargin,
          style,
          digitScores: [
            Math.round(s0.score * 1000) / 1000,
            Math.round(s1.score * 1000) / 1000,
            Math.round(s2.score * 1000) / 1000,
          ],
          cx0,
          cy0,
          pitch,
          dyStep,
          dh,
        };
      }
    }
  }

  if (!best || best.meanScore < 0.42) {
    return {
      found: false,
      code: "",
      confidence: 0,
      meanScore: best ? Math.round(best.meanScore * 1000) / 1000 : 0,
      minScore: best ? Math.round(best.minScore * 1000) / 1000 : 0,
      minMargin: best ? Math.round(best.minMargin * 1000) / 1000 : 0,
      needsReview: true,
      style: "",
      digitScores: best ? best.digitScores : [],
      codeBox: null,
    };
  }

  const roi = clampCodeRegion(roiNorm);
  const bx1 = Math.max(0, (best.cx0 - best.pitch * 0.55) / w);
  const bx2 = Math.min(1, (best.cx0 + best.pitch * 2.55) / w);
  const minCy = Math.min(best.cy0, best.cy0 + 2 * best.dyStep);
  const maxCy = Math.max(best.cy0, best.cy0 + 2 * best.dyStep);
  const by1 = Math.max(0, (minCy - best.dh * 0.65) / h);
  const by2 = Math.min(1, (maxCy + best.dh * 0.65) / h);

  const codeBox = {
    x: Math.round((roi.x + bx1 * roi.w) * 10000) / 10000,
    y: Math.round((roi.y + by1 * roi.h) * 10000) / 10000,
    w: Math.round((bx2 - bx1) * roi.w * 10000) / 10000,
    h: Math.round((by2 - by1) * roi.h * 10000) / 10000,
  };

  const confidence = Math.max(
    0,
    Math.min(0.999, best.meanScore * 0.75 + best.minScore * 0.25),
  );
  const needsReview = best.minScore < 0.52 || best.meanScore < 0.64;

  return {
    found: true,
    code: best.code,
    confidence: Math.round(confidence * 1000) / 1000,
    meanScore: Math.round(best.meanScore * 1000) / 1000,
    minScore: Math.round(best.minScore * 1000) / 1000,
    minMargin: Math.round(best.minMargin * 1000) / 1000,
    needsReview,
    style: best.style,
    digitScores: best.digitScores,
    codeBox,
  };
}

export function recognizePaperCodeFromCanvas(
  canvas,
  { codeRegion = DEFAULT_CODE_REGION } = {},
) {
  if (!canvas || !canvas.width || !canvas.height) {
    return recognizePaperCodeFromGray(null, 0, 0);
  }
  const roi = clampCodeRegion(codeRegion);
  const sx = Math.floor(roi.x * canvas.width);
  const sy = Math.floor(roi.y * canvas.height);
  const sw = Math.max(
    24,
    Math.min(canvas.width - sx, Math.round(roi.w * canvas.width)),
  );
  const sh = Math.max(
    24,
    Math.min(canvas.height - sy, Math.round(roi.h * canvas.height)),
  );

  const scale = sw > 460 ? 420 / sw : 1;
  const dw = Math.max(24, Math.round(sw * scale));
  const dh = Math.max(24, Math.round(sh * scale));

  const tmp = document.createElement("canvas");
  tmp.width = dw;
  tmp.height = dh;
  const ctx = tmp.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, dw, dh);
  ctx.drawImage(canvas, sx, sy, sw, sh, 0, 0, dw, dh);
  const imgData = ctx.getImageData(0, 0, dw, dh);
  const gray = rgbaToGray(imgData.data, dw, dh);

  return recognizePaperCodeFromGray(gray, dw, dh, { roiNorm: roi });
}

export function analyzePaperCanvas(
  canvas,
  {
    candidateTemplates = [],
    codeRegion = DEFAULT_CODE_REGION,
    enableCodeScan = true,
  } = {},
) {
  const fingerprint = extractLayoutFingerprintFromCanvas(canvas);
  const sideMatch = candidateTemplates.length
    ? matchTemplateByFingerprint(fingerprint, candidateTemplates)
    : null;
  const codeResult = enableCodeScan
    ? recognizePaperCodeFromCanvas(canvas, { codeRegion })
    : {
        found: false,
        code: "",
        confidence: 0,
        needsReview: false,
        codeBox: null,
      };
  return { fingerprint, sideMatch, codeResult };
}
