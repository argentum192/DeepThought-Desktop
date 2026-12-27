import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { acquirePort4318Lock } from './helpers/port-lock.mjs';
import { readZipEntriesBuffer } from '../../scripts/lib/zip-codec.mjs';
import { DESKTOP_VERSION } from '../lib/version.mjs';
import {
  defaultControlPipeName,
  defaultInstanceRecordPath,
} from '../lib/instance-control.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DESKTOP_DIR = path.join(REPO_ROOT, 'desktop');
const EN_BAT = path.join(REPO_ROOT, 'start-paper-grader.bat');
const ZH_BAT = path.join(REPO_ROOT, '启动试卷阅卷助手.bat');
const WSL_SH = path.join(REPO_ROOT, 'desktop', 'start-wsl.sh');
const CMD_EXE = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
const WHERE_EXE = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'where.exe');
const REAL_NODE = fs.realpathSync(process.execPath);

function linkOrCopy(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  try {
    fs.linkSync(src, dst);
  } catch {
    fs.copyFileSync(src, dst);
  }
}

async function fileExists(p) {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function isPortListening(port = 4318) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/health', timeout: 300, agent: false }, (res) => {
      res.resume();
      resolve(true);
    });
    req.on('timeout', () => {
      req.destroy();
      resolve(true);
    });
    req.on('error', (err) => {
      if (err?.code === 'ECONNREFUSED') resolve(false);
      else resolve(true);
    });
  });
}

const FIXTURE_SERVER = `import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
fs.writeFileSync(path.join(here, 'server-info.json'), JSON.stringify({
  pid: process.pid,
  execPath: process.execPath,
  cwd: process.cwd(),
  platform: process.platform,
  argv: process.argv.slice(1),
}));
if (process.env.FIXTURE_SERVER_MODE === 'crash') process.exit(7);
const server = http.createServer((req, res) => {
  if (req.url === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, app: 'gemini-paper-grader-desktop', version: ${JSON.stringify(DESKTOP_VERSION)}, platform: 'win32' }));
    return;
  }
  res.writeHead(404);
  res.end();
});
server.listen(4318, '127.0.0.1');
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`;

test('W01 static: Linux startup script removed and both BAT files are native-only with CRLF and disabled delayed expansion', async () => {
  assert.equal(await fileExists(WSL_SH), false, 'desktop/start-wsl.sh must be deleted');

  for (const batPath of [EN_BAT, ZH_BAT]) {
    const raw = await fsp.readFile(batPath);
    assert.notEqual(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf, true, `${batPath} must not have UTF-8 BOM`);
    const text = raw.toString('utf8');
    assert.ok(text.includes('\r\n'), `${batPath} must use CRLF line endings`);
    assert.equal(/(?<!\r)\n/.test(text), false, `${batPath} must not contain bare LF`);
    assert.match(text, /DisableDelayedExpansion/i);
    assert.doesNotMatch(text, /EnableDelayedExpansion/i);
    assert.doesNotMatch(text, /\bwsl\b|\bwsl\.exe\b|\bbash\b|\bsh\b|start-wsl|\/mnt\/|WSL_DISTRO_NAME/i);
  }

  const pkg = JSON.parse(await fsp.readFile(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.desktop, 'node desktop/server.mjs', 'npm run desktop native dev entry preserved');

  const enText = await fsp.readFile(EN_BAT, 'utf8');
  const exeIdx = enText.indexOf('PaperGrader.exe');
  const nodeIdx = enText.indexOf('node.exe');
  assert.ok(exeIdx >= 0, 'start-paper-grader.bat must reference PaperGrader.exe');
  assert.ok(nodeIdx > exeIdx, 'PaperGrader.exe must take priority over node.exe');
});

test('W01 unit: BAT embedded Node qualification check verifies process.platform=win32 and Node >= 22', () => {
  const text = fs.readFileSync(EN_BAT, 'utf8');
  const m = /-e "([^"]*process\.versions\.node[^"]*)"/.exec(text);
  assert.ok(m, 'BAT must contain an inline -e check validating process.platform and Node version');
  const script = m[1];

  const runWith = (platform, version) =>
    spawnSync(
      REAL_NODE,
      [
        '-e',
        `Object.defineProperty(process,'platform',{value:${JSON.stringify(platform)}});Object.defineProperty(process.versions,'node',{value:${JSON.stringify(version)}});${script}`,
      ],
      { encoding: 'utf8', windowsHide: true },
    );

  assert.notEqual(runWith('linux', '24.0.0').status, 0, 'non-win32 Node must be rejected');
  assert.notEqual(runWith('win32', '20.19.0').status, 0, 'Node 20 must be rejected');
  assert.notEqual(runWith('win32', '21.7.3').status, 0, 'Node 21 must be rejected');
  assert.equal(runWith('win32', '22.0.0').status, 0, 'Node 22.0.0 on win32 must pass');
  assert.equal(runWith('win32', '24.5.0').status, 0, 'Node 24 on win32 must pass');
});

test('[e2e-local] W01 dynamic: BAT behavior across PATH/runtime/EXE/port scenarios with special-character paths', async (t) => {
  const releasePortLock = await acquirePort4318Lock();
  assert.equal(await isPortListening(4318), false, 'port 4318 must be free before W01 dynamic tests');

  const tmpBase = await fsp.mkdtemp(path.join(os.tmpdir(), 'pg-w01-'));
  const spawnedPidFiles = [];
  t.after(async () => {
    for (const infoFile of spawnedPidFiles) {
      try {
        const info = JSON.parse(await fsp.readFile(infoFile, 'utf8'));
        try {
          process.kill(info.pid);
        } catch {}
      } catch {}
    }
    for (let i = 0; i < 50 && (await isPortListening(4318)); i++) await sleep(100);
    await fsp.rm(tmpBase, { recursive: true, force: true });
    await releasePortLock();
  });

  async function makeSandbox(label, { fixtureMode = 'ok' } = {}) {
    const dir = path.join(tmpBase, `阅卷 & 测试! ${label}`);
    await fsp.mkdir(path.join(dir, 'desktop'), { recursive: true });
    await fsp.copyFile(EN_BAT, path.join(dir, 'start-paper-grader.bat'));
    await fsp.copyFile(ZH_BAT, path.join(dir, '启动试卷阅卷助手.bat'));
    const fixture = FIXTURE_SERVER.replace(
      "if (process.env.FIXTURE_SERVER_MODE === 'crash') process.exit(7);",
      fixtureMode === 'crash' ? 'process.exit(7);' : 'if (false) process.exit(7);',
    );
    await fsp.writeFile(path.join(dir, 'desktop', 'server.mjs'), fixture);
    spawnedPidFiles.push(path.join(dir, 'desktop', 'server-info.json'));
    return dir;
  }

  async function stopSandboxServer(dir) {
    const infoFile = path.join(dir, 'desktop', 'server-info.json');
    try {
      const info = JSON.parse(await fsp.readFile(infoFile, 'utf8'));
      try {
        process.kill(info.pid);
      } catch {}
    } catch {}
    for (let i = 0; i < 50 && (await isPortListening(4318)); i++) await sleep(100);
    await fsp.rm(infoFile, { force: true });
  }

  function runBat(dir, batName, { pathDirs = [], extraEnv = {}, args = [] } = {}) {
    const env = {
      SystemRoot: process.env.SystemRoot || 'C:\\Windows',
      windir: process.env.windir || process.env.SystemRoot || 'C:\\Windows',
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      LOCALAPPDATA: path.join(tmpBase, 'empty-localappdata'),
      USERPROFILE: tmpBase,
      ComSpec: CMD_EXE,
      PATH: (pathDirs || []).join(path.delimiter),
      PAPER_GRADER_NO_BROWSER: '1',
      ...extraEnv,
    };
    const started = Date.now();
    const cmdLine = `/d /s /c ""${path.join(dir, batName)}"${args.length ? ' ' + args.join(' ') : ''}"`;
    const res = spawnSync(CMD_EXE, [cmdLine], {
      env,
      cwd: os.tmpdir(), // deliberately unrelated working directory
      encoding: 'utf8',
      timeout: 25000,
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
    return {
      status: res.status,
      signal: res.signal,
      ms: Date.now() - started,
      output: `${res.stdout || ''}\n${res.stderr || ''}`,
      error: res.error,
    };
  }

  await t.test('Chinese BAT + path with space/&/! uses qualified Windows Node from PATH and verifies service', async () => {
    const dir = await makeSandbox('源码PATH');
    const binDir = path.join(tmpBase, 'bin-good-node');
    linkOrCopy(REAL_NODE, path.join(binDir, 'node.exe'));

    const r = runBat(dir, '启动试卷阅卷助手.bat', { pathDirs: [binDir] });
    assert.equal(r.status, 0, `expected success, got ${r.status}:\n${r.output}`);

    const infoFile = path.join(dir, 'desktop', 'server-info.json');
    spawnedPidFiles.push(infoFile);
    assert.equal(await fileExists(infoFile), true, 'fixture server should be started');
    const info = JSON.parse(await fsp.readFile(infoFile, 'utf8'));
    assert.equal(info.platform, 'win32');
    assert.equal(info.cwd.toLowerCase(), dir.toLowerCase(), 'server cwd recorded');
    assert.ok(info.execPath.toLowerCase().startsWith(binDir.toLowerCase()), `server execPath from selected Node: ${info.execPath}`);
    await stopSandboxServer(dir);
  });

  await t.test('Chinese BAT with empty PATH reuses the staged runtime but runs the source server', async () => {
    const dir = await makeSandbox('便携运行时');
    const runtime = path.join(dir, 'release', 'desktop-win-x64', 'runtime', 'node.exe');
    linkOrCopy(REAL_NODE, runtime);
    const r = runBat(dir, '启动试卷阅卷助手.bat');
    assert.equal(r.status, 0, r.output);
    const info = JSON.parse(await fsp.readFile(path.join(dir, 'desktop', 'server-info.json'), 'utf8'));
    assert.equal(info.execPath.toLowerCase(), runtime.toLowerCase());
    assert.equal(info.cwd.toLowerCase(), dir.toLowerCase());
    await stopSandboxServer(dir);
  });

  await t.test('empty PATH without native Node fails immediately with non-zero exit and never starts server', async () => {
    const dir = await makeSandbox('空PATH');
    const emptyBin = path.join(tmpBase, 'empty-bin');
    await fsp.mkdir(emptyBin, { recursive: true });

    const r = runBat(dir, 'start-paper-grader.bat', { pathDirs: [emptyBin] });
    assert.notEqual(r.status, 0, 'must exit non-zero when no Windows Node 22+ exists');
    assert.ok(r.ms < 8000, `must fail fast, took ${r.ms}ms`);
    assert.equal(await fileExists(path.join(dir, 'desktop', 'server-info.json')), false);
    assert.match(r.output, /Node|便携/i);
  });

  await t.test('unqualified node.exe on PATH is rejected without starting server', async () => {
    const dir = await makeSandbox('坏PATHNode');
    const badBin = path.join(tmpBase, 'bin-bad-node');
    await fsp.mkdir(badBin, { recursive: true });
    fs.copyFileSync(WHERE_EXE, path.join(badBin, 'node.exe')); // fails any -e script check

    const r = runBat(dir, 'start-paper-grader.bat', { pathDirs: [badBin] });
    assert.notEqual(r.status, 0);
    assert.ok(r.ms < 8000, `must fail fast, took ${r.ms}ms`);
    assert.equal(await fileExists(path.join(dir, 'desktop', 'server-info.json')), false);
  });

  await t.test('corrupt runtime\\node.exe prompts full package re-extract and never falls back to PATH Node', async () => {
    const dir = await makeSandbox('坏内置运行时');
    await fsp.mkdir(path.join(dir, 'runtime'), { recursive: true });
    fs.copyFileSync(WHERE_EXE, path.join(dir, 'runtime', 'node.exe'));
    const goodBin = path.join(tmpBase, 'bin-good-node-fallback-trap');
    linkOrCopy(REAL_NODE, path.join(goodBin, 'node.exe'));

    const r = runBat(dir, 'start-paper-grader.bat', { pathDirs: [goodBin] });
    assert.notEqual(r.status, 0, 'must not silently fall back to system Node when built-in runtime is broken');
    assert.ok(r.ms < 8000);
    assert.equal(await fileExists(path.join(dir, 'desktop', 'server-info.json')), false);
    assert.match(r.output, /重新解压|完整发布包|完整便携包/);
  });

  await t.test('source startup refuses to reuse port 4318 when occupied by a different service and never kills it', async () => {
    const foreignCode =
      "const http=require('http');http.createServer((q,r)=>{r.writeHead(200,{'Content-Type':'application/json'});r.end(JSON.stringify({ok:true,app:'unrelated-service',platform:'win32'}));}).listen(4318,'127.0.0.1');";
    const foreignProc = spawn(REAL_NODE, ['-e', foreignCode], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    for (let i = 0; i < 50 && !(await isPortListening(4318)); i++) await sleep(100);
    try {
      const dir = await makeSandbox('端口占用');
      const binDir = path.join(tmpBase, 'bin-good-node');
      const r = runBat(dir, 'start-paper-grader.bat', { pathDirs: [binDir] });
      assert.notEqual(r.status, 0, 'must fail when port belongs to a foreign service');
      assert.equal(await fileExists(path.join(dir, 'desktop', 'server-info.json')), false);
      assert.equal(foreignProc.exitCode, null, 'foreign server must not be killed');
      const probe = await fetch('http://127.0.0.1:4318/api/health').then((x) => x.json());
      assert.equal(probe.app, 'unrelated-service');
    } finally {
      foreignProc.kill();
      await new Promise((resolve) => foreignProc.once('exit', resolve));
    }
    for (let i = 0; i < 30 && (await isPortListening(4318)); i++) await sleep(100);
  });

  await t.test('child server exiting early fails fast instead of waiting full health-check timeout', async () => {
    const dir = await makeSandbox('子进程早退', { fixtureMode: 'crash' });
    const binDir = path.join(tmpBase, 'bin-good-node');
    const r = runBat(dir, 'start-paper-grader.bat', { pathDirs: [binDir] });
    assert.notEqual(r.status, 0);
    assert.ok(r.ms < 10000, `must fail quickly when child exits early, took ${r.ms}ms`);
  });

  await t.test('release mode non-blocking forwards both BATs only to PaperGrader.exe and never falls back', async () => {
    const dir = await makeSandbox('发布EXE转调');
    const goodBin = path.join(tmpBase, 'bin-good-node');
    linkOrCopy(REAL_NODE, path.join(dir, 'PaperGrader.exe'));
    linkOrCopy(REAL_NODE, path.join(dir, 'runtime', 'node.exe'));

    const marker = path.join(tmpBase, 'exe-marker.json').replaceAll('\\', '/');
    const script = `"require('fs').writeFileSync('${marker}', JSON.stringify({argv:process.argv.slice(1), cwd:process.cwd()})); setTimeout(()=>process.exit(23), 300);"`;
    for (const batName of ['start-paper-grader.bat', '启动试卷阅卷助手.bat']) {
      await fsp.rm(marker, { force: true });
      const r = runBat(dir, batName, { pathDirs: [goodBin], args: ['-e', script, 'hello-exe-arg'] });
      assert.equal(r.status, 0, `${batName} forwards to GUI EXE and returns without hanging console: ${r.output}`);
      assert.ok(r.ms < 3000, `BAT must not block on GUI EXE lifetime, took ${r.ms}ms`);
      for (let i = 0; i < 50 && !(await fileExists(marker)); i++) await sleep(50);
      assert.deepEqual(JSON.parse(await fsp.readFile(marker, 'utf8')).argv, ['hello-exe-arg']);
      assert.equal(await fileExists(path.join(dir, 'desktop', 'server-info.json')), false, 'never fall back to node server.mjs');
    }
  });

  await t.test('release mode with missing runtime\\node.exe refuses to launch EXE or system Node and asks re-extract', async () => {
    const dir = await makeSandbox('发布缺运行时');
    linkOrCopy(REAL_NODE, path.join(dir, 'PaperGrader.exe'));
    const goodBin = path.join(tmpBase, 'bin-good-node');
    const r = runBat(dir, 'start-paper-grader.bat', { pathDirs: [goodBin] });
    assert.notEqual(r.status, 0);
    assert.ok(r.ms < 5000, `must fail fast, took ${r.ms}ms`);
    assert.match(r.output, /重新解压完整发布包/);
    assert.equal(await fileExists(path.join(dir, 'desktop', 'server-info.json')), false);
  });

  await t.test('source startup reuses own instance record but refuses another install directory owning 4318', async () => {
    const dirA = await makeSandbox('归属目录A');
    const dirB = await makeSandbox('归属目录B');
    const binDir = path.join(tmpBase, 'bin-good-node-ownership');
    linkOrCopy(REAL_NODE, path.join(binDir, 'node.exe'));

    const fakeLocalApp = path.join(tmpBase, 'localappdata-ownership');
    const token = 'b'.repeat(48);
    const pipeName = defaultControlPipeName(dirA);
    const recordPath = defaultInstanceRecordPath(dirA, { LOCALAPPDATA: fakeLocalApp });
    await fsp.mkdir(path.dirname(recordPath), { recursive: true });
    await fsp.writeFile(
      recordPath,
      JSON.stringify({ pid: 1, installRoot: dirA, pipeName, listenPort: 4318, token, version: DESKTOP_VERSION }),
      'utf8',
    );

    const holderScript = [
      "const http=require('http'),net=require('net'),fs=require('fs');",
      "const pipe=process.argv[1],root=process.argv[2],tok=process.argv[3];",
      "const srv=http.createServer((q,r)=>{if(q.url==='/api/health'){r.writeHead(200,{'content-type':'application/json'});r.end(JSON.stringify({ok:true,app:'gemini-paper-grader-desktop',version:'" + DESKTOP_VERSION + "',platform:'win32'}));return;}r.writeHead(404);r.end();});",
      "const ps=net.createServer((s)=>{let b='';s.on('data',(c)=>{b+=c;if(b.includes('\\n')){s.end(JSON.stringify({ok:true,pid:process.pid,installRoot:root,listenPort:4318})+'\\n');}});});",
      "srv.listen(4318,'127.0.0.1',()=>ps.listen(pipe,()=>process.stdout.write('READY\\n')));",
      "process.on('SIGTERM',()=>{srv.close(()=>ps.close(()=>process.exit(0)));});",
    ].join('');

    const holder = spawn(REAL_NODE, ['-e', holderScript, pipeName, dirA, token], {
      env: { ...process.env, LOCALAPPDATA: fakeLocalApp },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('ownership holder ready timeout')), 8000);
        let out = '';
        holder.stdout.on('data', (c) => {
          out += c;
          if (out.includes('READY')) {
            clearTimeout(timer);
            resolve();
          }
        });
        holder.on('error', (e) => {
          clearTimeout(timer);
          reject(e);
        });
      });

      const ownRun = runBat(dirA, 'start-paper-grader.bat', {
        pathDirs: [binDir],
        extraEnv: { LOCALAPPDATA: fakeLocalApp },
      });
      assert.equal(ownRun.status, 0, `own instance should be reused cleanly:\n${ownRun.output}`);
      assert.equal(await fileExists(path.join(dirA, 'desktop', 'server-info.json')), false);

      const otherRun = runBat(dirB, 'start-paper-grader.bat', {
        pathDirs: [binDir],
        extraEnv: { LOCALAPPDATA: fakeLocalApp },
      });
      assert.notEqual(otherRun.status, 0, 'BAT must not attach to another directory instance');
      assert.match(otherRun.output, /另一安装目录|误连/);
      assert.equal(holder.exitCode, null, 'foreign instance on 4318 must not be killed');
      assert.equal(await fileExists(path.join(dirB, 'desktop', 'server-info.json')), false);
    } finally {
      holder.kill();
      await new Promise((resolve) => holder.once('exit', resolve));
      await fsp.rm(recordPath, { force: true }).catch(() => {});
      for (let i = 0; i < 50 && (await isPortListening(4318)); i++) await sleep(100);
    }
  });
});

// ---- W07 static anti-regression checks (WSL fallback must never reappear) ----

const W07_FORBIDDEN_PATTERNS = [
  { name: 'WSL command/binary', re: /\bwsl\b|\bwsl\.exe\b/i },
  { name: 'WSL distro/env variable', re: /WSL_DISTRO_NAME|WSL_INTEROP|WSLENV/ },
  { name: 'mount drive path', re: /\/mnt\//i },
  { name: 'Linux bash shell', re: /\bbash\b|\bbash\.exe\b/i },
  { name: 'legacy launcher name', re: /start-wsl/i },
  { name: 'removed probe/convert symbol', re: /\bisWsl\b|\btoWindowsPath\b/ },
  { name: 'NODE_USE_ENV_PROXY enabled assignment', re: /NODE_USE_ENV_PROXY['"]?\s*[:=]\s*['"]?1/ },
];

function walkAllFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walkAllFiles(full));
    else if (e.isFile()) out.push(full);
  }
  return out;
}

// Only exemptions permitted by execution book W07: docs (.md/.txt), negative tests/fixtures, license text.
function isExemptFromW07Static(relPosix, { inZip = false } = {}) {
  if (relPosix.endsWith('.md') || relPosix.endsWith('.txt')) return true; // 说明文档
  if (relPosix.startsWith('desktop/tests/') || relPosix.startsWith('tests/')) return true; // 负向测试与夹具
  const base = relPosix.split('/').pop().toLowerCase();
  if (base === 'license' || base.startsWith('license.') || base === 'licence') return true; // 第三方许可文本
  if (inZip && relPosix === 'release-manifest.json') return false;
  return false;
}

test('W07 static guard: BATs, launcher/build source, npm desktop scripts, server entry, lib, public and build scripts contain no WSL/bash/mount symbols', () => {
  const files = new Set();
  for (const f of walkAllFiles(DESKTOP_DIR)) {
    const rel = path.relative(REPO_ROOT, f).replaceAll('\\', '/');
    if (isExemptFromW07Static(rel)) continue;
    // Only source text formats; never do blind string matching on binaries
    if (!/\.(mjs|js|html|css|cpp|h|ps1|bat|json)$/.test(rel)) continue;
    files.add(f);
  }
  files.add(path.join(REPO_ROOT, 'start-paper-grader.bat'));
  files.add(path.join(REPO_ROOT, '启动试卷阅卷助手.bat'));
  for (const f of walkAllFiles(path.join(REPO_ROOT, 'scripts'))) {
    const rel = path.relative(REPO_ROOT, f).replaceAll('\\', '/');
    if (isExemptFromW07Static(rel)) continue;
    if (!/\.(mjs|js|ps1)$/.test(rel)) continue;
    // Only desktop-related build/launcher scripts (extension packer unrelated)
    if (/desktop|launcher|zip-codec/.test(path.basename(rel)) || rel.includes('windows/')) files.add(f);
  }

  assert.ok(files.size >= 50, `expected broad source scan coverage, got ${files.size} files`);
  const relList = [...files].map((f) => path.relative(REPO_ROOT, f).replaceAll('\\', '/'));
  for (const mustHave of [
    'start-paper-grader.bat',
    '启动试卷阅卷助手.bat',
    'desktop/server.mjs',
    'desktop/public/app.js',
    'desktop/windows/paper_grader_launcher.cpp',
    'desktop/windows/build-launcher.ps1',
    'scripts/build-desktop-win.ps1',
  ]) {
    assert.ok(relList.includes(mustHave), `guard must include ${mustHave}`);
  }

  for (const file of files) {
    const rel = path.relative(REPO_ROOT, file).replaceAll('\\', '/');
    const text = fs.readFileSync(file, 'utf8');
    for (const rule of W07_FORBIDDEN_PATTERNS) {
      assert.doesNotMatch(text, rule.re, `${rel} must not contain ${rule.name}`);
    }
    if (rel.endsWith('.bat')) {
      assert.doesNotMatch(text, /EnableDelayedExpansion/i);
      assert.ok(text.includes('DisableDelayedExpansion'));
    }
  }

  // npm desktop scripts
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const desktopScriptEntries = Object.entries(pkg.scripts || {}).filter(([k]) => k === 'desktop' || k.startsWith('desktop:'));
  assert.ok(desktopScriptEntries.length >= 3);
  for (const [name, cmd] of desktopScriptEntries) {
    for (const rule of W07_FORBIDDEN_PATTERNS.slice(0, 5)) {
      assert.doesNotMatch(cmd, rule.re, `npm script ${name} must not contain ${rule.name}`);
    }
    assert.doesNotMatch(cmd, /\.sh\b|\bnpm run pack\b/);
  }

  // Deleted legacy Linux launcher must not exist
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'desktop', 'start-wsl.sh')), false);
  assert.equal(walkAllFiles(DESKTOP_DIR).filter((f) => f.endsWith('.sh')).length, 0);
});

test('[e2e-local] W07 final ZIP audit: manifest, SHA256SUMS, no legacy scripts/sensitive files/real scans, clean text entries without binary string matching', () => {
  const zipPath = path.join(REPO_ROOT, 'release', `PaperGrader-win-x64-${DESKTOP_VERSION}.zip`);
  assert.ok(fs.existsSync(zipPath), `final ZIP must exist at ${zipPath}`);
  const entries = readZipEntriesBuffer(fs.readFileSync(zipPath));
  const names = entries.map((e) => e.name).sort();

  for (const n of names) {
    assert.ok(!n.endsWith('.sh'), `ZIP must not contain shell script: ${n}`);
    assert.doesNotMatch(n, /start-wsl|(^|\/)desktop\/data(\/|$)|\.env|\.pem$|\.key$|\.crx$|rescue|node_modules(\/|$)|^tests\/|^文档\/|\.bak$|\.log$|\.tmp$|(^|\/)obj-[^/]*(\/|$)/i, `ZIP forbidden entry: ${n}`);
  }
  for (const required of [
    'PaperGrader.exe',
    'start-paper-grader.bat',
    '启动试卷阅卷助手.bat',
    'LICENSE',
    'runtime/node.exe',
    'runtime/LICENSE',
    'package.json',
    'desktop/server.mjs',
    'release-manifest.json',
  ]) {
    assert.ok(names.includes(required), `ZIP missing required entry ${required}`);
  }
  const rootLic = fs.readFileSync(path.join(REPO_ROOT, 'LICENSE'));
  const zipLic = entries.find((e) => e.name === 'LICENSE').data;
  assert.deepEqual(zipLic, rootLic, 'ZIP LICENSE matches repository LICENSE');

  for (const e of entries) {
    // Never run blind string matching on binaries; validate PE headers of .exe instead
    if (e.name.endsWith('.exe')) {
      const peOff = e.data.readUInt32LE(0x3c);
      assert.equal(e.data.readUInt16LE(peOff + 4), 0x8664, `${e.name} x64 PE machine`);
      continue;
    }
    if (isExemptFromW07Static(e.name, { inZip: true })) continue;
    if (!/\.(js|mjs|html|css|json|bat)$/.test(e.name)) continue;
    const text = e.data.toString('utf8');
    for (const rule of W07_FORBIDDEN_PATTERNS) {
      assert.doesNotMatch(text, rule.re, `ZIP entry ${e.name} must not contain ${rule.name}`);
    }
  }

  const manifest = JSON.parse(entries.find((e) => e.name === 'release-manifest.json').data.toString('utf8'));
  assert.equal(manifest.version, DESKTOP_VERSION);
  const pkgInZip = JSON.parse(entries.find((e) => e.name === 'package.json').data.toString('utf8'));
  assert.equal(pkgInZip.version, DESKTOP_VERSION);

  // External SHA256SUMS.txt matches ZIP and all extracted staging files
  const shaFile = fs.readFileSync(path.join(REPO_ROOT, 'release', 'SHA256SUMS.txt'), 'utf8');
  const shaLines = shaFile.trim().split(/\r?\n/);
  assert.equal(shaLines.length, names.length + 1, 'SHA256SUMS covers ZIP plus every staged file');
  const zipHash = crypto.createHash('sha256').update(fs.readFileSync(zipPath)).digest('hex');
  assert.ok(shaLines[0].startsWith(`${zipHash}  `), 'SHA256SUMS first line is final ZIP sha256');
  for (const line of shaLines.slice(1)) {
    const [h, rel] = line.split(/\s+/, 2);
    assert.ok(names.includes(rel), `SHA256SUMS entry ${rel} is in ZIP`);
    const e = entries.find((x) => x.name === rel);
    assert.equal(crypto.createHash('sha256').update(e.data).digest('hex'), h, `SHA256SUMS hash matches ${rel}`);
  }
});

test('W07 docs: README files document native paths and DEVELOPMENT keeps contract details without WSL instructions', () => {
  for (const rel of ['desktop/README.md', 'desktop/DEVELOPMENT.md']) {
    const doc = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.doesNotMatch(doc, /wsl\s+--/i, `${rel} must not contain wsl commands`);
    assert.doesNotMatch(doc, /wsl\.exe\s/i, `${rel} must not contain wsl.exe commands`);
    assert.doesNotMatch(doc, /\/mnt\/[a-z]/i, `${rel} must not contain mount drive paths`);
    assert.doesNotMatch(doc, /start-wsl\.sh/i, `${rel} must not reference legacy Linux script`);
    assert.doesNotMatch(doc, /\{ ok, app, version, platform, isWsl \}/, `${rel} health contract must not include isWsl`);
  }
  const entryReadme = fs.readFileSync(path.join(REPO_ROOT, 'desktop', 'README.md'), 'utf8');
  assert.ok(entryReadme.includes('../README.md') && entryReadme.includes('DEVELOPMENT.md'), 'desktop/README.md should point to root README and DEVELOPMENT.md');

  const devDoc = fs.readFileSync(path.join(REPO_ROOT, 'desktop', 'DEVELOPMENT.md'), 'utf8');
  for (const required of [
    'PaperGrader.exe',
    'npm run desktop',
    'http://127.0.0.1:4318',
    'GeminiPaperGraderDesktop',
    'UPGRADE.md',
    'IndexedDB',
    'desktop:build:win',
  ]) {
    assert.ok(devDoc.includes(required), `DEVELOPMENT.md should document ${required}`);
  }
  assert.ok(devDoc.includes('build-desktop-win.ps1') && devDoc.includes('M11'), 'DEVELOPMENT must document portable build and optional clean-machine checklist');

  const upgradeDoc = fs.readFileSync(path.join(REPO_ROOT, 'desktop', 'windows', 'UPGRADE.md'), 'utf8');
  assert.ok(!upgradeDoc.includes('release-files.json'), 'UPGRADE.md must not reference nonexistent release-files.json');
  assert.ok(upgradeDoc.includes('release-manifest.json'), 'UPGRADE.md uses real release-manifest.json');
  const commands = [...upgradeDoc.matchAll(/--input-type=module -e "([^"]+)"/g)].map((m) => m[1]);
  assert.ok(commands.length >= 2, 'UPGRADE.md contains copy-pasteable node -e commands');
  const syntaxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-upgrade-syntax-'));
  try {
    commands.forEach((code, idx) => {
      const file = path.join(syntaxDir, `cmd-${idx}.mjs`);
      fs.writeFileSync(file, code, 'utf8');
      const chk = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
      assert.equal(chk.status, 0, `UPGRADE command ${idx} must be valid ESM syntax: ${chk.stderr}`);
    });
  } finally {
    fs.rmSync(syntaxDir, { recursive: true, force: true });
  }
});
