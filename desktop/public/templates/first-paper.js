import { scanOrder, singleScanSide } from '../scan-order.js';
import { AI_AUTO_TEMPLATE, AUTO_MATCH_TEMPLATE } from '../queue/selectors.js';
import { isDemoTemplate, usesDemoTemplate } from './choice.js';

export function templateForSide({ id, scanner, templates }, side) {
  const key = id === AUTO_MATCH_TEMPLATE ? scanner[side + 'TemplateId'] : id;
  return templates.find((template) => template.id === key);
}

export function samplePages(queue, mode, eligible = () => true) {
  // Recompute the physical order before choosing any pages to preview. In a
  // resumed batch an already scored page must never be sent for AI detection.
  const pages = scanOrder(queue, mode);
  const sides = new Set();
  return pages.filter((page) => {
    if (sides.has(page.side) || !eligible(page)) return false;
    sides.add(page.side);
    return true;
  });
}

export function describeScanOrder(queue, mode) {
  const pages = scanOrder(queue, mode);
  const single = singleScanSide(mode);
  const sides = single ? [single] : ['front', 'back'];
  const total = Math.ceil(pages.length / sides.length);
  const rows = [];
  for (let i = 0; i < Math.min(total, 2); i++) {
    const group = pages.slice(i * sides.length, (i + 1) * sides.length);
    rows.push(sides.map(side => group.find(page => page.side === side)?.name || '缺页'));
  }
  const missing = !single && pages.length % 2 ? sides.find(s => s !== pages.at(-1).side) : '';
  return { total, sides, rows, missing };
}

export function previewRotation(input, page) {
  return (page.key === input.activeFileKey ? input.activeRotation : undefined)
    ?? input.scanner.rotation ?? 0;
}

export function checkFirstPaper(input, pages) {
  if (!pages.length) return { error: '当前队列没有可核对的样页。' };
  if (!input.id) return { error: '请选择试卷模板、正反模板或 AI 自动切题。' };
  if (input.id === AI_AUTO_TEMPLATE) return { ai: true };
  let demo = false;
  for (const page of pages) {
    const tpl = templateForSide(input, page.side);
    if (!tpl?.questions?.length) {
      return { error: '请为' + (page.side === 'front' ? '正面' : '背面') + '选择含题框的模板。' };
    }
    if (isDemoTemplate(tpl.id)) demo = true;
  }
  return { demo };
}

export function firstPaperSignature(input) {
  const { folderKey, queue, scanner, id, configVersion } = input;
  const cover = queue.slice(0, singleScanSide(scanner.firstSide) ? 1 : 2);
  return JSON.stringify([
    folderKey, id, scanner.firstSide, scanner.rotation || 0, scanner.cropPadding ?? 0.012,
    configVersion,
    cover.map((page) => [
      page.key, page.name, page.size, page.mtimeMs, page.side, previewRotation(input, page),
      templateForSide(input, page.side),
    ]),
  ]);
}

// Keep the original question definitions and scoring rules intact. A template
// adjustment applies to its physical side only. AI detections belong to one scan.
export function checkedQuestions(input, page, approval) {
  if (!approval || !page) return;
  if (input.id === AI_AUTO_TEMPLATE) {
    const item = approval.ai?.find((p) => p.key === page.key && p.mtimeMs === page.mtimeMs &&
      p.size === page.size && p.side === page.side && p.rotation === previewRotation(input, page));
    return item && structuredClone(item.questions);
  }
  const boxes = approval.boxes?.[page.side];
  const questions = templateForSide(input, page.side)?.questions;
  if (!questions?.length || boxes?.length !== questions.length) return;
  return questions.map((q, i) => ({ ...q, box: { ...boxes[i] } }));
}

async function digest(value) {
  const hash = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function createFirstPaperMemory() {
  const checked = new Map();
  async function read(input) {
    const signature = firstPaperSignature(input);
    const current = checked.get(input.folderKey);
    if (current?.signature === signature) return current.approval;
    if (input.folderKey === '__local__' || input.id === AI_AUTO_TEMPLATE || usesDemoTemplate(input.id, input.scanner)) return;
    try {
      const key = 'paper.checked.v1.' + await digest(input.folderKey);
      const saved = JSON.parse(globalThis.localStorage.getItem(key));
      if (!saved || saved.signature !== await digest(signature)) return;
      for (const page of input.queue.slice(0, singleScanSide(input.scanner.firstSide) ? 1 : 2)) {
        const boxes = saved.boxes?.[page.side];
        if (!Array.isArray(boxes) || boxes.length !== templateForSide(input, page.side)?.questions.length ||
            !boxes.every(b => [b?.x, b?.y, b?.w, b?.h].every(Number.isFinite) &&
              b.x >= 0 && b.y >= 0 && b.w > 0 && b.h > 0 && b.x + b.w <= 1 && b.y + b.h <= 1)) return;
      }
      return { boxes: saved.boxes };
    } catch {
      // Storage unavailable or invalid. Fail closed and ask for a fresh preview.
    }
  }
  async function write(input, approval) {
    const signature = firstPaperSignature(input);
    const demo = usesDemoTemplate(input.id, input.scanner);
    checked.set(input.folderKey, { signature, approval, demo });
    if (input.folderKey === '__local__' || input.id === AI_AUTO_TEMPLATE || demo) return;
    try {
      // No file names, folder paths, images, text, model output or credentials.
      const key = 'paper.checked.v1.' + await digest(input.folderKey);
      globalThis.localStorage.setItem(key, JSON.stringify({
        signature: await digest(signature), boxes: approval.boxes,
      }));
    } catch {
      // In-memory acknowledgement is still valid for this window.
    }
  }
  function forgetDemo() {
    for (const [key, entry] of checked) if (entry.demo) checked.delete(key);
  }
  return { read, write, forgetDemo };
}
