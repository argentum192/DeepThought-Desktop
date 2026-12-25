// Generates 100% synthetic sample images for desktop /api/samples endpoints (no real student data or real scans).
// Pure built-in Node (node:zlib) PNG encoder; deterministic output; safe to distribute inside the portable ZIP.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(REPO_ROOT, 'desktop', 'samples');

const CRC_TABLE = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgbPixels) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type truecolor RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 3 + 1;
  const raw = Buffer.alloc(height * stride, 0);
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter None
    rgbPixels.copy(raw, rowStart + 1, y * width * 3, (y + 1) * width * 3);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

class Canvas {
  constructor(w, h, bg = [252, 252, 248]) {
    this.w = w;
    this.h = h;
    this.buf = Buffer.alloc(w * h * 3);
    for (let i = 0; i < w * h; i++) {
      this.buf[i * 3] = bg[0];
      this.buf[i * 3 + 1] = bg[1];
      this.buf[i * 3 + 2] = bg[2];
    }
  }
  dot(x, y, color, thick = 2) {
    const r = Math.max(0, Math.floor(thick / 2));
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        const px = Math.round(x + dx);
        const py = Math.round(y + dy);
        if (px < 0 || py < 0 || px >= this.w || py >= this.h) continue;
        const o = (py * this.w + px) * 3;
        this.buf[o] = color[0];
        this.buf[o + 1] = color[1];
        this.buf[o + 2] = color[2];
      }
    }
  }
  line(x0, y0, x1, y1, color, thick = 2) {
    const dx = x1 - x0;
    const dy = y1 - y0;
    const steps = Math.max(Math.abs(dx), Math.abs(dy), 1);
    for (let i = 0; i <= steps; i++) {
      this.dot(x0 + (dx * i) / steps, y0 + (dy * i) / steps, color, thick);
    }
  }
  box(x, y, w, h, color, thick = 2) {
    this.line(x, y, x + w, y, color, thick);
    this.line(x + w, y, x + w, y + h, color, thick);
    this.line(x + w, y + h, x, y + h, color, thick);
    this.line(x, y + h, x, y, color, thick);
  }
  save(file) {
    fs.writeFileSync(file, encodePng(this.w, this.h, this.buf));
  }
}

// Simple geometric stroke glyphs (not real handwriting) for abstract formula-like patterns.
const GLYPHS = {
  F: [[0, 1, 0, 0], [0, 0, 1, 0], [0, 0.45, 0.8, 0.45]],
  m: [[0, 1, 0, 0.25], [0, 0.35, 0.5, 0.15], [0.5, 0.15, 1, 0.4], [0.5, 0.15, 0.5, 1], [0.5, 0.4, 1, 0.25], [1, 0.25, 1, 1]],
  a: [[0.2, 0.3, 0.8, 0.2], [0.8, 0.2, 0.9, 1], [0.9, 0.5, 0.2, 0.55], [0.2, 0.55, 0.2, 0.9], [0.2, 0.9, 0.9, 0.85]],
  H: [[0, 0, 0, 1], [1, 0, 1, 1], [0, 0.5, 1, 0.5]],
  O: [[0.2, 0, 0.8, 0], [0.8, 0, 1, 0.2], [1, 0.2, 1, 0.8], [1, 0.8, 0.8, 1], [0.8, 1, 0.2, 1], [0.2, 1, 0, 0.8], [0, 0.8, 0, 0.2], [0, 0.2, 0.2, 0]],
  C: [[1, 0.1, 0.2, 0], [0.2, 0, 0, 0.3], [0, 0.3, 0, 0.7], [0, 0.7, 0.2, 1], [0.2, 1, 1, 0.9]],
  e: [[0, 0.5, 1, 0.5], [1, 0.5, 0.9, 0.2], [0.9, 0.2, 0.2, 0.2], [0.2, 0.2, 0, 0.6], [0, 0.6, 0.2, 1], [0.2, 1, 1, 0.95]],
  '=': [[0, 0.35, 1, 0.35], [0, 0.7, 1, 0.7]],
  '+': [[0.5, 0.1, 0.5, 0.9], [0.1, 0.5, 0.9, 0.5]],
  '1': [[0.3, 0.2, 0.6, 0], [0.6, 0, 0.6, 1], [0.3, 1, 0.9, 1]],
  '2': [[0, 0.2, 0.3, 0], [0.3, 0, 0.9, 0.1], [0.9, 0.1, 0.8, 0.4], [0.8, 0.4, 0, 1], [0, 1, 1, 1]],
  '4': [[0.7, 1, 0.7, 0], [0.7, 0, 0, 0.65], [0, 0.65, 1, 0.65]],
  '8': [[0.5, 0, 0.1, 0.2], [0.1, 0.2, 0.5, 0.45], [0.5, 0.45, 0.9, 0.2], [0.9, 0.2, 0.5, 0], [0.5, 0.45, 0, 0.75], [0, 0.75, 0.5, 1], [0.5, 1, 1, 0.75], [1, 0.75, 0.5, 0.45]],
  '(': [[0.8, 0, 0.3, 0.25], [0.3, 0.25, 0.3, 0.75], [0.3, 0.75, 0.8, 1]],
  ')': [[0.2, 0, 0.7, 0.25], [0.7, 0.25, 0.7, 0.75], [0.7, 0.75, 0.2, 1]],
};

function drawTextGlyphs(c, text, x, y, scale, color, spacing = 10, thick = 3) {
  let cx = x;
  for (const ch of text) {
    if (ch === ' ') {
      cx += scale * 0.6;
      continue;
    }
    const segs = GLYPHS[ch] || GLYPHS.O;
    for (const [x0, y0, x1, y1] of segs) {
      c.line(cx + x0 * scale, y + y0 * scale, cx + x1 * scale, y + y1 * scale, color, thick);
    }
    cx += scale + spacing;
  }
}

function makeChemistryPage(file) {
  const c = new Canvas(900, 1260, [253, 252, 247]);
  const ink = [40, 46, 66];
  const rule = [218, 228, 238];
  for (let y = 110; y < 1200; y += 48) c.line(50, y, 850, y, rule, 1);
  c.box(30, 30, 840, 1200, [170, 180, 190], 2);

  // Synthetic problem header and abstract formula strokes (pure geometry)
  drawTextGlyphs(c, '18(4)', 80, 62, 34, [35, 45, 70], 10, 3);
  c.box(65, 50, 330, 62, [185, 192, 205], 1);

  const lines = ['Fe + HCl =', 'H O + C O', '2 4 8 4', 'm a F =', '(2)'];
  for (let row = 0; row < 6; row++) {
    const y0 = 160 + row * 170;
    drawTextGlyphs(c, lines[row % lines.length], 90, y0 + 12, 30, ink, 12, 3);
    c.line(88, y0 + 68, 520, y0 + 62, [90, 96, 110], 2);
    drawTextGlyphs(c, row % 2 === 0 ? 'H O' : 'C O', 95, y0 + 82, 28, [55, 62, 85], 16, 3);
    c.line(300, y0 + 100, 740, y0 + 94, rule, 2);
  }
  c.save(file);
}

function makeSingleQuestion(file, seedText, accent) {
  const c = new Canvas(1000, 380, [254, 253, 250]);
  const rule = [222, 230, 238];
  for (let y = 80; y < 350; y += 70) c.line(30, y, 970, y, rule, 2);
  c.box(20, 20, 960, 340, [190, 198, 206], 2);
  drawTextGlyphs(c, seedText, 70, 70, 44, [36, 44, 64], 18, 4);
  drawTextGlyphs(c, 'H O C O', 75, 205, 36, accent, 20, 3);
  c.save(file);
}

fs.mkdirSync(OUT_DIR, { recursive: true });
makeChemistryPage(path.join(OUT_DIR, 'chemistry-page.png'));
makeSingleQuestion(path.join(OUT_DIR, 'handwritten-1.png'), 'F = ma', [60, 70, 110]);
makeSingleQuestion(path.join(OUT_DIR, 'handwritten-2.png'), 'C + O =', [45, 80, 95]);

fs.writeFileSync(
  path.join(OUT_DIR, 'README.md'),
  '# 合成示例图片\n\n本目录三张 PNG 由 `scripts/generate-sample-images.mjs` 以纯代码几何线条与纯色底纹生成，**100% 合成，不含任何真实学生信息、真实手写扫描或第三方图片素材**，可自由随便携包分发。\n\n接口 ID 保持为 `chemistry-handwritten-page`、`handwritten-1`、`handwritten-2` 不变。\n',
  'utf8',
);
console.log('Generated synthetic samples in', OUT_DIR);
