import { planPageSections, SINGLE_IMAGE_AREA } from './adaptive-layout.js';

// Leave room for base64 and the rubric. Re-encode locally before submitting a
// very large scan, never retry a model call with a different representation.
const PNG_BUDGET = 12 * 1024 * 1024;

function encode(canvas, mime) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error('扫描图编码失败，本页未发送'));
      },
      mime,
      0.96,
    );
  });
}

function dataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('扫描图读取失败，本页未发送'));
    reader.readAsDataURL(blob);
  });
}

// Send either one whole image, or one page containing ordered regions. Never
// send both: a server that doesn't understand regions must not grade a fragment.
export async function adaptivePageImage(page) {
  const { width, height } = page;
  if (width * height <= SINGLE_IMAGE_AREA) return page.toDataURL('image/png');
  const regions = planPageSections(
    page.getContext('2d').getImageData(0, 0, width, height),
  );
  const tile = document.createElement('canvas');
  async function render(mime) {
    const blobs = [];
    for (const { left, right, top, bottom } of regions) {
      if (regions.length === 1) {
        blobs.push(await encode(page, mime));
        break;
      }
      tile.width = right - left;
      tile.height = bottom - top;
      tile
        .getContext('2d')
        .drawImage(
          page,
          left,
          top,
          tile.width,
          tile.height,
          0,
          0,
          tile.width,
          tile.height,
        );
      blobs.push(await encode(tile, mime));
    }
    return blobs;
  }
  try {
    let blobs = await render('image/png');
    if (blobs.reduce((s, b) => s + b.size, 0) > PNG_BUDGET)
      blobs = await render('image/jpeg');
    if (blobs.length === 1) return dataUrl(blobs[0]);
    const sections = await Promise.all(
      regions.map(async (r, i) => ({ ...r, image: await dataUrl(blobs[i]) })),
    );
    return { width, height, sections };
  } finally {
    tile.width = 0;
  }
}
