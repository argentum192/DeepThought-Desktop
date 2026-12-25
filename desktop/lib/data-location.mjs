// Program-relative data directory writability probing and browser Profile conventions.
// Never silently switches to an empty fallback directory when the default location is read-only or locked.

import { mkdir, open, unlink } from 'node:fs/promises';
import crypto from 'node:crypto';
import path from 'node:path';

export const FIVE_DATA_JSON_FILES = Object.freeze([
  'config.json',
  'templates.json',
  'history.json',
  'scan-index.json',
  'grade-records.json',
]);

export const DEFAULT_APP_ORIGIN = 'http://127.0.0.1:4318';

export function browserProfileDir(env = process.env) {
  const base =
    env.LOCALAPPDATA ||
    (env.USERPROFILE ? path.join(env.USERPROFILE, 'AppData', 'Local') : '') ||
    path.join('C:\\', 'Users', 'Default', 'AppData', 'Local');
  return path.join(base, 'GeminiPaperGraderDesktop', 'Profile');
}

const DEFAULT_FS_OPS = Object.freeze({ mkdir, open, unlink });

function wrapWritableError(dir, err) {
  const code = err?.code || 'DATA_DIR_UNWRITABLE';
  const reason = err?.message || String(err);
  return Object.assign(
    new Error(
      `数据目录不可用（只读、无权限或被锁定），不会自动切换空数据目录。请把便携包解压到可写目录（如桌面或文档下的普通文件夹）后重试，或将数据目录放到可写位置。\n数据目录：${dir}\n原因：${reason}`,
    ),
    { code, dataDir: dir, cause: err },
  );
}

/**
 * Ensure dataDir exists and is writable using an exclusive, independent temporary probe file.
 * Cleans up the probe file in all cases and never falls back to another empty directory.
 */
export async function ensureDataDirWritable(dataDir, { fsOps } = {}) {
  const ops = { ...DEFAULT_FS_OPS, ...(fsOps || {}) };
  const resolved = path.resolve(dataDir);
  try {
    await ops.mkdir(resolved, { recursive: true });
  } catch (err) {
    throw wrapWritableError(resolved, err);
  }

  const probeName = `.pg-write-probe-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`;
  const probePath = path.join(resolved, probeName);
  let handle = null;
  try {
    handle = await ops.open(probePath, 'wx');
    await handle.writeFile('paper-grader-writable-probe\n');
  } catch (err) {
    if (handle) {
      try {
        await handle.close();
      } catch {}
      handle = null;
    }
    try {
      await ops.unlink(probePath);
    } catch {}
    throw wrapWritableError(resolved, err);
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {}
    }
  }

  try {
    await ops.unlink(probePath);
  } catch (err) {
    throw wrapWritableError(resolved, err);
  }

  return resolved;
}
