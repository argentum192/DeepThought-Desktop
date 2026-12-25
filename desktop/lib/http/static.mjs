import { readFile } from 'node:fs/promises';
import path from 'node:path';

export const MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
});

export function createStaticHandler({ publicDir }) {
  const rootDir = path.resolve(publicDir);

  return async function handleStatic(res, url) {
    const rel = ['/', '/daily.html'].includes(url.pathname) ? 'index.html' : decodeURIComponent(url.pathname.slice(1));
    const target = path.resolve(rootDir, rel);
    if (!target.startsWith(rootDir + path.sep) && target !== rootDir) {
      res.writeHead(403).end('Forbidden');
      return;
    }
    try {
      const ext = path.extname(target).toLowerCase();
      const bytes = await readFile(target);
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
      });
      res.end(bytes);
    } catch {
      res.writeHead(404).end('Not Found');
    }
  };
}
