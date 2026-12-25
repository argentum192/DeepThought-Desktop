import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DESKTOP_DIR = path.join(REPO_ROOT, 'desktop');

const FIVE = ['config.json', 'templates.json', 'history.json', 'scan-index.json', 'grade-records.json'];

async function exists(p) {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

function copyDirFiltered(src, dst, filter) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const rel = entry.name;
    const full = path.join(src, rel);
    if (entry.isDirectory()) {
      copyDirFiltered(full, path.join(dst, rel), filter);
    } else if (entry.isFile() && (!filter || filter(full))) {
      fs.copyFileSync(full, path.join(dst, rel));
    }
  }
}

// Stage a clean program tree without any user data, secrets, docs scans or tests.
function stageCleanProgramTree(stageRoot) {
  fs.mkdirSync(stageRoot, { recursive: true });
  fs.writeFileSync(path.join(stageRoot, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');
  fs.mkdirSync(path.join(stageRoot, 'desktop'), { recursive: true });
  fs.copyFileSync(path.join(DESKTOP_DIR, 'server.mjs'), path.join(stageRoot, 'desktop', 'server.mjs'));
  copyDirFiltered(path.join(DESKTOP_DIR, 'lib'), path.join(stageRoot, 'desktop', 'lib'), (f) => f.endsWith('.mjs'));
  copyDirFiltered(
    path.join(DESKTOP_DIR, 'public'),
    path.join(stageRoot, 'desktop', 'public'),
    (f) => /\.(js|html|css|json|svg|png)$/.test(f),
  );
  copyDirFiltered(path.join(DESKTOP_DIR, 'engine'), path.join(stageRoot, 'desktop', 'engine'), (f) => /\.(js|json)$/.test(f));
}

function runChildNode(scriptLines, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', scriptLines.join('\n')], {
      cwd,
      env: {
        SystemRoot: process.env.SystemRoot,
        PATH: path.dirname(process.execPath),
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        PORT: '0',
        ELECTRON_RUN_AS_NODE: '',
        NODE_OPTIONS: '',
      },
      windowsHide: true,
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code, out, err }));
  });
}

async function seedLegacySyntheticData(dataDir) {
  await fsp.mkdir(dataDir, { recursive: true });
  const payloads = {
    'config.json': {
      provider: { active: 'google', googleApiKey: '' },
      scanner: { folderPath: 'D:\\合成旧卷目录', firstSide: 'back', rotation: 90, frontTemplateId: 'tpl-front', backTemplateId: 'tpl-back' },
      network: { proxyUrl: '' },
    },
    'templates.json': [
      { id: 'tpl-front', name: '合成正面模板', pageSide: 'front', questions: [{ id: 'q1', question: '1', maxScore: 3, box: { x: 0.1, y: 0.1, w: 0.5, h: 0.2 } }] },
    ],
    'history.json': [{ id: 'h1', sourceFile: '旧卷1.jpg', totalScore: 1, maxScore: 3, createdAt: '2026-11-01T00:00:00.000Z' }],
    'scan-index.json': { 'd:/合成旧卷目录': { '旧卷1.jpg': { fileName: '旧卷1.jpg', paperCode: '001', matchedSide: 'back' } } },
    'grade-records.json': {
      'd:/合成旧卷目录': {
        '旧卷1.jpg': { fileName: '旧卷1.jpg', mtimeMs: 1700000000000, pageSide: 'back', questions: [{ id: 'q1', maxScore: 3, score: 2, manualScore: 0 }] },
      },
    },
  };
  const snapshot = {};
  for (const [name, value] of Object.entries(payloads)) {
    const buf = Buffer.from(JSON.stringify(value, null, 2), 'utf8');
    await fsp.writeFile(path.join(dataDir, name), buf);
    await fsp.writeFile(path.join(dataDir, name + '.bak'), buf);
    snapshot[name] = buf.toString('base64');
    snapshot[name + '.bak'] = buf.toString('base64');
  }
  return snapshot;
}

test('W04 ensureDataDirWritable probes with exclusive temp file, cleans up, and never switches to empty dir on error', async () => {
  const mod = await import('../lib/data-location.mjs');
  assert.equal(typeof mod.ensureDataDirWritable, 'function');
  assert.equal(typeof mod.browserProfileDir, 'function');
  assert.equal(mod.DEFAULT_APP_ORIGIN, 'http://127.0.0.1:4318');
  assert.equal(mod.browserProfileDir({ LOCALAPPDATA: 'C:\\Users\\U\\AppData\\Local' }), 'C:\\Users\\U\\AppData\\Local\\GeminiPaperGraderDesktop\\Profile');

  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'pg-w04-probe-'));
  try {
    const dir = path.join(tmp, '数据 目录');
    await fsp.writeFile(path.join(tmp, 'sentinel.txt'), 'keep');
    const okPath = await mod.ensureDataDirWritable(dir);
    assert.equal(okPath, path.resolve(dir));
    assert.equal(await exists(dir), true);
    assert.deepEqual(await fsp.readdir(dir), [], 'probe temp file must be cleaned up, leaving no leftovers');

    // dataDir occupied by a regular file -> fails clearly with dataDir and remedy
    const fileInstead = path.join(tmp, 'not-a-dir');
    await fsp.writeFile(fileInstead, 'file');
    await assert.rejects(() => mod.ensureDataDirWritable(fileInstead), (err) => err.message.includes(fileInstead) && /可写|只读|权限|无法/.test(err.message));

    // Simulated ACL read-only / locked failure via fsOps: never fallback to an empty dir elsewhere
    const roDir = path.join(tmp, '只读目录');
    let unlinkedProbe = '';
    const fsOps = {
      mkdir: async () => {},
      open: async (probePath) => ({
        writeFile: async () => {
          throw Object.assign(new Error('Access is denied'), { code: 'EACCES' });
        },
        close: async () => {},
      }),
      unlink: async (probePath) => {
        unlinkedProbe = probePath;
      },
    };
    await assert.rejects(() => mod.ensureDataDirWritable(roDir, { fsOps }), (err) => err.message.includes(roDir) && err.code === 'EACCES');
    assert.equal(unlinkedProbe.startsWith(path.join(roDir, '.pg-write-probe-')), true, 'failed probe temp file cleaned up');
    assert.equal(await exists(roDir), false, 'must not silently create or switch to another empty directory');
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test('W04 fresh install + same-machine restart from unrelated cwd using staged default desktop/data and legacy synthetic data', async () => {
  const mod = await import('../lib/data-location.mjs');
  const up = await import('../lib/data-upgrade.mjs');
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'pg-w04-stage-'));
  try {
    const installDir = path.join(tmp, '阅卷台 程序目录');
    const unrelatedCwd = path.join(tmp, '无关启动目录');
    await fsp.mkdir(unrelatedCwd, { recursive: true });
    stageCleanProgramTree(installDir);
    assert.equal(await exists(path.join(installDir, 'desktop', 'data')), false, 'staged program tree must have no user data');

    const stagedPaths = await import(pathToFileURL(path.join(installDir, 'desktop', 'lib', 'paths.mjs')).href);
    assert.equal(stagedPaths.DATA_DIR, path.join(installDir, 'desktop', 'data'));

    // Fresh install writable probe on staged default location (not repo desktop/data)
    await mod.ensureDataDirWritable(stagedPaths.DATA_DIR);

    // First session: server started from unrelated cwd without dataDir override, save synthetic records via real HTTP
    const startScript = `
      import fs from 'node:fs';
      const srvMod = await import(${JSON.stringify(pathToFileURL(path.join(installDir, 'desktop', 'server.mjs')).href)});
      const pMod = await import(${JSON.stringify(pathToFileURL(path.join(installDir, 'desktop', 'lib', 'paths.mjs')).href)});
      const app = srvMod.createDesktopServer({ fetcher: async () => { throw new Error('no network'); } });
      await app.store.upsertGradeRecord('D:\\\\合成新装目录', { fileName: '卷A.jpg', mtimeMs: 1700000000123, pageSide: 'front', questions: [{ id: 'q1', maxScore: 3, score: 2, manualScore: 0 }] });
      await app.store.saveConfig({ scanner: { folderPath: 'D:\\\\合成新装目录', firstSide: 'back', rotation: 90 } });
      app.listen(0, '127.0.0.1').then((a) => { fs.writeFileSync(${JSON.stringify(path.join(tmp, 's1.json'))}, JSON.stringify({ port: a.port, dataDir: pMod.DATA_DIR })); });
      process.on('SIGTERM', async () => { await app.close(); process.exit(0); });
    `;
    // Use imported child runner via spawn that stays alive until killed by signal:
    const { spawn: cpSpawn } = await import('node:child_process');
    const env = { SystemRoot: process.env.SystemRoot, PATH: path.dirname(process.execPath), TEMP: process.env.TEMP, TMP: process.env.TMP, ELECTRON_RUN_AS_NODE: '', NODE_OPTIONS: '' };
    const s1 = cpSpawn(process.execPath, ['--input-type=module', '-e', startScript], { cwd: unrelatedCwd, env, windowsHide: true });
    try {
      const metaFile = path.join(tmp, 's1.json');
      for (let i = 0; i < 100 && !(await exists(metaFile)); i++) await new Promise((r) => setTimeout(r, 50));
      const meta = JSON.parse(await fsp.readFile(metaFile, 'utf8'));
      assert.equal(meta.dataDir, path.join(installDir, 'desktop', 'data'));
      const health = await fetch(`http://127.0.0.1:${meta.port}/api/health`).then((r) => r.json());
      assert.equal(health.ok, true);
    } finally {
      const stopped = new Promise((resolve) => s1.once('exit', resolve));
      if (s1.exitCode === null && s1.signalCode === null) s1.kill();
      await stopped;
    }

    // Seed legacy synthetic 5 JSON + .bak in a separate copy and test restart recovery via store on same dataDir
    await fsp.writeFile(path.join(installDir, 'desktop', 'data', 'history.json'), JSON.stringify([{ sourceFile: '旧.jpg', totalScore: 2 }]));
    const s2Script = [
      `const srvMod = await import(${JSON.stringify(pathToFileURL(path.join(installDir, 'desktop', 'server.mjs')).href)});`,
      `const app = srvMod.createDesktopServer({ fetcher: async () => { throw new Error('no network'); } });`,
      `const recs = await app.store.loadGradeRecords('D:\\\\合成新装目录');`,
      `const cfg = await app.store.loadConfig();`,
      `console.log(JSON.stringify({ manual: recs['卷A.jpg'].questions[0].manualScore, firstSide: cfg.scanner.firstSide, rotation: cfg.scanner.rotation }));`,
      `await app.close();`,
    ];
    const s2 = await runChildNode(s2Script, os.tmpdir());
    assert.equal(s2.code, 0, s2.err);
    assert.deepEqual(JSON.parse(s2.out.trim()), { manual: 0, firstSide: 'back', rotation: 90 });

    // Import legacy data copy into a brand new directory and verify 5 JSON + .bak and manual 0/history/templates/index
    const legacySrcCopy = path.join(tmp, '用户选定的旧数据副本');
    const snapshot = await seedLegacySyntheticData(legacySrcCopy);
    const importedDataDir = path.join(tmp, '新装目录二', 'desktop', 'data');
    const imp = await up.importDataToNewLocation({ oldDataDir: legacySrcCopy, newDataDir: importedDataDir });
    assert.equal(imp.copied.length, 10);
    for (const [rel, b64] of Object.entries(snapshot)) {
      assert.equal((await fsp.readFile(path.join(importedDataDir, rel))).toString('base64'), b64, `imported ${rel} identical`);
      assert.equal((await fsp.readFile(path.join(legacySrcCopy, rel))).toString('base64'), b64, `source copy ${rel} unchanged`);
    }

    const readStoreScript = [
      `const stMod = await import(${JSON.stringify(pathToFileURL(path.join(installDir, 'desktop', 'lib', 'store.mjs')).href)});`,
      `const s = stMod.createStore({ dataDir: ${JSON.stringify(importedDataDir)} });`,
      `const recs = await s.loadGradeRecords('D:\\\\合成旧卷目录');`,
      `const tpls = await s.loadTemplates();`,
      `const hist = await s.loadHistory(10);`,
      `const idx = await s.loadScanIndex('D:\\\\合成旧卷目录');`,
      `const cfg = await s.loadConfig();`,
      `console.log(JSON.stringify({ manual: recs['旧卷1.jpg'].questions[0].manualScore, firstSide: cfg.scanner.firstSide, tpl: tpls.find(t => t.id === 'tpl-front')?.name, histCount: hist.length, side: idx['旧卷1.jpg'].matchedSide }));`,
    ];
    const rStore = await runChildNode(readStoreScript, os.tmpdir());
    assert.equal(rStore.code, 0, rStore.err);
    assert.deepEqual(JSON.parse(rStore.out.trim()), { manual: 0, firstSide: 'back', tpl: '合成正面模板', histCount: 1, side: 'back' });

    // Import again when target already has data -> refuse to overwrite
    await assert.rejects(
      () => up.importDataToNewLocation({ oldDataDir: legacySrcCopy, newDataDir: importedDataDir }),
      /已有数据|不自动覆盖|不会覆盖|不覆盖/,
    );

    // Rollback drill: restore old program file bytes only (not data, not WSL scripts)
    const rollbackSrc = path.join(tmp, '旧版程序备份');
    await fsp.mkdir(path.join(rollbackSrc, 'desktop'), { recursive: true });
    await fsp.writeFile(path.join(rollbackSrc, 'desktop', 'server.mjs'), '// legacy server marker\n');
    await up.applyInPlaceProgramUpdate({
      newProgramDir: rollbackSrc,
      targetInstallDir: installDir,
      manifestPaths: ['desktop/server.mjs'],
      confirmServiceStopped: true,
    });
    assert.equal(await fsp.readFile(path.join(installDir, 'desktop', 'server.mjs'), 'utf8'), '// legacy server marker\n');
    assert.equal(await exists(path.join(installDir, 'desktop', 'start-wsl.sh')), false);
    // BATs in repo remain native-only (rollback must never restore WSL startup)
    const batText = await fsp.readFile(path.join(REPO_ROOT, 'start-paper-grader.bat'), 'utf8');
    assert.doesNotMatch(batText, /\bwsl\b|bash|start-wsl/i);
    // Data untouched after rollback
    assert.equal((await fsp.readFile(path.join(importedDataDir, 'grade-records.json'))).toString('base64'), snapshot['grade-records.json']);
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test('W04 in-place update only replaces manifest program files, never mirror-deletes or touches data, and requires stopped service', async () => {
  const up = await import('../lib/data-upgrade.mjs');
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'pg-w04-upd-'));
  try {
    const newRel = path.join(tmp, '新发布包');
    const target = path.join(tmp, '原安装目录');
    const dataDir = path.join(target, 'desktop', 'data');
    await fsp.mkdir(path.join(newRel, 'desktop', 'lib'), { recursive: true });
    await fsp.mkdir(path.join(newRel, 'runtime'), { recursive: true });
    await fsp.mkdir(dataDir, { recursive: true });
    await fsp.writeFile(path.join(newRel, 'desktop', 'server.mjs'), 'NEW-SERVER');
    await fsp.writeFile(path.join(newRel, 'desktop', 'lib', 'new-mod.mjs'), 'NEW-LIB');
    await fsp.writeFile(path.join(newRel, 'runtime', 'node.exe'), Buffer.from('MZ-fake-node'));

    const snap = await seedLegacySyntheticData(dataDir);
    await fsp.writeFile(path.join(target, 'desktop', 'server.mjs'), 'OLD-SERVER');
    await fsp.writeFile(path.join(target, 'obsolete-user-file.txt'), 'KEEP ME'); // not in manifest

    const manifest = ['desktop/server.mjs', 'desktop/lib/new-mod.mjs', 'runtime/node.exe', 'package.json'];
    // package.json missing from newRel -> precheck fails before modifying target
    await assert.rejects(() =>
      up.applyInPlaceProgramUpdate({
        newProgramDir: newRel,
        targetInstallDir: target,
        manifestPaths: manifest,
        confirmServiceStopped: true,
      }),
    );
    assert.equal(await fsp.readFile(path.join(target, 'desktop', 'server.mjs'), 'utf8'), 'OLD-SERVER', 'no partial write on missing source');

    // Refuses if old service not confirmed stopped
    await assert.rejects(
      () =>
        up.applyInPlaceProgramUpdate({
          newProgramDir: newRel,
          targetInstallDir: target,
          manifestPaths: ['desktop/server.mjs'],
          confirmServiceStopped: false,
        }),
      /退出|停止/,
    );

    // Refuses manifest that includes user data files
    await assert.rejects(
      () =>
        up.applyInPlaceProgramUpdate({
          newProgramDir: newRel,
          targetInstallDir: target,
          manifestPaths: ['desktop/data/config.json'],
          confirmServiceStopped: true,
        }),
      /desktop\/data|数据目录/,
    );

    const res = await up.applyInPlaceProgramUpdate({
      newProgramDir: newRel,
      targetInstallDir: target,
      manifestPaths: ['desktop/server.mjs', 'desktop/lib/new-mod.mjs', 'runtime/node.exe'],
      confirmServiceStopped: true,
    });
    assert.deepEqual(res.updated.sort(), ['desktop/lib/new-mod.mjs', 'desktop/server.mjs', 'runtime/node.exe']);
    assert.equal(await fsp.readFile(path.join(target, 'desktop', 'server.mjs'), 'utf8'), 'NEW-SERVER');
    assert.equal(await fsp.readFile(path.join(target, 'obsolete-user-file.txt'), 'utf8'), 'KEEP ME', 'no mirror deletion');
    for (const [rel, b64] of Object.entries(snap)) {
      assert.equal((await fsp.readFile(path.join(dataDir, rel))).toString('base64'), b64, `data file ${rel} untouched`);
    }

    // Browser Profile data (IndexedDB + calibration offsets) must not be touched by file-based data operations
    const fakeLocalAppData = path.join(tmp, 'FakeLocalAppData');
    const profileDir = path.join(fakeLocalAppData, 'GeminiPaperGraderDesktop', 'Profile');
    await fsp.mkdir(path.join(profileDir, 'Default', 'IndexedDB'), { recursive: true });
    await fsp.writeFile(
      path.join(profileDir, 'Default', 'IndexedDB', 'synthetic-idb.txt'),
      JSON.stringify({ key: ['dir', 'a.jpg', 1, 2, 'front', 'q|1'], offsetFront: { dxMm: 1.5, dyMm: -0.5 } }),
    );
    const beforeProf = await fsp.readFile(path.join(profileDir, 'Default', 'IndexedDB', 'synthetic-idb.txt'), 'utf8');
    await up.importDataToNewLocation({ oldDataDir: path.join(tmp, 'empty-src') , newDataDir: path.join(tmp, 'imp2') }).catch(() => {});
    assert.equal(await fsp.readFile(path.join(profileDir, 'Default', 'IndexedDB', 'synthetic-idb.txt'), 'utf8'), beforeProf);

    // UPGRADE.md documents the two data categories and fixed origin/Profile
    const doc = await fsp.readFile(path.join(DESKTOP_DIR, 'windows', 'UPGRADE.md'), 'utf8');
    assert.ok(doc.includes('GeminiPaperGraderDesktop'));
    assert.ok(doc.includes('http://127.0.0.1:4318'));
    assert.ok(doc.includes('IndexedDB'));
    assert.ok(doc.includes('desktop/data'));
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test('W04 server.mjs isMain probes data dir writability before starting server', () => {
  const src = fs.readFileSync(path.join(DESKTOP_DIR, 'server.mjs'), 'utf8');
  const idx = src.indexOf('if (isMain)');
  const block = src.slice(idx, idx + 900);
  assert.ok(block.includes('ensureDataDirWritable'), 'isMain must call ensureDataDirWritable');
  assert.ok(block.indexOf('ensureDataDirWritable') < block.indexOf('.listen('), 'probe before listen');
});
