import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  findReference,
  matchInk,
  referenceFor,
} from '../public/daily/registration-match.js';
import {
  fitAnchorPair,
  makeRegistration,
  transformPoint,
  withRegistration,
} from '../public/daily/registration.js';
import {
  buildDailyMaskPdfBytes,
  positionBlanks,
} from '../public/daily/output.js';

const paper = { width: 210, height: 297 };
const w = 420,
  h = 594;
// Printed strokes, with a separate choice of handwriting on each scan.
function sample(seed, hand = 1) {
  const ink = new Float32Array(w * h);
  const random = () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const line = (x, y, width, height) => {
    for (let j = 0; j < height; j++)
      ink.fill(1, (y + j) * w + x, (y + j) * w + x + width);
  };
  for (let y = 24; y < h - 22; y += 18) {
    const end = 260 + Math.floor(random() * 134);
    for (let x = 21; x < end; x += 10) {
      if (random() < 0.14) continue;
      line(x, y + Math.floor(random() * 8), 7, 2);
      line(x + Math.floor(random() * 7), y, 2, 9);
      if (random() < 0.58) line(x + 3, y + Math.floor(random() * 6), 4, 1);
    }
  }
  seed = hand;
  for (let j = 0; j < 150; j++)
    line(
      24 + Math.floor(random() * 365),
      25 + Math.floor(random() * 522),
      11,
      2,
    );
  return ink;
}
function scan(ink, dx, dy, angle) {
  const output = new Float32Array(ink.length);
  const c = Math.cos((angle * Math.PI) / 180);
  const s = Math.sin((angle * Math.PI) / 180);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const a = x - w / 2 - dx * 2,
        b = y - h / 2 - dy * 2;
      const i = Math.round(a * c + b * s + w / 2),
        j = Math.round(-a * s + b * c + h / 2);
      if (i >= 0 && i < w && j >= 0 && j < h)
        output[y * w + x] = ink[j * w + i];
    }
  return output;
}

test('同面样卷局部相关与整页重叠校验可识别独立笔迹下的平移、正负转角', () => {
  const printed = sample(20, 13);
  const second = sample(20, 56);
  for (const [dx, dy, angle] of [
    [0, 0, 0],
    [3, -1, 1.5],
    [-4, 3, -1.6],
    [2, 2, 2],
    [8, 10, 0],
  ]) {
    const fit = matchInk(printed, scan(second, dx, dy, angle), w, h, paper);
    assert.ok(fit.count >= 8);
    assert.ok(Math.abs(fit.dx - dx) < 0.2);
    assert.ok(Math.abs(fit.dy - dy) < 0.2);
    assert.ok(Math.abs(fit.angle - angle) < 0.15);
    assert.ok(fit.rms < 0.35);
  }
});

test('空白、重复网格、同题头不同内页、其他版面和超出范围均拒绝自动建议', () => {
  const printed = sample(20, 13);
  const header = sample(4);
  header.set(printed.subarray(0, h * w * 0.25));
  const grid = new Float32Array(w * h);
  for (let i = 0; i < grid.length; i++)
    if ((i % w) % 12 === 2 || Math.floor(i / w) % 15 === 3) grid[i] = 1;
  const empty = new Float32Array(w * h);
  for (const [a, b] of [
    [grid, grid],
    [empty, empty],
    [printed, header],
    [printed, sample(151)],
    [printed, scan(printed, 20, 0, 0)],
  ]) {
    assert.throws(() => matchInk(a, b, w, h, paper), /依据不足/);
  }
});

test('样卷必须是原目录内另一张未被替换的同面扫描，外部预设无样卷时不猜测', () => {
  const p = { name: 'sample.png', size: 10, mtimeMs: 1234, side: 'front' };
  const target = { ...p, name: 'target.png' };
  const preset = { A: [0.2, 0.4] };
  const ref = referenceFor(p, preset);
  assert.equal(findReference(target, [p, target], preset, ref), p);
  assert.equal(findReference(p, [p, target], preset, ref), null);
  assert.equal(
    findReference({ ...target, side: 'back' }, [p, target], preset, ref),
    null,
  );
  assert.equal(findReference(target, [p], { A: [0.4, 0.2] }, ref), null);
  assert.equal(findReference(target, [p], preset, null), null);
  for (const patch of [{ mtimeMs: 2 }, { side: 'back' }, { size: 11 }])
    assert.equal(
      findReference(target, [{ ...p, ...patch }], preset, ref),
      null,
    );
});

test('双点拟合使用物理纸张比例，拒绝过近、比例不符、次序颠倒、异常角度', () => {
  const from = [
    [0.25, 0.22],
    [0.73, 0.87],
  ];
  const given = { ...paper, dx: 4, dy: -2, angle: 2.5 };
  const to = from.map((p) => transformPoint(p, given));
  const fit = fitAnchorPair(from, to, paper);
  for (const key of ['angle', 'dx', 'dy'])
    assert.ok(Math.abs(fit[key] - given[key]) < 1e-9);
  assert.ok(fit.residual < 1e-9);
  assert.throws(
    () => fitAnchorPair([from[0], [0.251, 0.221]], to, paper),
    /间距太短/,
  );
  assert.throws(
    () => fitAnchorPair(from, [to[0], [0.5, 0.5]], paper),
    /间距变化过大/,
  );
  assert.throws(
    () => fitAnchorPair(from, [...to].reverse(), paper),
    /取点|选点/,
  );
  assert.throws(
    () =>
      fitAnchorPair(
        from,
        [
          [0, 0],
          [NaN, NaN],
        ],
        paper,
      ),
    /选择/,
  );
  assert.throws(
    () => makeRegistration([], paper, { ...fit, angle: 11 }),
    /转角/,
  );
});

test('旧记录补预设后独立保存校准，替换同面预设不二次变换，纸张变化须重校', () => {
  const raw = [
    { id: '__proto__', max: 2, score: 1, x: null, y: null },
    { id: '2', score: 0, max: 2, x: 0.5, y: 0.5, moved: true },
  ];
  const preset = Object.fromEntries([
    ['__proto__', [0.2, 0.3]],
    ['2', [0.1, 0.1]],
  ]);
  const base = positionBlanks(raw, preset);
  const saved = withRegistration(
    raw,
    makeRegistration(base, paper, { dx: 4, dy: 2, angle: 1 }),
  );
  const fitted = positionBlanks(saved, preset);
  assert.deepEqual(positionBlanks(fitted, preset), fitted);
  assert.deepEqual(
    positionBlanks(saved, Object.fromEntries([['__proto__', [0.8, 0.6]]])),
    fitted,
  );
  assert.deepEqual(fitted[1], raw[1]);
  assert.equal(raw[0].x, null);
  const options = {
    pages: [{ name: 'x', side: 'front' }],
    records: new Map([['x', saved]]),
    positions: { front: preset },
    all: false,
    dimensions: paper,
  };
  assert.ok(buildDailyMaskPdfBytes(options).length);
  assert.throws(
    () =>
      buildDailyMaskPdfBytes({
        ...options,
        dimensions: { width: 216, height: 279 },
      }),
    /尺寸已改变/,
  );
});
