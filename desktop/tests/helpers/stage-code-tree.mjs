// Copy desktop runtime code into a staged package directory (never copies desktop/data, secrets or tests).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
export const DESKTOP_DIR = path.join(REPO_ROOT, 'desktop');

function copyFiltered(src, dst, predicate) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const full = path.join(src, entry.name);
    const target = path.join(dst, entry.name);
    if (entry.isDirectory()) copyFiltered(full, target, predicate);
    else if (entry.isFile() && predicate(full)) fs.copyFileSync(full, target);
  }
}

export function stageCodeTree(targetRoot, { samples = null } = {}) {
  fs.mkdirSync(targetRoot, { recursive: true });
  fs.writeFileSync(path.join(targetRoot, 'package.json'), JSON.stringify({ type: 'module', private: true }), 'utf8');
  fs.mkdirSync(path.join(targetRoot, 'desktop'), { recursive: true });
  fs.copyFileSync(path.join(DESKTOP_DIR, 'server.mjs'), path.join(targetRoot, 'desktop', 'server.mjs'));
  copyFiltered(path.join(DESKTOP_DIR, 'lib'), path.join(targetRoot, 'desktop', 'lib'), (f) => f.endsWith('.mjs'));
  copyFiltered(
    path.join(DESKTOP_DIR, 'public'),
    path.join(targetRoot, 'desktop', 'public'),
    (f) => /\.(js|html|css|json|svg|png)$/.test(f),
  );
  copyDirIfExists(path.join(DESKTOP_DIR, 'engine'), path.join(targetRoot, 'desktop', 'engine'), (f) =>
    /\.(js|json)$/.test(f),
  );
  if (samples && fs.existsSync(path.join(DESKTOP_DIR, 'samples'))) {
    copyDirIfExists(path.join(DESKTOP_DIR, 'samples'), path.join(targetRoot, 'desktop', 'samples'), () => true);
  }
  if (fs.existsSync(path.join(REPO_ROOT, 'start-paper-grader.bat'))) {
    fs.copyFileSync(path.join(REPO_ROOT, 'start-paper-grader.bat'), path.join(targetRoot, 'start-paper-grader.bat'));
    fs.copyFileSync(path.join(REPO_ROOT, '启动试卷阅卷助手.bat'), path.join(targetRoot, '启动试卷阅卷助手.bat'));
  }
  return targetRoot;
}

function copyDirIfExists(src, dst, pred) {
  if (fs.existsSync(src)) copyFiltered(src, dst, pred);
}
