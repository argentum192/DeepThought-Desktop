// Owns the raw ImageBitmap, rotation, full-resolution HD paper canvas and preview mirrors.
// Reuses paper-image.js; compression parameters are intentionally unchanged in B03.3.

import {
  cropQuestionPng,
  exportFullPaperJpeg,
  normalizeRotation,
  renderPaperToCanvas,
} from '../paper-image.js';

export const ORIGINAL_MAX_SIDE = 0;
export const LAYOUT_JPEG_MAX_SIDE = 2000;
export const CROP_PNG_MAX_SIDE = 1600;
export const DEFAULT_CROP_PADDING = 0.012;

export function exportLayoutJpeg(paperCanvas, { quality = 0.9 } = {}) {
  return exportFullPaperJpeg(paperCanvas, { maxSide: LAYOUT_JPEG_MAX_SIDE, quality });
}

export function createPaperView({
  getMirrorCanvases = () => [],
  renderToCanvas = renderPaperToCanvas,
  cropToPng = cropQuestionPng,
  exportToJpeg = exportFullPaperJpeg,
  onRendered = () => {},
} = {}) {
  let rawBitmap = null;
  let paperRotation = 0;
  let paperCanvas = null;

  function renderCurrent() {
    if (!rawBitmap) return null;
    paperCanvas = renderToCanvas(rawBitmap, null, {
      rotation: paperRotation,
      maxSide: ORIGINAL_MAX_SIDE,
    });
    for (const target of getMirrorCanvases() || []) {
      if (!target) continue;
      target.width = paperCanvas.width;
      target.height = paperCanvas.height;
      target.getContext('2d').drawImage(paperCanvas, 0, 0);
    }
    onRendered({ width: paperCanvas.width, height: paperCanvas.height, rotation: paperRotation });
    return paperCanvas;
  }

  function setBitmap(bitmap, { rotation = null, defaultRotation = 0 } = {}) {
    if (rawBitmap && rawBitmap !== bitmap) rawBitmap.close?.();
    rawBitmap = bitmap || null;
    paperRotation = normalizeRotation(rotation !== null && rotation !== undefined ? rotation : defaultRotation);
    return renderCurrent();
  }

  function setRotation(deg) {
    paperRotation = normalizeRotation(deg);
    renderCurrent();
    return paperRotation;
  }

  function rotateBy(deltaDeg = 90) {
    return setRotation(paperRotation + deltaDeg);
  }

  function cropQuestion(box, { padding = DEFAULT_CROP_PADDING, canvas = paperCanvas } = {}) {
    if (!canvas) return '';
    return cropToPng(canvas, box, { padding, maxSide: CROP_PNG_MAX_SIDE });
  }

  function layoutJpeg({ quality = 0.9, canvas = paperCanvas } = {}) {
    if (!canvas) return '';
    return exportToJpeg(canvas, { maxSide: LAYOUT_JPEG_MAX_SIDE, quality });
  }

  function clear() {
    if (rawBitmap) rawBitmap.close?.();
    rawBitmap = null;
    paperCanvas = null;
    paperRotation = 0;
  }

  return {
    setBitmap,
    setRotation,
    rotateBy,
    renderCurrent,
    cropQuestion,
    layoutJpeg,
    clear,
    dispose: clear,
    getRawBitmap: () => rawBitmap,
    getPaperCanvas: () => paperCanvas,
    getRotation: () => paperRotation,
    getDimensions: () => ({
      width: paperCanvas?.width || 0,
      height: paperCanvas?.height || 0,
      rotation: paperRotation,
    }),
  };
}
