import { normalizeChatImage } from '../engine/adapters/models/chat-compatible.js';
import { badRequest } from '../public/daily/decision-rules.js';
import {
  MAX_PAGE_SECTIONS,
  MAX_PAGE_SIDE,
} from '../public/daily/vision-strategy.js';

export const SECTION_HINT =
  '收到的图片是同一张扫描页从上到下依次裁出的分区，相邻分区可能有重叠。请联合阅读全页，边缘处结合相邻分区，以完整的作答为准。重叠处为同一作答，按空号去重，每个空只返回一次。';

export const SECTION_POSITION_PROMPT =
  'section 是该空完整作答所在分区的序号（从 1 起）。x,y 是适合画勾叉的位置，选该空作答右端旁边，不要遮住字迹。以所选分区左上角为原点，向右及向下各归一化到 0–1000。无法定位时 section,x,y 均填 -1。缺坐标不影响已确定的分数。';

// Rectangles use the resized page's pixel grid, with exclusive right/bottom edges.
// Never treat a client-provided list of images as arbitrary model attachments.
export function pageImages(page, strategy) {
  if (typeof page === 'string') return { image: page };
  const { width, height, sections } = page ?? {};
  if (
    !strategy ||
    ![width, height].every(
      (v) => Number.isInteger(v) && v > 0 && v <= MAX_PAGE_SIDE,
    ) ||
    !Array.isArray(sections) ||
    sections.length < 2 ||
    sections.length > MAX_PAGE_SECTIONS
  )
    throw badRequest('扫描页或分区数量无效，本页未发送');

  const images = sections.map((section, i) => {
    const { left, right, top, bottom, image } = section ?? {};
    const prev = sections[i - 1];
    if (
      ![left, right, top, bottom].every(Number.isInteger) ||
      left < 0 ||
      left >= right ||
      right > width ||
      top < 0 ||
      top >= bottom ||
      bottom > height ||
      (prev &&
        (left !== prev.left ||
          right !== prev.right ||
          top <= prev.top ||
          top > prev.bottom ||
          bottom <= prev.bottom)) ||
      typeof image !== 'string'
    )
      throw badRequest('扫描页分区边界或顺序无效，本页未发送');
    const part = normalizeChatImage(image);
    if (part.width !== right - left || part.height !== bottom - top)
      throw badRequest('分区图像尺寸与边界不符，本页未发送');
    return part;
  });
  return {
    image: images[0].dataUrl,
    attachments: images
      .slice(1)
      .map(({ mimeType, base64 }) => ({ mimeType, data: base64 })),
    imageLabels: images.map(
      (_, i) => `【同一页 · 从上往下第 ${i + 1}/${images.length} 段】`,
    ),
  };
}

// Map to the same 0–1000 coordinate system as whole-page responses, then use
// the existing score/placement validation and print path.
export function pagePosition(blank, page) {
  if (blank?.x === -1 && blank?.y === -1) return blank;
  const { section, x, y } = blank ?? {};
  const part = Number.isInteger(section) && page.sections[section - 1];
  if (!part || ![x, y].every((v) => Number.isFinite(v) && v >= 0 && v <= 1000))
    throw new Error('分区序号或落笔坐标无效：' + blank?.id);
  return {
    ...blank,
    x: (part.left * 1000 + x * (part.right - part.left)) / page.width,
    y: (part.top * 1000 + y * (part.bottom - part.top)) / page.height,
  };
}
