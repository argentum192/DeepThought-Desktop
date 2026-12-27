import { readFolderImage } from '../../folder-service.mjs';
import { sameFolder } from '../../paths.mjs';
import { validInkRect } from '../../../public/daily/ink-rules.js';
import { readJsonBody, sendJson } from '../io.mjs';

const error = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const limit = 80 * 1024 * 1024;
const importLimit = 24 * 1024 * 1024;

// Last two numbers are the expected line count and zero-based ordinal
// within a question (or the page for a daily scoring sheet).
function validArea(area) {
  return Array.isArray(area) && area.length === 6 && validInkRect(area.slice(0, 4), true) &&
    Number.isInteger(area[4]) && area[4] > 0 && area[4] <= 256 &&
    Number.isInteger(area[5]) && area[5] >= 0 && area[5] < area[4];
}

function validate({ enabled, pages, boxes, areas, targets, folder }, imported) {
  if (enabled !== true) throw error('未启用本地笔迹复核。', 403);
  const layout = areas ?? boxes;
  if (!Array.isArray(pages) || !pages.length || pages.length > 5 ||
      pages.some(p => typeof p?.name !== 'string' || !p.name || !Number.isSafeInteger(p.mtimeMs) ||
        !Number.isSafeInteger(p.size) || p.size <= 0 || ![0, 90, 180, 270].includes(p.rotation ?? 0)) ||
      new Set(pages.map(p => p.name.toLowerCase())).size !== pages.length ||
      (areas !== undefined && boxes !== undefined) ||
      (imported && (folder !== '__local__' || !areas)) ||
      !Array.isArray(layout) || !layout.length || layout.length > 90 ||
      !layout.every(areas ? validArea : rect => validInkRect(rect)) ||
      !Array.isArray(targets) || !targets.length || targets.length > 90 ||
      targets.some(pair => !Array.isArray(pair) || pair.length !== 2 ||
        !pair.every(Number.isInteger) || !pages[pair[0]] || !layout[pair[1]]) ||
      new Set(targets.map(String)).size !== targets.length)
    throw error('笔迹复核的扫描页、裁框或空号无效。');
  if (pages.reduce((sum, p) => sum + p.size, 0) > (imported ? importLimit : limit))
    throw error('单组扫描图过大，请降低分辨率后重试。', 413);
}

// Only a validated, ordered pair of branch transcriptions and their crop may
// cross this boundary. No score/status fields are accepted from the worker.
function publicRows(rows, boxes, targets) {
  const invalid = () => error('本地识别结果不完整，已跳过本组。', 502);
  if (!Array.isArray(rows) || rows.length !== targets.length) throw invalid();
  return rows.map((row, i) => {
    const { ssm, pph, rect } = row || {};
    const [l, t, r, b, count] = boxes[targets[i][1]];
    if (count && row === null) return null;
    if (![ssm, pph].every(v => typeof v === 'string' && v.length <= 256) ||
        !validInkRect(rect, true)) throw invalid();
    if (count) {
      const x = (rect[0] + rect[2]) / 2, y = (rect[1] + rect[3]) / 2;
      if (x < l || x > r || y < t || y > b || rect[3] - rect[1] > .2) throw invalid();
    } else if (rect[0] < l - .003 || rect[1] < t - .003 ||
        rect[2] > r + .003 || rect[3] > b + .003) throw invalid();
    return { ssm, pph, rect };
  });
}

export function registerEduOcrRoutes(router, { store, eduOcr, readScan = readFolderImage }) {
  router.on('GET', '/api/daily/eduocr', async (_req, res) => {
    sendJson(res, 200, await eduOcr.status());
  });
  let working = false;
  async function review(req, res, imported) {
    const body = await readJsonBody(req, { maxBytes: 64 * 1024 + (imported ? importLimit * 4 / 3 : 0) });
    validate(body || {}, imported);
    if (working) throw error('本机正在复核其他试卷，请稍后重试。', 409);
    working = true;
    const controller = new AbortController();
    res.on('close', () => { if (!res.writableEnded) controller.abort(); });
    try {
      const { pages, folder, boxes, areas, targets } = body;
      const source = !imported && (await store.loadConfig()).scanner?.folderPath;
      if (!imported && (!source || typeof folder !== 'string' || !sameFolder(folder, source)))
        throw error('扫描目录已切换，请刷新列表。', 409);
      const state = await eduOcr.status();
      if (!state.ready) throw error(state.message, 503);
      if (areas && !state.automatic) throw error('请更新本地 EduOCR 组件以使用自动定位。', 503);
      const images = [];
      for (const page of pages) {
        if (controller.signal.aborted || res.destroyed) return;
        if (imported) {
          if (typeof page.data !== 'string' || page.data.length !== 4 * Math.ceil(page.size / 3))
            throw error('本地导入的图像数据不完整。');
          const bytes = Buffer.from(page.data, 'base64');
          if (bytes.length !== page.size) throw error('本地导入的图像数据无效。');
          images.push(bytes);
          continue;
        }
        const scan = await readScan(source, page.name, { maxBytes: page.size });
        if (scan.mtimeMs !== page.mtimeMs || scan.bytes.length !== page.size)
          throw error('原图已更新，请刷新扫描目录。', 409);
        images.push(scan.bytes);
      }
      const layout = areas ? { areas, rotations: pages.map(p => p.rotation ?? 0) } : { boxes };
      const rows = await eduOcr.recognize({ images, ...layout, targets }, controller.signal);
      sendJson(res, 200, { rows: publicRows(rows, areas ?? boxes, targets) });
    } finally {
      working = false;
    }
  }
  router.on('POST', '/api/daily/eduocr', (req, res) => review(req, res, false));
  router.on('POST', '/api/eduocr/import', (req, res) => review(req, res, true));
}
