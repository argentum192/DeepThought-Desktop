import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_CODE_REGION,
  FP_WORK_H,
  FP_WORK_W,
  compareLayoutFingerprints,
  extractLayoutFingerprintFromGray,
  matchTemplateByFingerprint,
  normalizePaperCode,
  recognizePaperCodeFromGray,
  sanitizeLayoutFingerprint,
} from '../public/paper-analyzer.js';
import { DIGIT_PROTOTYPES_B64, PROTO_HEIGHT, PROTO_WIDTH } from '../public/digit-prototypes.js';

function drawRect(gray, w, h, x0, y0, rw, rh, val) {
  const x1 = Math.min(w, Math.round(x0 + rw));
  const y1 = Math.min(h, Math.round(y0 + rh));
  for (let y = Math.max(0, Math.round(y0)); y < y1; y++) {
    for (let x = Math.max(0, Math.round(x0)); x < x1; x++) {
      gray[y * w + x] = Math.min(gray[y * w + x], val);
    }
  }
}

function makeSyntheticPage(kind, { shiftX = 0, shiftY = 0, scribble = false } = {}) {
  const w = FP_WORK_W;
  const h = FP_WORK_H;
  const gray = new Uint8Array(w * h).fill(248);

  if (kind === 'front') {
    // Bold centered header banner + 2-column dense multiple choice lines
    drawRect(gray, w, h, 14 + shiftX, 6 + shiftY, 44, 5, 40);
    drawRect(gray, w, h, 10 + shiftX, 14 + shiftY, 50, 2, 70);
    for (let row = 0; row < 12; row++) {
      const y = 20 + row * 5 + shiftY;
      drawRect(gray, w, h, 8 + shiftX, y, 48, 2, 80);
      drawRect(gray, w, h, 68 + shiftX, y, 50, 2, 80);
    }
  } else {
    // Back side: top-left section header, left column big open-response questions, large blank lower-right
    drawRect(gray, w, h, 6 + shiftX, 7 + shiftY, 34, 4, 35);
    for (let row = 0; row < 5; row++) {
      drawRect(gray, w, h, 8 + shiftX, 18 + row * 8 + shiftY, 46, 2, 75);
    }
    drawRect(gray, w, h, 8 + shiftX, 62 + shiftY, 44, 2, 75);
    drawRect(gray, w, h, 68 + shiftX, 12 + shiftY, 46, 2, 75);
    drawRect(gray, w, h, 68 + shiftX, 22 + shiftY, 42, 2, 75);
  }

  if (scribble) {
    // Simulate heavy student handwriting over one column
    drawRect(gray, w, h, 72, 42, 40, 26, 55);
    drawRect(gray, w, h, 24, 30, 18, 12, 65);
  }

  return gray;
}

function makeSyntheticCodeRoi(
  codeStr,
  {
    style = 'serif',
    offsetX = 140,
    offsetY = 55,
    pitch = 24,
    digitH = 30,
    tiltDy = 0,
    addRightTitle = false,
  } = {},
) {
  const w = 416;
  const h = 240;
  const gray = new Uint8Array(w * h).fill(245);
  const protoList = DIGIT_PROTOTYPES_B64[style];

  // Draw each digit scaled into the ROI
  const boxW = digitH * (PROTO_WIDTH / 20);
  const boxH = digitH * (PROTO_HEIGHT / 20);
  for (let k = 0; k < 3; k++) {
    const dChar = codeStr[k];
    const protoEntry = protoList.find((p) => p.digit === dChar);
    assert.ok(protoEntry, `prototype missing for ${style} ${dChar}`);
    const bytes = Buffer.from(protoEntry.b64, 'base64');
    const cx = offsetX + k * pitch;
    const cy = offsetY + k * tiltDy;
    const x0 = Math.round(cx - boxW / 2);
    const y0 = Math.round(cy - boxH / 2);
    const bw = Math.round(boxW);
    const bh = Math.round(boxH);

    for (let py = 0; py < bh; py++) {
      const sy = Math.min(PROTO_HEIGHT - 1, Math.floor((py / bh) * PROTO_HEIGHT));
      for (let px = 0; px < bw; px++) {
        const sx = Math.min(PROTO_WIDTH - 1, Math.floor((px / bw) * PROTO_WIDTH));
        const ink = bytes[sy * PROTO_WIDTH + sx];
        if (ink > 15) {
          const gx = x0 + px;
          const gy = y0 + py;
          if (gx >= 0 && gx < w && gy >= 0 && gy < h) {
            const nextVal = Math.max(20, Math.round(245 - ink * 0.88));
            gray[gy * w + gx] = Math.min(gray[gy * w + gx], nextVal);
          }
        }
      }
    }
  }

  // Optionally place adjacent printed header text to the right (simulating 《海洋化学...)
  if (addRightTitle) {
    drawRect(gray, w, h, offsetX + 2.6 * pitch, offsetY - 14, 150, 26, 65);
  }
  return { w, h, gray };
}

test('normalizePaperCode validates and zero-pads 001-999 strictly', () => {
  assert.equal(normalizePaperCode('1'), '001');
  assert.equal(normalizePaperCode('046'), '046');
  assert.equal(normalizePaperCode(' 999 '), '999');
  assert.equal(normalizePaperCode('000'), '');
  assert.equal(normalizePaperCode('1000'), '');
  assert.equal(normalizePaperCode('abc'), '');
  assert.equal(normalizePaperCode(''), '');
});

test('layout fingerprinting distinguishes Front vs Back accurately under feed shift and heavy handwriting', () => {
  const frontFp = extractLayoutFingerprintFromGray(
    makeSyntheticPage('front'),
    FP_WORK_W,
    FP_WORK_H,
    {
      aspectRatio: 1.448,
    },
  );
  const backFp = extractLayoutFingerprintFromGray(makeSyntheticPage('back'), FP_WORK_W, FP_WORK_H, {
    aspectRatio: 1.448,
  });

  // Fingerprint survives JSON sanitization cleanly
  assert.ok(sanitizeLayoutFingerprint(frontFp));
  assert.ok(sanitizeLayoutFingerprint(backFp));
  assert.equal(sanitizeLayoutFingerprint({ v: 999 }), null);

  const candidates = [
    { id: 'tpl-front', name: '限时作业正面', side: 'front', layoutFingerprint: frontFp },
    { id: 'tpl-back', name: '限时作业背面', side: 'back', layoutFingerprint: backFp },
  ];

  // Test shifted + heavily scribbled front page
  const testFront = extractLayoutFingerprintFromGray(
    makeSyntheticPage('front', { shiftX: 2, shiftY: -2, scribble: true }),
    FP_WORK_W,
    FP_WORK_H,
    { aspectRatio: 1.45 },
  );
  const matchF = matchTemplateByFingerprint(testFront, candidates);
  assert.equal(matchF.matched, true);
  assert.equal(matchF.bestTemplateId, 'tpl-front');
  assert.equal(matchF.bestSide, 'front');
  assert.equal(matchF.ambiguous, false);
  assert.ok(matchF.margin > 0.1, `expected strong margin, got ${matchF.margin}`);

  // Test shifted + heavily scribbled back page
  const testBack = extractLayoutFingerprintFromGray(
    makeSyntheticPage('back', { shiftX: -2, shiftY: 2, scribble: true }),
    FP_WORK_W,
    FP_WORK_H,
    { aspectRatio: 1.44 },
  );
  const matchB = matchTemplateByFingerprint(testBack, candidates);
  assert.equal(matchB.matched, true);
  assert.equal(matchB.bestTemplateId, 'tpl-back');
  assert.equal(matchB.bestSide, 'back');
  assert.equal(matchB.ambiguous, false);

  // Identical candidate templates are properly flagged as ambiguous
  const tied = matchTemplateByFingerprint(testFront, [
    { id: 'a', name: 'A', side: 'front', layoutFingerprint: frontFp },
    { id: 'b', name: 'B', side: 'back', layoutFingerprint: frontFp },
  ]);
  assert.equal(tied.ambiguous, true);
  assert.equal(tied.margin, 0);

  // Aspect ratio mismatch penalizes cross-orientation score
  const portraitFront = extractLayoutFingerprintFromGray(
    makeSyntheticPage('front'),
    FP_WORK_W,
    FP_WORK_H,
    {
      aspectRatio: 0.707,
    },
  );
  const sameOrient = compareLayoutFingerprints(frontFp, frontFp).score;
  const crossOrient = compareLayoutFingerprints(portraitFront, frontFp).score;
  assert.ok(sameOrient > crossOrient + 0.1);
});

test('recognizePaperCodeFromGray accurately reads 001-999 across serif, sans, shift, tilt, and adjacent title', () => {
  const cases = [
    { code: '001', style: 'serif', offsetX: 150, offsetY: 50, tiltDy: 0, addRightTitle: true },
    { code: '046', style: 'serif', offsetX: 135, offsetY: 135, tiltDy: -1, addRightTitle: true },
    { code: '258', style: 'serif', offsetX: 110, offsetY: 90, tiltDy: 1, addRightTitle: false },
    { code: '379', style: 'serif', offsetX: 165, offsetY: 62, tiltDy: 0, addRightTitle: false },
    { code: '409', style: 'sans', offsetX: 120, offsetY: 80, tiltDy: 0, addRightTitle: false },
    { code: '999', style: 'sans', offsetX: 145, offsetY: 110, tiltDy: 0, addRightTitle: true },
  ];

  for (const tc of cases) {
    const { w, h, gray } = makeSyntheticCodeRoi(tc.code, tc);
    const res = recognizePaperCodeFromGray(gray, w, h, { roiNorm: DEFAULT_CODE_REGION });
    assert.equal(res.found, true, `should find ${tc.code}`);
    assert.equal(res.code, tc.code, `expected ${tc.code}, got ${res.code}`);
    assert.equal(res.needsReview, false, `expected confident read for ${tc.code}`);
    assert.ok(res.codeBox && res.codeBox.w > 0 && res.codeBox.h > 0);
  }

  // Blank white ROI returns found=false, needsReview=true
  const blank = new Uint8Array(400 * 220).fill(250);
  const blankRes = recognizePaperCodeFromGray(blank, 400, 220);
  assert.equal(blankRes.found, false);
  assert.equal(blankRes.code, '');
  assert.equal(blankRes.needsReview, true);
});
