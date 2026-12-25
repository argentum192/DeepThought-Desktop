import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  listScannedFolder,
  naturalNameCompare,
  readFolderImage,
  resolveFolderPath,
} from '../lib/folder-service.mjs';

test('naturalNameCompare orders numbered scan filenames intuitively', () => {
  const names = ['scan_10.jpg', 'scan_2.jpg', 'scan_1.jpg', 'scan_20.jpg'];
  names.sort(naturalNameCompare);
  assert.deepEqual(names, ['scan_1.jpg', 'scan_2.jpg', 'scan_10.jpg', 'scan_20.jpg']);
});

test('listScannedFolder filters temp/hidden/empty files, counts TIFF/PDF, and supports sort modes', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'paper-grader-folder-'));
  try {
    const img1 = path.join(dir, 'paper_1.jpg');
    const img2 = path.join(dir, 'paper_2.png');
    const img10 = path.join(dir, 'paper_10.webp');
    await writeFile(img1, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    await writeFile(img2, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await writeFile(img10, Buffer.from('RIFFWEBP'));

    // Set distinct modification timestamps so mtime sorting is deterministic
    await utimes(img10, new Date(1_700_000_001_000), new Date(1_700_000_001_000));
    await utimes(img1, new Date(1_700_000_002_000), new Date(1_700_000_002_000));
    await utimes(img2, new Date(1_700_000_003_000), new Date(1_700_000_003_000));

    // Ignored / unsupported entries
    await writeFile(path.join(dir, '.hidden.jpg'), Buffer.from([1, 2, 3]));
    await writeFile(path.join(dir, '~temp.png'), Buffer.from([1, 2, 3]));
    await writeFile(path.join(dir, 'paper_3.jpg.tmp'), Buffer.from([1, 2, 3]));
    await writeFile(path.join(dir, 'empty.jpg'), Buffer.alloc(0));
    await writeFile(path.join(dir, 'notes.txt'), 'not an image');
    await writeFile(path.join(dir, 'scan_raw.tiff'), Buffer.from([1, 2, 3]));
    await writeFile(path.join(dir, 'batch.pdf'), Buffer.from('%PDF-1.7'));
    await mkdir(path.join(dir, 'nested'));
    await writeFile(path.join(dir, 'nested', 'inner.jpg'), Buffer.from([1, 2, 3]));

    const byNameAsc = await listScannedFolder(dir, { sortOrder: 'name-asc' });
    assert.equal(byNameAsc.totalCount, 3);
    assert.equal(byNameAsc.unsupportedCount, 2);
    assert.deepEqual(
      byNameAsc.files.map((f) => f.name),
      ['paper_1.jpg', 'paper_2.png', 'paper_10.webp'],
    );
    assert.equal(byNameAsc.files[0].mimeType, 'image/jpeg');
    assert.equal(byNameAsc.files[1].mimeType, 'image/png');
    assert.equal(byNameAsc.files[2].mimeType, 'image/webp');

    const byNameDesc = await listScannedFolder(dir, { sortOrder: 'name-desc' });
    assert.deepEqual(
      byNameDesc.files.map((f) => f.name),
      ['paper_10.webp', 'paper_2.png', 'paper_1.jpg'],
    );

    const byMtimeAsc = await listScannedFolder(dir, { sortOrder: 'mtime-asc' });
    assert.deepEqual(
      byMtimeAsc.files.map((f) => f.name),
      ['paper_10.webp', 'paper_1.jpg', 'paper_2.png'],
    );

    const byMtimeDesc = await listScannedFolder(dir, { sortOrder: 'mtime-desc' });
    assert.deepEqual(
      byMtimeDesc.files.map((f) => f.name),
      ['paper_2.png', 'paper_1.jpg', 'paper_10.webp'],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('readFolderImage serves valid image bytes and blocks path traversal or non-image files', async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'paper-grader-sec-'));
  const dir = path.join(parent, 'scans');
  await mkdir(dir, { recursive: true });
  try {
    const sampleBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
    await writeFile(path.join(dir, 'page_01.png'), sampleBytes);
    await writeFile(path.join(dir, 'readme.txt'), 'secret');
    await writeFile(path.join(parent, 'outside.png'), sampleBytes);

    const ok = await readFolderImage(dir, 'page_01.png');
    assert.equal(ok.mimeType, 'image/png');
    assert.deepEqual(ok.bytes, sampleBytes);

    await assert.rejects(() => readFolderImage(dir, '../outside.png'), { statusCode: 400 });
    await assert.rejects(() => readFolderImage(dir, 'sub/page_01.png'), { statusCode: 400 });
    await assert.rejects(() => readFolderImage(dir, 'readme.txt'), { statusCode: 400 });
    await assert.rejects(() => readFolderImage(dir, 'missing.png'), { statusCode: 404 });
    await assert.rejects(() => resolveFolderPath(path.join(dir, 'page_01.png')), {
      statusCode: 400,
    });
    await assert.rejects(() => resolveFolderPath(path.join(parent, 'does-not-exist')), {
      statusCode: 400,
    });
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test('W03 pickFolderNative uses only native Windows shell picker with EncodedCommand UTF-8 path and preserves cancel/selection', async () => {
  const { pickFolderNative } = await import('../lib/folder-service.mjs');
  const calls = [];
  const okRunner = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return { stdout: 'D:\\扫描 中文\\高一 二班\r\n', stderr: '' };
  };
  const chosen = await pickFolderNative(
    { initialPath: '  "D:\\初始 路径 & 子\'目录"  ' },
    { commandRunner: okRunner, platform: 'win32' },
  );
  assert.deepEqual(chosen, { cancelled: false, path: 'D:\\扫描 中文\\高一 二班' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'powershell.exe');
  assert.deepEqual(calls[0].args.slice(0, 3), ['-NoProfile', '-STA', '-EncodedCommand']);
  assert.equal(calls[0].opts.timeout, 180000);
  const script = Buffer.from(calls[0].args[3], 'base64').toString('utf16le');
  assert.ok(script.includes('System.Windows.Forms.FolderBrowserDialog'));
  assert.ok(script.includes('[System.Text.Encoding]::UTF8'));
  const b64Match = /FromBase64String\('([^']+)'\)/.exec(script);
  assert.ok(b64Match);
  assert.equal(Buffer.from(b64Match[1], 'base64').toString('utf8'), 'D:\\初始 路径 & 子\'目录');

  const cancelRunner = async () => ({ stdout: '  \r\n', stderr: '' });
  const cancelled = await pickFolderNative({}, { commandRunner: cancelRunner, platform: 'win32' });
  assert.deepEqual(cancelled, { cancelled: true, path: '' });
});

test('W03 pickFolderNative rejects unsupported platform without spawning and degrades cleanly on dialog errors', async () => {
  const { pickFolderNative } = await import('../lib/folder-service.mjs');
  const { createDesktopServer } = await import('../server.mjs');

  let invoked = 0;
  const neverRunner = async () => {
    invoked++;
    return { stdout: '' };
  };
  await assert.rejects(
    () => pickFolderNative({}, { commandRunner: neverRunner, platform: 'linux' }),
    (err) => err.statusCode === 400,
  );
  assert.equal(invoked, 0, 'non-Windows platform must not spawn picker process');

  for (const fakeErr of [
    Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }),
    Object.assign(new Error('Command timed out'), { code: 'ETIMEDOUT', killed: true }),
    new Error('因在此系统上禁止运行脚本，无法加载脚本'),
  ]) {
    const failing = async () => {
      throw fakeErr;
    };
    await assert.rejects(
      () => pickFolderNative({}, { commandRunner: failing, platform: 'win32' }),
      (err) => err.statusCode === 400 && /输入框|手动|粘贴/.test(err.message),
    );
  }

  // End-to-end API: failing picker leaves current folder config intact and manual path entry still works.
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'pg-w03-picker-'));
  const dataDir = path.join(tmp, 'data');
  const scanDir = path.join(tmp, '手填目录');
  await mkdir(scanDir, { recursive: true });
  const app = createDesktopServer({
    dataDir,
    fetcher: async () => {
      throw new Error('no model calls');
    },
    folderPicker: () =>
      pickFolderNative(
        {},
        {
          platform: 'win32',
          commandRunner: async () => {
            throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          },
        },
      ),
  });
  await app.store.saveConfig({ scanner: { folderPath: 'D:\\原有目录' } });
  const addr = await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  try {
    const pickRes = await fetch(`${base}/api/folder/pick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(pickRes.status, 400);
    assert.equal((await app.store.loadConfig()).scanner.folderPath, 'D:\\原有目录');

    const manualRes = await fetch(`${base}/api/folder/select`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folderPath: scanDir }),
    });
    assert.equal(manualRes.status, 200);
    assert.equal((await app.store.loadConfig()).scanner.folderPath, scanDir);
  } finally {
    await app.close();
    await rm(tmp, { recursive: true, force: true });
  }
});

test('W03 folder-service has no WSL mount/picker paths', async () => {
  const { readFile } = await import('node:fs/promises');
  const src = await readFile(new URL('../lib/folder-service.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /isWsl|toWindowsPath|WSL_|\/mnt\/|start-wsl/);
});
