import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const RETRYABLE_FS_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'EMFILE', 'ENFILE', 'EAGAIN']);
export const FS_RETRY_DELAYS_MS = [25, 60, 120, 220, 380, 600, 900];
const DEFAULT_FS_OPS = Object.freeze({ mkdir, open, readFile, rename, unlink });

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function retryOnFsLock(fn, delays = FS_RETRY_DELAYS_MS) {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      if (RETRYABLE_FS_CODES.has(err?.code) && attempt < delays.length) {
        await sleep(delays[attempt]);
        attempt += 1;
        continue;
      }
      throw err;
    }
  }
}

function getBackupFilePath(file) {
  return `${file}.bak`;
}

async function readAndParseJson(ops, file, delays) {
  const raw = await retryOnFsLock(() => ops.readFile(file, 'utf8'), delays);
  return JSON.parse(raw);
}

/**
 * Read a persisted JSON file safely without ever silently wiping data on transient file locks
 * (e.g., Windows / Synology Drive / antivirus sync) or partial corruption.
 *
 * - Missing file (`ENOENT`): tries `${file}.bak` first; returns `fallback` only when neither exists.
 * - Corrupted JSON (`SyntaxError`): automatically recovers from `${file}.bak` if valid.
 * - Persistent lock or unrecoverable corruption: throws so callers never overwrite disk with `{}`.
 */
export async function readJsonSafe(
  file,
  fallback,
  { fsOps = null, retryDelaysMs = FS_RETRY_DELAYS_MS } = {},
) {
  const ops = fsOps ? { ...DEFAULT_FS_OPS, ...fsOps } : DEFAULT_FS_OPS;
  const bakFile = getBackupFilePath(file);
  const label = path.basename(file);

  try {
    return await readAndParseJson(ops, file, retryDelaysMs);
  } catch (primaryErr) {
    const isMissing = primaryErr?.code === 'ENOENT';
    const isCorrupt = primaryErr instanceof SyntaxError;

    if (isMissing || isCorrupt) {
      try {
        const recovered = await readAndParseJson(ops, bakFile, retryDelaysMs);
        console.warn(
          `[store] Recovered ${label} from backup (${isMissing ? 'primary missing' : 'primary corrupted'}).`,
        );
        return recovered;
      } catch (bakErr) {
        if (isMissing && bakErr?.code === 'ENOENT') {
          return fallback;
        }
        if (RETRYABLE_FS_CODES.has(bakErr?.code)) {
          throw Object.assign(
            new Error(`数据文件 ${label} 备份正被其他程序占用，已阻止覆盖，请稍后重试`),
            { statusCode: 503, cause: bakErr },
          );
        }
        throw Object.assign(
          new Error(`数据文件 ${label} 内容损坏且无可用备份，已阻止覆盖以防丢失记录`),
          { statusCode: 500, cause: primaryErr },
        );
      }
    }

    if (RETRYABLE_FS_CODES.has(primaryErr?.code)) {
      throw Object.assign(
        new Error(
          `数据文件 ${label} 正被其他程序（如网盘同步）占用，已取消本次写入以保护历史记录，请稍后重试`,
        ),
        { statusCode: 503, cause: primaryErr },
      );
    }

    throw Object.assign(
      new Error(`读取数据文件 ${label} 失败：${primaryErr?.message || primaryErr}`),
      {
        statusCode: 500,
        cause: primaryErr,
      },
    );
  }
}

async function writeTextDurable(ops, targetFile, content) {
  const fh = await ops.open(targetFile, 'w');
  try {
    await fh.writeFile(content, 'utf8');
    if (typeof fh.sync === 'function') {
      try {
        await fh.sync();
      } catch (syncErr) {
        if (!['EINVAL', 'ENOSYS', 'ENOTSUP', 'EROFS'].includes(syncErr?.code)) {
          throw syncErr;
        }
      }
    }
  } finally {
    await fh.close();
  }
}

/**
 * Truly atomic JSON persistence: writes & fsyncs to a unique `.tmp` file in the same directory,
 * atomically renames over `file` (with Windows/sync-client lock retries), then atomically refreshes
 * `${file}.bak` from the same serialized payload.
 */
export async function writeJsonAtomic(
  file,
  value,
  { fsOps = null, retryDelaysMs = FS_RETRY_DELAYS_MS } = {},
) {
  const ops = fsOps ? { ...DEFAULT_FS_OPS, ...fsOps } : DEFAULT_FS_OPS;
  await ops.mkdir(path.dirname(file), { recursive: true });
  const content = JSON.stringify(value, null, 2) + '\n';
  const nonce = `${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  const tmpFile = `${file}.${nonce}.tmp`;
  let movedToTarget = false;

  try {
    await writeTextDurable(ops, tmpFile, content);
    await retryOnFsLock(() => ops.rename(tmpFile, file), retryDelaysMs);
    movedToTarget = true;
  } catch (err) {
    if (RETRYABLE_FS_CODES.has(err?.code)) {
      throw Object.assign(
        new Error(
          `保存数据文件 ${path.basename(file)} 失败：文件正被占用（如网盘同步），请稍后重试`,
        ),
        { statusCode: 503, cause: err },
      );
    }
    throw err;
  } finally {
    if (!movedToTarget) {
      await ops.unlink(tmpFile).catch(() => {});
    }
  }

  const bakFile = getBackupFilePath(file);
  const bakTmp = `${bakFile}.${nonce}.tmp`;
  let movedToBak = false;
  try {
    await writeTextDurable(ops, bakTmp, content);
    await retryOnFsLock(() => ops.rename(bakTmp, bakFile), retryDelaysMs);
    movedToBak = true;
  } catch {
    // Non-fatal: primary file was already atomically committed
  } finally {
    if (!movedToBak) {
      await ops.unlink(bakTmp).catch(() => {});
    }
  }
}
