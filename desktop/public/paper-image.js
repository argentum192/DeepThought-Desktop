// Direct HD Scanned Paper Image Utilities (pure JS, zero external dependencies).
// Renders full-resolution scanned exam sheets directly with optional 90-degree rotation
// and crops normalized question regions directly from the original HD canvas.

export function clampBox(box) {
  const x = Math.max(0, Math.min(0.98, Number(box?.x) || 0));
  const y = Math.max(0, Math.min(0.98, Number(box?.y) || 0));
  const w = Math.max(0.02, Math.min(1 - x, Number(box?.w) || 0.1));
  const h = Math.max(0.02, Math.min(1 - y, Number(box?.h) || 0.1));
  return { x, y, w, h };
}

export function normalizeRotation(deg) {
  const n = Number(deg);
  if (!Number.isFinite(n)) return 0;
  return (((Math.round(n / 90) * 90) % 360) + 360) % 360;
}

export function computeRotatedDimensions(width, height, rotation = 0, { maxSide = 0 } = {}) {
  const rot = normalizeRotation(rotation);
  const swapped = rot === 90 || rot === 270;
  let outW = Math.max(1, Number(swapped ? height : width) || 1);
  let outH = Math.max(1, Number(swapped ? width : height) || 1);
  if (maxSide > 0) {
    const longest = Math.max(outW, outH);
    if (longest > maxSide) {
      const scale = maxSide / longest;
      outW = Math.max(1, Math.round(outW * scale));
      outH = Math.max(1, Math.round(outH * scale));
    }
  }
  return { width: Math.round(outW), height: Math.round(outH), rotation: rot };
}

export function computeCropRect(
  canvasWidth,
  canvasHeight,
  box,
  { padding = 0.012, maxSide = 1600 } = {},
) {
  const b = clampBox(box);
  const pad = Math.max(0, Math.min(0.1, Number(padding) || 0));
  const x1 = Math.max(0, b.x - pad);
  const y1 = Math.max(0, b.y - pad);
  const x2 = Math.min(1, b.x + b.w + pad);
  const y2 = Math.min(1, b.y + b.h + pad);

  const sx = Math.floor(x1 * canvasWidth);
  const sy = Math.floor(y1 * canvasHeight);
  const sw = Math.max(16, Math.min(canvasWidth - sx, Math.round((x2 - x1) * canvasWidth)));
  const sh = Math.max(16, Math.min(canvasHeight - sy, Math.round((y2 - y1) * canvasHeight)));

  const scale = maxSide > 0 ? Math.min(1, maxSide / Math.max(sw, sh)) : 1;
  const dw = Math.max(16, Math.round(sw * scale));
  const dh = Math.max(16, Math.round(sh * scale));

  return { sx, sy, sw, sh, dw, dh };
}

/**
 * Draw an ImageBitmap / HTMLCanvasElement / HTMLImageElement directly onto a canvas
 * at full scanned resolution (or optional maxSide cap) with lossless 0/90/180/270 rotation.
 */
export function renderPaperToCanvas(
  source,
  targetCanvas = null,
  { rotation = 0, maxSide = 0 } = {},
) {
  const sw = source.naturalWidth || source.width;
  const sh = source.naturalHeight || source.height;
  if (!sw || !sh) throw new Error('试卷图片尺寸无效');

  const {
    width: dw,
    height: dh,
    rotation: rot,
  } = computeRotatedDimensions(sw, sh, rotation, { maxSide });
  const canvas = targetCanvas || document.createElement('canvas');
  canvas.width = dw;
  canvas.height = dh;

  const ctx = canvas.getContext('2d');
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, dw, dh);
  if (rot === 90) {
    ctx.translate(dw, 0);
    ctx.rotate(Math.PI / 2);
    ctx.drawImage(source, 0, 0, dh, dw);
  } else if (rot === 180) {
    ctx.translate(dw, dh);
    ctx.rotate(Math.PI);
    ctx.drawImage(source, 0, 0, dw, dh);
  } else if (rot === 270) {
    ctx.translate(0, dh);
    ctx.rotate(-Math.PI / 2);
    ctx.drawImage(source, 0, 0, dh, dw);
  } else {
    ctx.drawImage(source, 0, 0, dw, dh);
  }
  ctx.restore();
  return canvas;
}

/**
 * Export a full-paper JPEG data URL sized cleanly for AI layout detection or rubric context.
 */
export function exportFullPaperJpeg(paperCanvas, { maxSide = 2000, quality = 0.9 } = {}) {
  const sw = paperCanvas.width;
  const sh = paperCanvas.height;
  const longest = Math.max(sw, sh);
  if (longest <= maxSide) {
    return paperCanvas.toDataURL('image/jpeg', quality);
  }
  const scale = maxSide / longest;
  const out = document.createElement('canvas');
  out.width = Math.max(1, Math.round(sw * scale));
  out.height = Math.max(1, Math.round(sh * scale));
  const ctx = out.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.drawImage(paperCanvas, 0, 0, out.width, out.height);
  return out.toDataURL('image/jpeg', quality);
}

/**
 * Crop a normalized question box `{ x, y, w, h }` directly from the original HD paper canvas
 * into a crisp PNG data URL ready for src/adapters/models/.
 */
export function cropQuestionPng(paperCanvas, box, { padding = 0.012, maxSide = 1600 } = {}) {
  const { sx, sy, sw, sh, dw, dh } = computeCropRect(paperCanvas.width, paperCanvas.height, box, {
    padding,
    maxSide,
  });

  const crop = document.createElement('canvas');
  crop.width = dw;
  crop.height = dh;
  const ctx = crop.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, dw, dh);
  ctx.drawImage(paperCanvas, sx, sy, sw, sh, 0, 0, dw, dh);
  return crop.toDataURL('image/png');
}
