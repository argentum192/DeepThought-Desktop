// Generate Deep Thought Windows icon (desktop/windows/deep-thought.ico) from the canonical
// Deep Thought tesseract geometry and brand colors (matches Chrome extension icon-*.png).
// Pure Node (zlib + buffers), zero runtime dependencies.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ICON_SIZES = [16, 24, 32, 48, 64, 128, 256];
const STROKE_ANCHORS = [
  [16, 0.95],
  [32, 1.5],
  [48, 2.25],
  [128, 5.8],
];

const LAYERS = [
  {
    color: [100, 116, 139], // #64748b
    opacity: 0.78,
    segments: [
      [10, 3, 25, 3], [25, 3, 25, 18], [25, 18, 10, 18], [10, 18, 10, 3],
      [3, 10, 10, 3], [18, 10, 25, 3], [18, 25, 25, 18], [3, 25, 10, 18],
      [10, 3, 12, 9], [25, 3, 19, 9], [25, 18, 19, 16], [10, 18, 12, 16],
    ],
  },
  {
    color: [37, 99, 235], // #2563eb
    opacity: 1,
    segments: [
      [12, 9, 19, 9], [19, 9, 19, 16], [19, 16, 12, 16], [12, 16, 12, 9],
      [9, 12, 16, 12], [16, 12, 16, 19], [16, 19, 9, 19], [9, 19, 9, 12],
      [9, 12, 12, 9], [16, 12, 19, 9], [16, 19, 19, 16], [9, 19, 12, 16],
    ],
  },
  {
    color: [15, 23, 42], // #0f172a
    opacity: 1,
    segments: [
      [3, 10, 18, 10], [18, 10, 18, 25], [18, 25, 3, 25], [3, 25, 3, 10],
      [3, 10, 9, 12], [18, 10, 16, 12], [18, 25, 16, 19], [3, 25, 9, 19],
    ],
  },
];

function strokeWidthFor(size) {
  for (let i = 0; i < STROKE_ANCHORS.length - 1; i++) {
    const [s0, w0] = STROKE_ANCHORS[i];
    const [s1, w1] = STROKE_ANCHORS[i + 1];
    if (size >= s0 && size <= s1) return w0 + ((w1 - w0) * (size - s0)) / (s1 - s0);
  }
  const [lastSize, lastW] = STROKE_ANCHORS[STROKE_ANCHORS.length - 1];
  return (lastW * size) / lastSize;
}

function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function renderTesseractRgba(size) {
  const scale = size / 28;
  const halfWidth = strokeWidthFor(size) / 2;
  const aaWidth = 0.55;
  const ssaa = 4;
  const invSampleCount = 1 / (ssaa * ssaa);

  const scaledLayers = LAYERS.map((layer) => ({
    r: layer.color[0] / 255,
    g: layer.color[1] / 255,
    b: layer.color[2] / 255,
    opacity: layer.opacity,
    segments: layer.segments.map(([x1, y1, x2, y2]) => [
      x1 * scale, y1 * scale, x2 * scale, y2 * scale,
    ]),
  }));

  const rgba = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let accR = 0, accG = 0, accB = 0, accA = 0;
      for (let sy = 0; sy < ssaa; sy++) {
        const py = y + (sy + 0.5) / ssaa;
        for (let sx = 0; sx < ssaa; sx++) {
          const px = x + (sx + 0.5) / ssaa;
          let pr = 0, pg = 0, pb = 0, pa = 0;
          for (const layer of scaledLayers) {
            let minD = Infinity;
            for (const [x1, y1, x2, y2] of layer.segments) {
              const d = distToSegment(px, py, x1, y1, x2, y2);
              if (d < minD) minD = d;
            }
            const rawCov = (halfWidth + aaWidth * 0.5 - minD) / aaWidth;
            const cov = rawCov <= 0 ? 0 : rawCov >= 1 ? 1 : rawCov;
            if (cov <= 0) continue;
            const srcA = cov * layer.opacity;
            const invSrcA = 1 - srcA;
            pr = layer.r * srcA + pr * invSrcA;
            pg = layer.g * srcA + pg * invSrcA;
            pb = layer.b * srcA + pb * invSrcA;
            pa = srcA + pa * invSrcA;
          }
          accR += pr; accG += pg; accB += pb; accA += pa;
        }
      }
      const avgA = accA * invSampleCount;
      const offset = (y * size + x) * 4;
      if (avgA > 0) {
        rgba[offset] = Math.round(((accR * invSampleCount) / avgA) * 255);
        rgba[offset + 1] = Math.round(((accG * invSampleCount) / avgA) * 255);
        rgba[offset + 2] = Math.round(((accB * invSampleCount) / avgA) * 255);
        rgba[offset + 3] = Math.round(avgA * 255);
      }
    }
  }
  return rgba;
}

function encodeBmpDib(size, rgba) {
  const maskStride = Math.ceil(size / 32) * 4;
  const xorSize = size * size * 4;
  const maskSize = maskStride * size;
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(size, 4);
  header.writeInt32LE(size * 2, 8);
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);
  header.writeUInt32LE(0, 16);
  header.writeUInt32LE(xorSize + maskSize, 20);
  const xor = Buffer.alloc(xorSize);
  const andMask = Buffer.alloc(maskSize);
  for (let y = 0; y < size; y++) {
    const srcRow = y * size * 4;
    const dstRow = (size - 1 - y) * size * 4;
    for (let x = 0; x < size; x++) {
      const s = srcRow + x * 4;
      const d = dstRow + x * 4;
      xor[d] = rgba[s + 2];
      xor[d + 1] = rgba[s + 1];
      xor[d + 2] = rgba[s];
      xor[d + 3] = rgba[s + 3];
      if (rgba[s + 3] < 128) {
        andMask[(size - 1 - y) * maskStride + (x >> 3)] |= 0x80 >> (x & 7);
      }
    }
  }
  return Buffer.concat([header, xor, andMask]);
}

export function buildBrandIco() {
  const images = ICON_SIZES.map((size) => ({
    size,
    data: encodeBmpDib(size, renderTesseractRgba(size)),
  }));
  const headerSize = 6 + images.length * 16;
  const dir = Buffer.alloc(headerSize);
  dir.writeUInt16LE(0, 0);
  dir.writeUInt16LE(1, 2);
  dir.writeUInt16LE(images.length, 4);
  let offset = headerSize;
  images.forEach((img, i) => {
    const e = 6 + i * 16;
    dir.writeUInt8(img.size === 256 ? 0 : img.size, e);
    dir.writeUInt8(img.size === 256 ? 0 : img.size, e + 1);
    dir.writeUInt8(0, e + 2);
    dir.writeUInt8(0, e + 3);
    dir.writeUInt16LE(1, e + 4);
    dir.writeUInt16LE(32, e + 6);
    dir.writeUInt32LE(img.data.length, e + 8);
    dir.writeUInt32LE(offset, e + 12);
    offset += img.data.length;
  });
  return Buffer.concat([dir, ...images.map((i) => i.data)]);
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  const outPath = fileURLToPath(new URL('../desktop/windows/deep-thought.ico', import.meta.url));
  fs.writeFileSync(outPath, buildBrandIco());
  console.log(`Wrote ${outPath}`);
}
