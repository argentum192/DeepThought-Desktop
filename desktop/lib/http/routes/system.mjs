import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { DESKTOP_DIR } from '../../paths.mjs';
import { DESKTOP_VERSION } from '../../version.mjs';
import { listBuiltinTaskPacks } from '../../task-factory.mjs';
import { sendJson } from '../io.mjs';

const SAMPLE_FILES = {
  'chemistry-handwritten-page': {
    file: path.join(DESKTOP_DIR, 'samples', 'chemistry-page.png'),
    mime: 'image/png',
    label: '化学合成示例页（18(4)）',
  },
  'handwritten-1': {
    file: path.join(DESKTOP_DIR, 'samples', 'handwritten-1.png'),
    mime: 'image/png',
    label: '合成手写单题样例 1',
  },
  'handwritten-2': {
    file: path.join(DESKTOP_DIR, 'samples', 'handwritten-2.png'),
    mime: 'image/png',
    label: '合成手写单题样例 2',
  },
};

export function registerSystemRoutes(router, { store }) {
  router.on('GET', '/api/health', (req, res) => {
    return sendJson(res, 200, {
      ok: true,
      app: 'gemini-paper-grader-desktop',
      version: DESKTOP_VERSION,
      platform: process.platform,
    });
  });

  router.on('GET', '/api/task-packs', (req, res) => {
    return sendJson(res, 200, { taskPacks: listBuiltinTaskPacks() });
  });

  router.on('GET', '/api/samples', (req, res) => {
    return sendJson(res, 200, {
      samples: Object.entries(SAMPLE_FILES).map(([id, s]) => ({
        id,
        label: s.label,
        url: `/api/samples/${id}`,
      })),
    });
  });

  router.prefix('GET', '/api/samples/', async (req, res, url) => {
    const id = url.pathname.slice('/api/samples/'.length);
    const entry = SAMPLE_FILES[id];
    if (!entry) return sendJson(res, 404, { error: '示例文件不存在' });
    try {
      const bytes = await readFile(entry.file);
      res.writeHead(200, { 'Content-Type': entry.mime, 'Cache-Control': 'no-cache' });
      return res.end(bytes);
    } catch {
      return sendJson(res, 404, { error: '示例图片文件未找到' });
    }
  });

  router.on('GET', '/api/history', async (req, res) => {
    const history = await store.loadHistory(50);
    return sendJson(res, 200, { history });
  });
}
