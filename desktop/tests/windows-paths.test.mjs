import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_DIR = path.resolve(__dirname, '..');
const pathsUrl = pathToFileURL(path.join(DESKTOP_DIR, 'lib', 'paths.mjs')).href;

function legacyFolderKey(folderKey) {
  const raw = String(folderKey || '').trim();
  if (!raw) return '__local__';
  return raw.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
}

test('W02 paths.mjs exports no WSL symbols and normalizes only native Windows path syntax', async () => {
  const paths = await import(pathsUrl);
  assert.equal('isWsl' in paths, false, 'isWsl must be removed');
  assert.equal('toWindowsPath' in paths, false, 'toWindowsPath must be removed');
  assert.equal(typeof paths.normalizeLocalPath, 'function');
  assert.equal(typeof paths.isWindowsAbsolutePath, 'function');
  assert.equal(typeof paths.sameFolder, 'function');
  assert.equal(typeof paths.checkProductionPlatform, 'function');

  assert.equal(paths.normalizeLocalPath('  "C:\\扫描 试卷\\卷 1\\"  '), 'C:\\扫描 试卷\\卷 1\\');
  assert.equal(paths.normalizeLocalPath('C:/a b/中文/'), 'C:\\a b\\中文\\');
  assert.equal(paths.normalizeLocalPath('"\\\\server\\share\\中文 目录\\"'), '\\\\server\\share\\中文 目录\\');
  assert.equal(paths.normalizeLocalPath('C:\\'), 'C:\\');
  assert.equal(paths.normalizeLocalPath('C:/'), 'C:\\');
  assert.equal(paths.normalizeLocalPath('""'), '');
  assert.equal(paths.normalizeLocalPath('   '), '');
  assert.equal(paths.normalizeLocalPath(null), '');
  // Non-native mount-style path is never converted to another drive/path here; left as trimmed text for caller rejection.
  assert.equal(paths.normalizeLocalPath('/mnt/c/Users/A/'), '/mnt/c/Users/A/');

  assert.equal(paths.isWindowsAbsolutePath('C:\\a'), true);
  assert.equal(paths.isWindowsAbsolutePath('C:\\'), true);
  assert.equal(paths.isWindowsAbsolutePath('\\\\srv\\share\\dir'), true);
  assert.equal(paths.isWindowsAbsolutePath('C:'), false, 'bare drive C: is not absolute');
  assert.equal(paths.isWindowsAbsolutePath('C:foo'), false, 'drive-relative C:foo is not absolute');
  assert.equal(paths.isWindowsAbsolutePath('\\foo'), false, 'single backslash root-relative is not full native absolute');
  assert.equal(paths.isWindowsAbsolutePath('/mnt/c/a'), false);
  assert.equal(paths.isWindowsAbsolutePath('/tmp/a'), false);
  assert.equal(paths.isWindowsAbsolutePath('rel/a'), false);
  assert.equal(paths.isWindowsAbsolutePath(''), false);

  assert.equal(paths.sameFolder('C:\\A b\\子目录', 'c:\\a b\\子目录\\'), true);
  assert.equal(paths.sameFolder('"C:\\A b"', 'C:\\A B\\'), true);
  assert.equal(paths.sameFolder('C:\\a', 'C:\\b'), false);
  assert.equal(paths.sameFolder('', ''), false, 'empty strings must never match cwd');
  assert.equal(paths.sameFolder('C:', 'C:'), false, 'bare drives must never match cwd');
  assert.equal(paths.sameFolder('/mnt/c/a', '/mnt/c/a'), false, 'non-native paths must not match');
  assert.equal(paths.sameFolder('C:', process.cwd()), false);

  assert.equal(paths.checkProductionPlatform('win32'), true);
  assert.throws(() => paths.checkProductionPlatform('linux'), /Windows/);
  assert.throws(() => paths.checkProductionPlatform('darwin'), /Windows/);
});

test('W02 resolveFolderPath / listScannedFolder / readFolderImage reject empty, bare drive and non-native paths', async () => {
  const fsMod = await import('../lib/folder-service.mjs');
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'pg-w02-folder-'));
  try {
    const sub = path.join(tmp, '扫描 目录');
    await fsp.mkdir(sub);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
    await fsp.writeFile(path.join(sub, '卷1.jpg'), png);

    for (const bad of ['', '   ', 'C:', 'C:foo', '\\scans', 'relative', './rel', '/mnt/c/scans', '/tmp/scans']) {
      await assert.rejects(() => fsMod.resolveFolderPath(bad), (err) => err.statusCode === 400, `must reject ${JSON.stringify(bad)}`);
    }
    // Drive root like C:\ is a valid absolute root (if it exists on host)
    const rootInfo = await fsMod.resolveFolderPath('C:\\');
    assert.equal(rootInfo, 'C:\\');

    await assert.rejects(() => fsMod.resolveFolderPath(path.join(tmp, 'not-exists')), { statusCode: 400 });
    await assert.rejects(() => fsMod.resolveFolderPath(path.join(sub, '卷1.jpg')), { statusCode: 400 });

    const quotedWithSlash = '"' + sub + '\\"';
    const listing = await fsMod.listScannedFolder(quotedWithSlash);
    assert.equal(listing.totalCount, 1);
    assert.equal(listing.displayPath, listing.folderPath);
    assert.equal(listing.folderPath, sub);
    assert.equal(listing.files[0].name, '卷1.jpg');
    const img = await fsMod.readFolderImage(sub + '\\', '卷1.jpg');
    assert.deepEqual(img.bytes, png);

    // UNC path must be validated as absolute and produce clean not-found error (never resolve to cwd)
    await assert.rejects(() => fsMod.resolveFolderPath('\\\\nonexistent-server-pg\\share\\x'), { statusCode: 400 });
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test('W02 server: legacy Linux folderPath prompts re-selection without creating records; old Windows manual 0 restored; health contract updated', async () => {
  const { createDesktopServer } = await import('../server.mjs');
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'pg-w02-srv-'));
  const dataDir = path.join(tmp, 'data');
  const scanDir = path.join(tmp, '原 Windows 扫描目录');
  await fsp.mkdir(dataDir, { recursive: true });
  await fsp.mkdir(scanDir, { recursive: true });

  const imgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xd9, 0x01]);
  await fsp.writeFile(path.join(scanDir, '卷1.jpg'), imgBytes);
  const st = await fsp.stat(path.join(scanDir, '卷1.jpg'));
  const mtimeMs = Math.round(st.mtimeMs);

  const legacyLinuxPath = '/mnt/c/Scans/legacy';
  const winRecord = {
    fileName: '卷1.jpg',
    mtimeMs,
    paperCode: '001',
    pageSide: 'front',
    questions: [
      {
        id: 'q1',
        question: '1',
        maxScore: 3,
        score: 2,
        manualScore: 0,
        status: 'done',
      },
    ],
  };
  await fsp.writeFile(
    path.join(dataDir, 'config.json'),
    JSON.stringify({
      scanner: { folderPath: legacyLinuxPath, firstSide: 'front', sortOrder: 'name-asc' },
    }),
    'utf8',
  );
  await fsp.writeFile(
    path.join(dataDir, 'grade-records.json'),
    JSON.stringify({ [legacyFolderKey(scanDir)]: { '卷1.jpg': winRecord } }),
    'utf8',
  );

  const app = createDesktopServer({ dataDir, fetcher: async () => { throw new Error('no network in W02 test'); } });
  const addr = await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    // Health contract: isWsl removed, exact 4 fields preserved
    const healthRes = await fetch(`${base}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.deepEqual(Object.keys(health).sort(), ['app', 'ok', 'platform', 'version']);
    assert.equal(health.ok, true);
    assert.equal(health.app, 'gemini-paper-grader-desktop');
    assert.equal(health.platform, 'win32');
    assert.equal('isWsl' in health, false);

    // Legacy non-Windows folderPath -> missing with explicit re-selection message; no silent record creation
    const filesRes = await fetch(`${base}/api/folder/files`).then((r) => r.json());
    assert.equal(filesRes.configured, true);
    assert.equal(filesRes.missing, true);
    assert.match(filesRes.error, /重新选择/);
    assert.match(filesRes.error, /Windows/);

    const recordsAfterLegacyPoll = await fsp.readFile(path.join(dataDir, 'grade-records.json'), 'utf8');
    assert.deepEqual(JSON.parse(recordsAfterLegacyPoll), { [legacyFolderKey(scanDir)]: { '卷1.jpg': winRecord } });

    // Reject selecting non-native Linux path via API
    const selectBad = await fetch(`${base}/api/folder/select`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folderPath: legacyLinuxPath }),
    });
    assert.equal(selectBad.status, 400);
    const selectBadJson = await selectBad.json();
    assert.match(selectBadJson.error, /Windows/);
    assert.equal(app.store.loadConfig ? (await app.store.loadConfig()).scanner.folderPath : null, legacyLinuxPath);

    // Reopen old Windows folder via /api/folder/select with quoted path -> original manual 0 restored
    const selectWin = await fetch(`${base}/api/folder/select`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folderPath: `"${scanDir}"` }),
    });
    assert.equal(selectWin.status, 200, await selectWin.clone().text());
    const selectWinJson = await selectWin.json();
    assert.equal(selectWinJson.folder.missing, false);
    assert.equal(selectWinJson.folder.displayPath, scanDir);

    const recs = await fetch(`${base}/api/folder/records?folderKey=${encodeURIComponent(scanDir)}`).then((r) => r.json());
    assert.equal(recs.records['卷1.jpg'].questions[0].manualScore, 0);

    const summary = await fetch(`${base}/api/export/summary?folderKey=${encodeURIComponent(scanDir)}`).then((r) => r.json());
    assert.equal(summary.ok, true);
    const qScore = Object.values(summary.report.papers?.[0]?.questionScores || {})[0];
    assert.ok(qScore, 'summary should contain paper question score entry: ' + JSON.stringify(summary.report.papers?.[0]));
    assert.equal(Number(qScore.score), 0, 'manual 0 must be exported as score 0');
    assert.equal(qScore.manual, true);

    // 409 behavior when folder changed or mtime changed on image read
    const wrongFolderImg = await fetch(`${base}/api/folder/image?name=${encodeURIComponent('卷1.jpg')}&folder=${encodeURIComponent('C:\\other-dir')}`);
    assert.equal(wrongFolderImg.status, 409);
    const wrongMtimeImg = await fetch(`${base}/api/folder/image?name=${encodeURIComponent('卷1.jpg')}&folder=${encodeURIComponent(scanDir)}&mtime=1`);
    assert.equal(wrongMtimeImg.status, 409);
    const caseVariantFolderImg = await fetch(`${base}/api/folder/image?name=${encodeURIComponent('卷1.jpg')}&folder=${encodeURIComponent(scanDir.toUpperCase())}&mtime=${mtimeMs}`);
    assert.equal(caseVariantFolderImg.status, 200);
  } finally {
    await app.close();
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test('W02 static: server/folder/paths sources have no WSL symbols and production guard precedes startup', () => {
  for (const rel of ['server.mjs', 'lib/paths.mjs', 'lib/folder-service.mjs']) {
    const src = fs.readFileSync(path.join(DESKTOP_DIR, rel), 'utf8');
    assert.doesNotMatch(src, /\bisWsl\b|\btoWindowsPath\b|WSL_DISTRO_NAME|WSL_INTEROP|\/mnt\//, `${rel} must not contain WSL logic`);
  }
  const serverSrc = fs.readFileSync(path.join(DESKTOP_DIR, 'server.mjs'), 'utf8');
  const mainIdx = serverSrc.indexOf('if (isMain)');
  assert.ok(mainIdx > 0);
  const mainBlock = serverSrc.slice(mainIdx, mainIdx + 600);
  assert.match(mainBlock, /checkProductionPlatform\(process\.platform\)/);
  assert.ok(
    mainBlock.indexOf('checkProductionPlatform') < mainBlock.indexOf('createDesktopServer('),
    'platform check must run before createDesktopServer',
  );
});

test('W02 child process: non-win32 production startup exits 1 before listen while module import never exits', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'pg-w02-preload-'));
  const preload = path.join(tmp, 'mock-linux.cjs');
  await fsp.writeFile(preload, "Object.defineProperty(process,'platform',{value:'linux'});", 'utf8');
  const serverPath = path.join(DESKTOP_DIR, 'server.mjs');
  const cleanEnv = {
    SystemRoot: process.env.SystemRoot,
    PATH: path.dirname(process.execPath),
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    PORT: '0',
  };
  try {
    const mainRun = spawnSync(process.execPath, ['-r', preload, serverPath], {
      env: cleanEnv,
      cwd: tmp,
      encoding: 'utf8',
      timeout: 8000,
      windowsHide: true,
    });
    assert.equal(mainRun.status, 1, `main entry must exit 1 on non-win32, got ${mainRun.status}: ${mainRun.stderr}`);
    assert.match(mainRun.stderr, /Windows/);

    const importRun = spawnSync(
      process.execPath,
      ['-r', preload, '--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(serverPath).href)}); console.log('IMPORT_OK');`],
      { env: cleanEnv, cwd: tmp, encoding: 'utf8', timeout: 8000, windowsHide: true },
    );
    assert.equal(importRun.status, 0, `import must succeed without exiting, got: ${importRun.stderr}`);
    assert.ok(importRun.stdout.includes('IMPORT_OK'));
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});
