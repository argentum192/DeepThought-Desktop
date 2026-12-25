// Safe data migration helpers for Windows native upgrades.
// - In-place update copies ONLY whitelisted program files from manifest, never mirror-deletes, never touches desktop/data.
// - New-directory import copies the 5 JSON files and their .bak backups from a user-selected data copy, never overwriting existing target data.
// Uses only local file APIs and caller-supplied temporary paths on Windows.

import { constants as fsConstants } from 'node:fs';
import { copyFile, mkdir, rename, stat, unlink } from 'node:fs/promises';
import crypto from 'node:crypto';
import path from 'node:path';
import { FIVE_DATA_JSON_FILES } from './data-location.mjs';

export { FIVE_DATA_JSON_FILES };

const ALL_DATA_FILES = Object.freeze([
  ...FIVE_DATA_JSON_FILES,
  ...FIVE_DATA_JSON_FILES.map((n) => `${n}.bak`),
]);

async function isExistingFile(filePath) {
  try {
    const st = await stat(filePath);
    return st.isFile();
  } catch {
    return false;
  }
}

function assertSeparateDirs(oldAbs, newAbs) {
  if (
    oldAbs === newAbs ||
    oldAbs.startsWith(newAbs + path.sep) ||
    newAbs.startsWith(oldAbs + path.sep)
  ) {
    throw Object.assign(new Error(`源数据目录与目标数据目录相同或互相嵌套，拒绝导入：${oldAbs} -> ${newAbs}`), {
      code: 'DATA_DIR_OVERLAP',
    });
  }
}

/**
 * Import from a user-selected copy of old data into a fresh target data directory.
 * Preserves all five JSON files and .bak backups; refuses to overwrite when target already has any data file.
 */
export async function importDataToNewLocation({ oldDataDir, newDataDir } = {}) {
  if (!oldDataDir || !newDataDir) {
    throw new Error('必须同时指定旧数据副本目录 oldDataDir 和目标数据目录 newDataDir');
  }
  const oldAbs = path.resolve(oldDataDir);
  const newAbs = path.resolve(newDataDir);
  assertSeparateDirs(oldAbs, newAbs);

  let oldStat;
  try {
    oldStat = await stat(oldAbs);
  } catch {
    throw new Error(`找不到旧数据副本目录：${oldAbs}`);
  }
  if (!oldStat.isDirectory()) {
    throw new Error(`旧数据副本路径不是文件夹：${oldAbs}`);
  }

  // Pre-check target: refuse if any of the five JSONs or .bak files already exist.
  const preExisting = [];
  for (const name of ALL_DATA_FILES) {
    if (await isExistingFile(path.join(newAbs, name))) preExisting.push(name);
  }
  if (preExisting.length > 0) {
    throw Object.assign(
      new Error(
        `目标数据目录已有数据（${preExisting.slice(0, 3).join('、')} 等），不自动覆盖。请先备份或选择空的数据目录。`,
      ),
      { code: 'TARGET_HAS_DATA' },
    );
  }

  const toCopy = [];
  for (const name of ALL_DATA_FILES) {
    const src = path.join(oldAbs, name);
    if (await isExistingFile(src)) toCopy.push({ name, src });
  }

  await mkdir(newAbs, { recursive: true });
  const copied = [];
  for (const item of toCopy) {
    const dst = path.join(newAbs, item.name);
    await copyFile(item.src, dst, fsConstants.COPYFILE_EXCL);
    copied.push(item.name);
  }
  return { copied, targetDir: newAbs };
}

function normalizeManifestRel(rel) {
  const posix = String(rel || '').trim().replaceAll('\\', '/');
  if (
    !posix ||
    posix.startsWith('/') ||
    /^[A-Za-z]:/.test(posix) ||
    posix.split('/').some((seg) => seg === '..' || seg === '')
  ) {
    throw new Error(`发布清单中存在非法相对路径：${rel}`);
  }
  const lower = posix.toLowerCase();
  if (lower === 'desktop/data' || lower.startsWith('desktop/data/')) {
    throw new Error(`发布清单不允许包含用户数据目录文件（desktop/data）：${rel}`);
  }
  return posix;
}

/**
 * In-place program update using an explicit release file manifest.
 * Requires explicit confirmation that the old service has exited; replaces only listed program files;
 * never mirror-deletes other files in target; never touches desktop/data.
 */
export async function applyInPlaceProgramUpdate({
  newProgramDir,
  targetInstallDir,
  manifestPaths,
  confirmServiceStopped = false,
} = {}) {
  if (!confirmServiceStopped) {
    throw Object.assign(new Error('升级前必须先退出旧阅卷服务并确认 4318 端口已释放，再执行原目录更新。'), {
      code: 'SERVICE_NOT_STOPPED',
    });
  }
  if (!newProgramDir || !targetInstallDir || !Array.isArray(manifestPaths) || manifestPaths.length === 0) {
    throw new Error('必须提供新程序目录、目标安装目录和非空发布文件清单 manifestPaths');
  }
  const srcRoot = path.resolve(newProgramDir);
  const dstRoot = path.resolve(targetInstallDir);
  const rels = [...new Set(manifestPaths.map(normalizeManifestRel))];

  // Pre-verify every source file exists before writing any target file (avoid half-applied updates).
  const pairs = [];
  for (const rel of rels) {
    const src = path.resolve(srcRoot, rel);
    if (!src.startsWith(srcRoot + path.sep)) {
      throw new Error(`源路径越界：${rel}`);
    }
    if (!(await isExistingFile(src))) {
      throw new Error(`新发布包缺少清单中的程序文件：${rel}`);
    }
    const dst = path.resolve(dstRoot, rel);
    if (!dst.startsWith(dstRoot + path.sep)) {
      throw new Error(`目标路径越界：${rel}`);
    }
    pairs.push({ rel, src, dst });
  }

  const updated = [];
  for (const { rel, src, dst } of pairs) {
    await mkdir(path.dirname(dst), { recursive: true });
    const tmpPath = `${dst}.pg-update-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      await copyFile(src, tmpPath);
      await rename(tmpPath, dst);
    } catch (err) {
      try {
        await unlink(tmpPath);
      } catch {}
      throw err;
    }
    updated.push(rel);
  }
  return { updated };
}
