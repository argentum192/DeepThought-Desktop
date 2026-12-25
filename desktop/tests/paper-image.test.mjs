import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clampBox,
  computeCropRect,
  computeRotatedDimensions,
  normalizeRotation,
} from '../public/paper-image.js';

test('normalizeRotation snaps angles cleanly to 0/90/180/270', () => {
  assert.equal(normalizeRotation(0), 0);
  assert.equal(normalizeRotation(90), 90);
  assert.equal(normalizeRotation(270), 270);
  assert.equal(normalizeRotation(360), 0);
  assert.equal(normalizeRotation(-90), 270);
  assert.equal(normalizeRotation('180'), 180);
  assert.equal(normalizeRotation('invalid'), 0);
});

test('computeRotatedDimensions swaps axes at 90/270 and respects optional maxSide', () => {
  assert.deepEqual(computeRotatedDimensions(2480, 3508, 0), {
    width: 2480,
    height: 3508,
    rotation: 0,
  });
  assert.deepEqual(computeRotatedDimensions(2480, 3508, 90), {
    width: 3508,
    height: 2480,
    rotation: 90,
  });
  assert.deepEqual(computeRotatedDimensions(2480, 3508, 270, { maxSide: 1754 }), {
    width: 1754,
    height: 1240,
    rotation: 270,
  });
});

test('clampBox and computeCropRect crop HD regions directly with padding and maxSide cap', () => {
  const clamped = clampBox({ x: -0.2, y: 0.95, w: 2, h: 0.5 });
  assert.equal(clamped.x, 0);
  assert.equal(clamped.y, 0.95);
  assert.equal(clamped.w, 1);
  assert.ok(Math.abs(clamped.h - 0.05) < 1e-9);

  // Full HD A4 scan (2480 x 3508), crop middle band directly
  const rect = computeCropRect(
    2480,
    3508,
    { x: 0.05, y: 0.2, w: 0.9, h: 0.3 },
    { padding: 0.01, maxSide: 1600 },
  );
  assert.equal(rect.sx, Math.floor(0.04 * 2480));
  assert.equal(rect.sy, Math.floor(0.19 * 3508));
  assert.equal(rect.sw, Math.round(0.92 * 2480));
  assert.equal(rect.sh, Math.round(0.32 * 3508));
  // Longest cropped edge should be scaled down cleanly to maxSide=1600
  assert.equal(rect.dw, 1600);
  assert.ok(rect.dh > 700 && rect.dh < 900);
});
