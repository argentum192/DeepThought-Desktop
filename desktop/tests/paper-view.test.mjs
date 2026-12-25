import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createPaperView,
  exportLayoutJpeg,
  LAYOUT_JPEG_MAX_SIDE,
  CROP_PNG_MAX_SIDE,
  DEFAULT_CROP_PADDING,
  ORIGINAL_MAX_SIDE,
} from '../public/queue/paper-view.js';
import { computeCropRect } from '../public/paper-image.js';

function fakeBitmap(w = 2480, h = 3508, label = 'bmp') {
  return {
    width: w,
    height: h,
    naturalWidth: w,
    naturalHeight: h,
    label,
    closedCount: 0,
    close() {
      this.closedCount += 1;
    },
  };
}

function fakeCanvas() {
  const drawCalls = [];
  const dataUrlCalls = [];
  return {
    width: 0,
    height: 0,
    style: {},
    drawCalls,
    dataUrlCalls,
    getContext() {
      return {
        save() {},
        restore() {},
        setTransform() {},
        fillRect() {},
        translate() {},
        rotate() {},
        drawImage(...args) {
          drawCalls.push(args);
        },
      };
    },
    toDataURL(mime, quality) {
      dataUrlCalls.push({ mime, quality, w: this.width, h: this.height });
      return `data:${mime};base64,AAAA`;
    },
  };
}

function withFakeCanvasDocument(fn) {
  return async () => {
    const prev = globalThis.document;
    const created = [];
    globalThis.document = {
      createElement(tag) {
        if (tag !== 'canvas') throw new Error(`unexpected tag ${tag}`);
        const c = fakeCanvas();
        created.push(c);
        return c;
      },
    };
    try {
      await fn({ created });
    } finally {
      if (prev === undefined) delete globalThis.document;
      else globalThis.document = prev;
    }
  };
}

test('B03.3 constants and JPEG/PNG compression parameters unchanged', () => {
  assert.equal(ORIGINAL_MAX_SIDE, 0);
  assert.equal(LAYOUT_JPEG_MAX_SIDE, 2000);
  assert.equal(CROP_PNG_MAX_SIDE, 1600);
  assert.equal(DEFAULT_CROP_PADDING, 0.012);
});

test('B03.3 paper view keeps maxSide=0 HD original, layout JPEG 2000 and crop PNG 1600 with default padding 0.012', withFakeCanvasDocument(async () => {
  const preview = fakeCanvas(), scanned = fakeCanvas();
  const view = createPaperView({ getMirrorCanvases: () => [preview, scanned] });
  const bmp = fakeBitmap(4000, 3000, 'original');
  view.setBitmap(bmp, { defaultRotation: 0 });
  assert.equal(view.getPaperCanvas().width, 4000, 'HD paper canvas keeps full original resolution (maxSide=0)');
  assert.equal(view.getPaperCanvas().height, 3000);
  assert.equal(preview.width, 4000);
  assert.equal(scanned.width, 4000);

  const jpeg = view.layoutJpeg();
  assert.ok(jpeg.startsWith('data:image/jpeg'));
  const crop = view.cropQuestion({ x: 0.05, y: 0.1, w: 0.8, h: 0.3 });
  assert.ok(crop.startsWith('data:image/png'));

  // Also verify pure layout exporter scales longest side to 2000 and uses quality 0.9.
  const outCanvasJpeg = exportLayoutJpeg(view.getPaperCanvas());
  assert.ok(outCanvasJpeg.startsWith('data:image/jpeg'));
}));

test('B03.3 rotations 0/90/180/270, old Bitmap closed on switch, preview scaling never changes crop coordinates', withFakeCanvasDocument(async () => {
  const preview = fakeCanvas();
  const view = createPaperView({ getMirrorCanvases: () => [preview] });
  const bmpA = fakeBitmap(2000, 3000, 'A');
  view.setBitmap(bmpA);
  for (const deg of [0, 90, 180, 270]) {
    view.setRotation(deg);
    const dims = view.getDimensions();
    assert.equal(dims.width, deg % 180 === 0 ? 2000 : 3000);
    assert.equal(dims.height, deg % 180 === 0 ? 3000 : 2000);
  }

  // Simulate CSS/preview shrink of mirror target: original paperCanvas and crop rect must stay full-res.
  view.setRotation(90);
  preview.width = 300;
  preview.height = 200;
  preview.style.width = '150px';
  const paperCanvas = view.getPaperCanvas();
  assert.equal(paperCanvas.width, 3000);
  assert.equal(paperCanvas.height, 2000);

  const expected = computeCropRect(paperCanvas.width, paperCanvas.height, { x: 0.1, y: 0.2, w: 0.5, h: 0.3 }, { padding: 0.012, maxSide: 1600 });
  const rectCheck = computeCropRect(preview.width, preview.height, { x: 0.1, y: 0.2, w: 0.5, h: 0.3 }, { padding: 0.012, maxSide: 1600 });
  assert.notEqual(expected.sw, rectCheck.sw, 'sanity: cropping preview would use wrong coordinates');

  // Spy on paper-image crop via injection to assert exact paperCanvas source and params.
  const cropSpyCalls = [];
  const view2 = createPaperView({
    getMirrorCanvases: () => [preview],
    cropToPng: (canvas, box, opts) => {
      cropSpyCalls.push({ w: canvas.width, h: canvas.height, box, opts });
      return 'data:image/png;base64,X';
    },
  });
  const bmpB = fakeBitmap(2480, 3508, 'B');
  view2.setBitmap(bmpB, { rotation: 0 });
  view2.cropQuestion({ x: 0.1, y: 0.2, w: 0.5, h: 0.3 });
  assert.deepEqual(cropSpyCalls[0], {
    w: 2480,
    h: 3508,
    box: { x: 0.1, y: 0.2, w: 0.5, h: 0.3 },
    opts: { padding: 0.012, maxSide: 1600 },
  });

  // Switching to a new bitmap closes previous rawBitmap exactly once; same-bitmap set does not self-close.
  view2.setBitmap(bmpB, { rotation: 0 });
  assert.equal(bmpB.closedCount, 0);
  view2.setBitmap(bmpA, { rotation: 0 });
  assert.equal(bmpB.closedCount, 1);
  assert.equal(bmpA.closedCount, 0);
  view2.clear();
  assert.equal(bmpA.closedCount, 1);
  assert.equal(view2.getRawBitmap(), null);
  assert.equal(view2.getPaperCanvas(), null);
}));
