// Scanner output folder service: safely discovers, sorts, streams HD scanned exam images,
// and opens native Windows folder picker dialogs.

import { readdir, readFile, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { runConcurrent } from '../public/shared/concurrency.js';
import { isWindowsAbsolutePath, normalizeLocalPath } from './paths.mjs';

const execFileAsync = promisify(execFile);

export const SUPPORTED_IMAGE_MIME = Object.freeze({
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.gif': 'image/gif',
});

export const UNSUPPORTED_SCAN_EXTS = new Set(['.tif', '.tiff', '.pdf']);

export const VALID_SORT_ORDERS = Object.freeze([
  'name-asc',
  'name-desc',
  'mtime-asc',
  'mtime-desc',
]);

const TEMP_FILE_SUFFIXES = ['.tmp', '.part', '.crdownload', '.download'];

function badRequest(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

export function normalizeSortOrder(value, fallback = 'name-asc') {
  return VALID_SORT_ORDERS.includes(value) ? value : fallback;
}

export function naturalNameCompare(a, b) {
  return String(a || '').localeCompare(String(b || ''), undefined, {
    numeric: true,
    sensitivity: 'base',
  });
}

export function formatDisplayPath(resolvedPath) {
  return resolvedPath ? String(resolvedPath) : '';
}

function inputLabel(rawPath) {
  return String(rawPath || '').trim();
}

/**
 * Normalize and verify that a native Windows scanner output folder exists and is a readable directory.
 * Rejects empty input, bare drive letters, relative paths and non-Windows paths instead of resolving to cwd.
 */
export async function resolveFolderPath(rawPath) {
  const normalized = normalizeLocalPath(typeof rawPath === 'string' ? rawPath : '');
  if (!normalized) {
    throw badRequest('请输入或选择扫描仪输出文件夹路径');
  }
  if (!isWindowsAbsolutePath(normalized)) {
    throw badRequest(
      `路径不是有效的 Windows 本地绝对路径：${normalized}。请重新选择或粘贴 Windows 扫描文件夹路径（如 D:\\扫描试卷）。`,
    );
  }
  const resolved = path.win32.resolve(normalized);
  let info;
  try {
    info = await stat(resolved);
  } catch {
    throw badRequest(`找不到文件夹：${inputLabel(rawPath)}，请检查路径是否存在`);
  }
  if (!info.isDirectory()) {
    throw badRequest(`指定路径不是文件夹：${inputLabel(rawPath)}`);
  }
  return resolved;
}

/**
 * List all supported HD scanned images in the configured folder with natural or timestamp sorting.
 * Automatically ignores hidden files, partial scanner temp files, and empty 0-byte placeholders.
 */
export async function listScannedFolder(rawPath, { sortOrder = 'name-asc' } = {}) {
  const folderPath = await resolveFolderPath(rawPath);
  const order = normalizeSortOrder(sortOrder);

  let entries;
  try {
    entries = await readdir(folderPath, { withFileTypes: true });
  } catch (err) {
    throw badRequest(`无法读取文件夹内容：${err.message}`);
  }

  const candidates = [];
  let unsupportedCount = 0;

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const name = entry.name;
    if (!name || name.startsWith('.') || name.startsWith('~')) continue;
    const lower = name.toLowerCase();
    if (TEMP_FILE_SUFFIXES.some((sfx) => lower.endsWith(sfx))) continue;

    const ext = path.extname(lower);
    if (UNSUPPORTED_SCAN_EXTS.has(ext)) {
      unsupportedCount++;
      continue;
    }
    const mimeType = SUPPORTED_IMAGE_MIME[ext];
    if (!mimeType) continue;
    candidates.push({ name, mimeType });
  }

  // Preserve readdir order for natural-sort ties such as 1.jpg and 01.jpg.
  // An out-of-order stat must never change front/back pairing.
  const metadata = new Array(candidates.length);
  await runConcurrent(candidates, 6, async ({ name, mimeType }, index) => {
    let st;
    try {
      st = await stat(path.join(folderPath, name));
    } catch {
      return;
    }
    if (!st.isFile() || st.size <= 0) return;

    metadata[index] = {
      name,
      size: st.size,
      mtimeMs: Math.round(st.mtimeMs),
      mimeType,
      url: `/api/folder/image?name=${encodeURIComponent(name)}`,
    };
  });

  const files = metadata.filter(Boolean);
  files.sort((a, b) => {
    if (order === 'name-desc') return naturalNameCompare(b.name, a.name);
    if (order === 'mtime-asc') {
      return a.mtimeMs !== b.mtimeMs ? a.mtimeMs - b.mtimeMs : naturalNameCompare(a.name, b.name);
    }
    if (order === 'mtime-desc') {
      return b.mtimeMs !== a.mtimeMs ? b.mtimeMs - a.mtimeMs : naturalNameCompare(b.name, a.name);
    }
    return naturalNameCompare(a.name, b.name);
  });

  const displayPath = formatDisplayPath(folderPath);
  return {
    folderPath,
    displayPath,
    folderName: path.basename(folderPath) || displayPath,
    sortOrder: order,
    totalCount: files.length,
    unsupportedCount,
    files,
  };
}

/**
 * Safely read a single image file directly inside the configured scanner folder.
 * Strictly blocks directory traversal, nested paths, and non-image extensions.
 */
export async function readFolderImage(rawFolderPath, rawFileName, { maxBytes = Infinity } = {}) {
  const folderPath = await resolveFolderPath(rawFolderPath);
  const name = String(rawFileName || '').trim();
  if (
    !name ||
    name.includes('\0') ||
    name.includes('/') ||
    name.includes('\\') ||
    name === '.' ||
    name === '..' ||
    path.basename(name) !== name
  ) {
    throw badRequest('图片文件名无效', 400);
  }

  const ext = path.extname(name).toLowerCase();
  const mimeType = SUPPORTED_IMAGE_MIME[ext];
  if (!mimeType) {
    throw badRequest('不支持的图片格式', 400);
  }

  const target = path.resolve(folderPath, name);
  if (path.dirname(target) !== folderPath) {
    throw badRequest('禁止访问目标文件夹以外的文件', 403);
  }

  let st;
  try {
    st = await stat(target);
  } catch {
    throw badRequest('未找到指定试卷图片', 404);
  }
  if (!st.isFile()) {
    throw badRequest('目标不是有效图片文件', 400);
  }

  if (st.size > maxBytes) throw badRequest('原图已更新，请刷新扫描目录。', 409);
  const bytes = await readFile(target);
  return {
    name,
    mimeType,
    size: st.size,
    mtimeMs: Math.round(st.mtimeMs),
    bytes,
  };
}

/**
 * Open a native Windows folder selection dialog via Windows PowerShell WinForms.
 * Optional commandRunner allows tests to inject a fake process runner without touching real dialogs.
 */
export async function pickFolderNative(
  { initialPath = '' } = {},
  { commandRunner = execFileAsync, platform = process.platform } = {},
) {
  if (platform !== 'win32') {
    throw badRequest('当前系统不支持弹出 Windows 文件夹选择框，请直接在输入框中粘贴扫描文件夹路径');
  }

  const psCmd = 'powershell.exe';
  let winInit = '';
  if (initialPath && typeof initialPath === 'string') {
    winInit = initialPath.trim().replace(/^"(.*)"$/, '$1');
  }
  const initB64 = Buffer.from(winInit, 'utf8').toString('base64');

  const script = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Windows.Forms',
    '$owner = New-Object System.Windows.Forms.Form',
    '$owner.TopMost = $true',
    '$owner.StartPosition = "CenterScreen"',
    '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
    '$dlg.Description = "选择扫描仪保存高清试卷图片的文件夹"',
    '$dlg.ShowNewFolderButton = $false',
    `$initDir = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${initB64}'))`,
    'if ($initDir -and (Test-Path -LiteralPath $initDir -PathType Container)) { $dlg.SelectedPath = $initDir }',
    '$res = $dlg.ShowDialog($owner)',
    'if ($res -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.SelectedPath) { [Console]::Out.Write($dlg.SelectedPath) }',
    '$dlg.Dispose()',
    '$owner.Dispose()',
  ].join('\n');

  const encoded = Buffer.from(script, 'utf16le').toString('base64');

  try {
    const { stdout } = await commandRunner(
      psCmd,
      ['-NoProfile', '-STA', '-EncodedCommand', encoded],
      { timeout: 180000, maxBuffer: 1024 * 1024, windowsHide: true },
    );
    const chosen = String(stdout || '').trim();
    if (!chosen) return { cancelled: true, path: '' };
    return { cancelled: false, path: chosen };
  } catch (err) {
    throw badRequest(`打开文件夹选择器失败：${err.message}，可直接在输入框粘贴文件夹路径`);
  }
}
