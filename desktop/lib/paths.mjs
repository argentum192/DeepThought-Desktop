import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DESKTOP_DIR = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
export const PROJECT_ROOT = path.resolve(DESKTOP_DIR, '..');
export const DATA_DIR = path.join(DESKTOP_DIR, 'data');

/**
 * Strip outer whitespace/quotes and normalize separators for native Windows paths.
 * Never converts POSIX/mount paths, never resolves relative paths to cwd.
 */
export function normalizeLocalPath(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const trimmed = raw
    .trim()
    .replace(/^"([\s\S]*)"$/, '$1')
    .replace(/^'([\s\S]*)'$/, '$1')
    .trim();
  if (!trimmed) return '';
  // Forward-slash UNC (//server/share/...) -> native backslash UNC
  if (/^\/\/[^/]+\/+[^/]+/.test(trimmed)) {
    return path.win32.normalize(trimmed.replaceAll('/', '\\'));
  }
  if (/^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\')) {
    return path.win32.normalize(trimmed);
  }
  return trimmed;
}

/**
 * Strict native Windows absolute path check: drive-absolute C:\... or UNC \\server\share\...
 * Rejects bare drive C:, drive-relative C:foo, root-relative \foo, relative paths and POSIX paths.
 */
export function isWindowsAbsolutePath(raw) {
  const s = normalizeLocalPath(raw);
  if (!s) return false;
  if (s.startsWith('\\\\')) return true;
  return /^[A-Za-z]:\\/.test(s);
}

/**
 * Case-insensitive native folder identity comparison that never falls back to cwd.
 */
export function sameFolder(left, right) {
  const l = normalizeLocalPath(left);
  const r = normalizeLocalPath(right);
  if (!isWindowsAbsolutePath(l) || !isWindowsAbsolutePath(r)) return false;
  const a = path.win32.resolve(l);
  const b = path.win32.resolve(r);
  return path.win32.relative(a, b) === '';
}

/**
 * Production desktop entry supports only native Windows.
 */
export function checkProductionPlatform(platform = process.platform) {
  if (platform !== 'win32') {
    throw new Error(`桌面阅卷台仅支持 Windows 原生环境（win32）运行，当前平台为 ${platform}。`);
  }
  return true;
}
