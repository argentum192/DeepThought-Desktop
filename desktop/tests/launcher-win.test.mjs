import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DESKTOP_VERSION } from '../lib/version.mjs';
import { acquirePort4318Lock } from './helpers/port-lock.mjs';
import { stageCodeTree, REPO_ROOT, DESKTOP_DIR } from './helpers/stage-code-tree.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BUILT_EXE = process.env.PAPER_GRADER_TEST_EXE || path.join(REPO_ROOT, 'build', 'launcher', 'PaperGrader.exe');
const CPP_FILE = path.join(DESKTOP_DIR, 'windows', 'paper_grader_launcher.cpp');
const PS_SCRIPT = path.join(DESKTOP_DIR, 'windows', 'build-launcher.ps1');
const VERSION_MJS = path.join(DESKTOP_DIR, 'lib', 'version.mjs');
const CMD_EXE = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
const REAL_NODE = fs.realpathSync(process.execPath);

function linkOrCopy(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  try {
    fs.linkSync(src, dst);
  } catch {
    fs.copyFileSync(src, dst);
  }
}

async function exists(p) {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readPeInfo(filePath) {
  const b = fs.readFileSync(filePath);
  const peOff = b.readUInt32LE(0x3c);
  const machine = b.readUInt16LE(peOff + 4);
  const numSections = b.readUInt16LE(peOff + 6);
  const optSize = b.readUInt16LE(peOff + 20);
  const optStart = peOff + 24;
  const magic = b.readUInt16LE(optStart);
  const subsystem = b.readUInt16LE(optStart + 68);
  const dirOffset = optStart + (magic === 0x20b ? 112 : 96);
  const importRva = b.readUInt32LE(dirOffset + 8);
  const secStart = optStart + optSize;
  const sections = [];
  for (let i = 0; i < numSections; i++) {
    const s = secStart + i * 40;
    sections.push({
      vsize: b.readUInt32LE(s + 8),
      va: b.readUInt32LE(s + 12),
      rawSize: b.readUInt32LE(s + 16),
      rawPtr: b.readUInt32LE(s + 20),
    });
  }
  function rvaToOff(rva) {
    for (const s of sections) {
      if (rva >= s.va && rva < s.va + Math.max(s.vsize, s.rawSize)) return s.rawPtr + (rva - s.va);
    }
    return -1;
  }
  function readCStr(off) {
    let end = off;
    while (end < b.length && b[end] !== 0) end++;
    return b.toString('ascii', off, end);
  }
  const dlls = [];
  if (importRva) {
    let dOff = rvaToOff(importRva);
    while (dOff >= 0 && dOff + 20 <= b.length) {
      const oft = b.readUInt32LE(dOff);
      const nameRva = b.readUInt32LE(dOff + 12);
      const firstThunk = b.readUInt32LE(dOff + 16);
      if (!oft && !nameRva && !firstThunk) break;
      if (nameRva) dlls.push(readCStr(rvaToOff(nameRva)));
      dOff += 20;
    }
  }
  return { machine, magic, subsystem, dlls, size: b.length };
}

function ensureBuiltExe() {
  if (process.env.PAPER_GRADER_TEST_EXE) return process.env.PAPER_GRADER_TEST_EXE;
  const targetNewest = Math.max(fs.statSync(CPP_FILE).mtimeMs, fs.statSync(VERSION_MJS).mtimeMs);
  let needsBuild = !fs.existsSync(BUILT_EXE);
  if (!needsBuild) needsBuild = fs.statSync(BUILT_EXE).mtimeMs < targetNewest - 10;
  if (needsBuild) {
    const r = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS_SCRIPT, '-OutExe', BUILT_EXE],
      { encoding: 'utf8', timeout: 180000, windowsHide: true, env: process.env },
    );
    assert.equal(r.status, 0, `launcher build failed:\n${r.stdout}\n${r.stderr}`);
  }
  assert.equal(fs.existsSync(BUILT_EXE), true);
  return BUILT_EXE;
}

function runExe(exePath, args = [], { env = {}, cwd, timeout = 20000 } = {}) {
  return spawnSync(exePath, args, {
    cwd: cwd || os.tmpdir(),
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout,
    windowsHide: true,
  });
}

async function isPortFree(port = 4318) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/health', timeout: 250, agent: false }, (res) => {
      res.resume();
      resolve(false);
    });
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', (e) => resolve(e?.code === 'ECONNREFUSED'));
  });
}

async function waitForReady(exePath, env, timeoutMs = 18000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = runExe(exePath, ['--command', 'status', '--no-dialog'], { env, timeout: 5000 });
    if (r.status === 0) return true;
    await sleep(150);
  }
  return false;
}

function listNodeProcessesForMarker(marker) {
  const ps =
    "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; " +
    "Get-CimInstance Win32_Process -Filter \"Name = 'node.exe'\" | Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($env:TEST_MARKER, [StringComparison]::OrdinalIgnoreCase) -ge 0 } | Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress";
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], {
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
    env: { ...process.env, TEST_MARKER: marker },
  });
  const text = (r.stdout || '').trim();
  if (!text) return [];
  const parsed = JSON.parse(text);
  return Array.isArray(parsed) ? parsed : [parsed];
}

function getProcessInfo(pid) {
  const ps = `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Get-CimInstance Win32_Process -Filter "ProcessId = ${Number(pid)}" | Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], {
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  });
  const text = (r.stdout || '').trim();
  return text ? JSON.parse(text) : null;
}

test('[e2e-local] W05 launcher: PE static CRT GUI binary and C++ source native invariants', () => {
  const exe = ensureBuiltExe();
  if (DESKTOP_VERSION.includes('-rc.')) {
    const check = spawnSync('powershell.exe', [
      '-NoProfile', '-Command',
      '$v = (Get-Item -LiteralPath $env:PG_TEST_EXE).VersionInfo; ' +
      'if (!$v.IsPreRelease) { exit 1 }; $v.ProductVersion; $v.FileVersion',
    ], { encoding: 'utf8', windowsHide: true, env: { ...process.env, PG_TEST_EXE: exe } });
    assert.equal(check.status, 0, 'RC launcher must carry a prerelease version resource');
    assert.deepEqual(check.stdout.trim().split(/\r?\n/), [DESKTOP_VERSION, DESKTOP_VERSION]);
  }
  const pe = readPeInfo(exe);
  assert.equal(pe.machine, 0x8664, 'must be x64 PE');
  assert.equal(pe.magic, 0x20b, 'must be PE32+');
  assert.equal(pe.subsystem, 2, 'must be GUI subsystem (no console window)');
  assert.ok(pe.dlls.some((d) => /^KERNEL32\.dll$/i.test(d)));
  for (const dll of pe.dlls) {
    assert.doesNotMatch(dll, /^(VCRUNTIME|MSVCP|api-ms-win-crt|ucrtbase)/i, `static CRT expected, found import ${dll}`);
  }

  const cpp = fs.readFileSync(CPP_FILE, 'utf8');
  assert.doesNotMatch(cpp, /\bwsl\b|\bbash\b|\/mnt\/|\bsystem\s*\(|\bpopen\s*\(|\bpowershell\b|\bcurl\b/i);
  assert.match(cpp, /CreateProcessW\(/);
  assert.match(cpp, /wWinMain\(/);
  assert.ok(cpp.includes('打开阅卷台') && cpp.includes('退出服务'));
  assert.ok(cpp.includes('GeminiPaperGraderDesktop') && cpp.includes('Profile'));
});

test('[e2e-local] W05 real PaperGrader.exe lifecycle, double-click, port ownership, timeout/missing runtime and tray exit', async (t) => {
  const releaseLock = await acquirePort4318Lock();
  assert.equal(await isPortFree(4318), true, 'port 4318 free before launcher suite');

  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'pg-w05-exe-'));
  const unrelatedCwd = path.join(tmpRoot, '完全不相关的目录');
  await fsp.mkdir(unrelatedCwd, { recursive: true });

  const trackedSup = new Set();
  const allMarkers = [];

  async function makePortable(label, { withRuntime = true, serverCode = null } = {}) {
    const dir = path.join(tmpRoot, `便携 & 测试! ${label}`, '安装目录');
    stageCodeTree(dir);
    const exe = path.join(dir, 'PaperGrader.exe');
    linkOrCopy(BUILT_EXE, exe);
    if (withRuntime) {
      linkOrCopy(REAL_NODE, path.join(dir, 'runtime', 'node.exe'));
    }
    if (serverCode !== null) {
      await fsp.writeFile(path.join(dir, 'desktop', 'server.mjs'), serverCode, 'utf8');
    }
    const marker = path.join(dir, 'desktop', 'server.mjs');
    allMarkers.push(marker);
    const env = {
      LOCALAPPDATA: path.join(tmpRoot, `LocalAppData-${label}`),
      PAPER_GRADER_NO_BROWSER: '1',
      PAPER_GRADER_NO_DIALOG: '1',
      ELECTRON_RUN_AS_NODE: '',
      NODE_OPTIONS: '',
    };
    return { dir, exe, env, marker };
  }

  async function readLauncherLog(sbx) {
    const p = path.join(sbx.env.LOCALAPPDATA, 'GeminiPaperGraderDesktop', 'Logs', 'launcher.log');
    try {
      return await fsp.readFile(p, 'utf8');
    } catch {
      return '';
    }
  }

  function startSupervisor(sbx, extraArgs = ['--no-browser', '--no-dialog', '--yes'], extraEnv = {}) {
    const child = spawn(sbx.exe, extraArgs, {
      cwd: unrelatedCwd,
      env: { ...process.env, ...sbx.env, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    child.stderr.on('data', (d) => (stderr += d));
    const wrapper = {
      child,
      getStderr: () => stderr,
      stopIfRunning: () => {
        if (child.exitCode === null && child.signalCode === null) child.kill();
      },
    };
    trackedSup.add(wrapper);
    return wrapper;
  }

  t.after(async () => {
    for (const s of trackedSup) s.stopIfRunning();
    // Only kill leftover supervisor/service processes belonging to this test's tempRoot markers
    for (const m of allMarkers) {
      for (const p of listNodeProcessesForMarker(m)) {
        try {
          process.kill(p.ProcessId);
        } catch {}
      }
    }
    for (let i = 0; i < 50 && !(await isPortFree(4318)); i++) await sleep(100);
    await fsp.rm(tmpRoot, { recursive: true, force: true });
    await releaseLock();
  });

  await t.test('missing runtime -> immediate non-zero exit 3 with re-extract hint and no child spawned', async () => {
    const sbx = await makePortable('缺运行时', { withRuntime: false });
    const r = runExe(sbx.exe, ['--no-dialog'], { env: sbx.env, cwd: unrelatedCwd });
    assert.equal(r.status, 3, `expected exit 3, got ${r.status}: ${r.stderr}`);
    assert.match(r.stderr, /重新解压完整发布包|便携包文件不完整/);
    assert.match(r.stderr, /日志位置/);
    assert.equal(await isPortFree(4318), true);
  });

  await t.test('child server exits early -> non-zero exit 6 quickly and cleans own child', async () => {
    const sbx = await makePortable('子进程早退', { serverCode: 'process.exit(17);\n' });
    const started = Date.now();
    const r = runExe(sbx.exe, ['--no-dialog', '--no-browser'], { env: sbx.env, cwd: unrelatedCwd, timeout: 15000 });
    const ms = Date.now() - started;
    assert.equal(r.status, 6, `expected exit 6, got ${r.status}: ${r.stderr}`);
    assert.ok(ms < 10000, `must fail fast, took ${ms}ms`);
    assert.equal(await isPortFree(4318), true);
    assert.equal(listNodeProcessesForMarker(sbx.marker).length, 0);
  });

  await t.test('startup timeout (hanging server) -> exit 5 within bounded time and terminates only own child', async () => {
    const sbx = await makePortable('启动超时', { serverCode: 'setInterval(() => {}, 1000);\n' });
    const started = Date.now();
    const r = runExe(sbx.exe, ['--no-dialog', '--no-browser'], {
      env: { ...sbx.env, PAPER_GRADER_START_TIMEOUT_MS: '2200' },
      cwd: unrelatedCwd,
      timeout: 20000,
    });
    const ms = Date.now() - started;
    assert.equal(r.status, 5, `expected exit 5, got ${r.status}: ${r.stderr}`);
    assert.ok(ms < 15000, `timeout should be bounded, took ${ms}ms`);
    assert.match(r.stderr, /超时/);
    assert.equal(await isPortFree(4318), true, 'port 4318 released after timeout cleanup');
    assert.equal(listNodeProcessesForMarker(sbx.marker).length, 0, 'hanging child cleaned up');
  });

  await t.test('foreign software on 4318 -> exit 4 without killing foreign process', async () => {
    const foreignCode =
      "const http=require('http');http.createServer((q,r)=>{r.writeHead(200,{'content-type':'text/plain'});r.end('hello foreign');}).listen(4318,'127.0.0.1');";
    const foreign = spawn(REAL_NODE, ['-e', foreignCode], { windowsHide: true, stdio: 'ignore' });
    for (let i = 0; i < 50 && (await isPortFree(4318)); i++) await sleep(100);
    try {
      const sbx = await makePortable('外软件占用');
      const r = runExe(sbx.exe, ['--no-dialog'], { env: sbx.env, cwd: unrelatedCwd, timeout: 10000 });
      assert.equal(r.status, 4, `expected foreign port exit 4, got ${r.status}: ${r.stderr}`);
      assert.match(r.stderr, /4318.*占用/);
      assert.equal(foreign.exitCode, null, 'foreign process must not be killed');
    } finally {
      foreign.kill();
      await new Promise((r) => foreign.once('exit', r));
    }
    for (let i = 0; i < 40 && !(await isPortFree(4318)); i++) await sleep(100);
  });

  await t.test('full lifecycle: delayed instance record, unrelated cwd start, health win32 from bundled runtime, no child PowerShell/curl, double-click reopens window once, tray open/exit, other Node untouched', async () => {
    const sbx = await makePortable('完整生命周期');
    // The HTTP health endpoint is already live while a slow disk publishes the
    // record. Delay only this staged copy, on both cold start and restart.
    const control = path.join(sbx.dir, 'desktop', 'lib', 'instance-control.mjs');
    const source = await fsp.readFile(control, 'utf8');
    const publish = 'await fsp.rename(tmpRecord, finalRecord);';
    assert.ok(source.includes(publish));
    await fsp.writeFile(control, source.replace(publish, 'await new Promise(r => setTimeout(r, 1200));\n  ' + publish));
    // Unrelated long-running node process to prove exit cleanup never kills other Node programs
    const otherNode = spawn(REAL_NODE, ['-e', 'setInterval(()=>{},10000)'], { windowsHide: true, stdio: 'ignore' });
    const runningHandles = [];
    try {
      const sup = startSupervisor(sbx);
      runningHandles.push(sup);
      const ready = await waitForReady(sbx.exe, sbx.env);
      assert.equal(ready, true, `service did not become ready; stderr=${sup.getStderr()}\nlog=${await readLauncherLog(sbx)}`);

      const health = await fetch('http://127.0.0.1:4318/api/health').then((r) => r.json());
      assert.equal(health.ok, true);
      assert.equal(health.app, 'gemini-paper-grader-desktop');
      assert.equal(health.platform, 'win32');
      assert.equal(health.version, DESKTOP_VERSION);
      assert.equal('isWsl' in health, false);

      // Verify instance record & service process identity
      const instDir = path.join(sbx.env.LOCALAPPDATA, 'GeminiPaperGraderDesktop', 'instances');
      const files = await fsp.readdir(instDir);
      assert.equal(files.length, 1, 'one instance record for this install');
      const rec = JSON.parse(await fsp.readFile(path.join(instDir, files[0]), 'utf8'));
      assert.equal(rec.pid > 0, true);
      const svcProc = getProcessInfo(rec.pid);
      assert.ok(svcProc, 'service process must be running');
      assert.equal(path.resolve(svcProc.ExecutablePath).toLowerCase(), path.resolve(path.join(sbx.dir, 'runtime', 'node.exe')).toLowerCase(), 'service binary comes from package runtime\\node.exe');
      assert.ok(svcProc.CommandLine.includes(path.join(sbx.dir, 'desktop', 'server.mjs')));

      // Only ONE node server process for this sandbox
      assert.equal(listNodeProcessesForMarker(sbx.marker).length, 1);

      // Service spawned NO child processes (no PowerShell / curl / ping for startup or health)
      const psChildQuery = `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Get-CimInstance Win32_Process -Filter "ParentProcessId = ${Number(rec.pid)}" | Select-Object ProcessId,Name | ConvertTo-Json -Compress`;
      const childQ = spawnSync('powershell.exe', ['-NoProfile', '-Command', psChildQuery], { encoding: 'utf8', timeout: 10000, windowsHide: true });
      const kids = childQ.stdout.trim()
        ? (Array.isArray(JSON.parse(childQ.stdout.trim())) ? JSON.parse(childQ.stdout.trim()) : [JSON.parse(childQ.stdout.trim())])
        : [];
      const forbiddenKids = kids.filter((k) => /wsl|bash|powershell|pwsh|curl|ping|cmd\.exe/i.test(k.Name || ''));
      assert.deepEqual(forbiddenKids, [], `service must not spawn shell/curl/ping/wsl child processes, got: ${JSON.stringify(kids)}`);

      const log1 = await readLauncherLog(sbx);
      const openCount1 = (log1.match(/OpenWindow:/g) || []).length;
      assert.ok(openCount1 >= 1, 'initial window open logged');

      // Repeated double-click (second PaperGrader.exe invocation) -> exits 0 fast, reuses service, reopens window once
      const r2 = runExe(sbx.exe, ['--no-dialog', '--no-browser'], { env: sbx.env, cwd: unrelatedCwd, timeout: 10000 });
      assert.equal(r2.status, 0, `second double-click should exit 0, got ${r2.status}: ${r2.stderr}`);
      await sleep(200);
      assert.equal(listNodeProcessesForMarker(sbx.marker).length, 1, 'still only one service process');
      const log2 = await readLauncherLog(sbx);
      const openCount2 = (log2.match(/OpenWindow:/g) || []).length;
      assert.ok(openCount2 > openCount1, `double-click should trigger OpenWindow request (before=${openCount1}, after=${openCount2})`);
      assert.ok(log2.includes('--window-size=1440,920') && log2.includes('Profile'), 'window params and fixed Profile path preserved');
      assert.ok(log2.includes('http://127.0.0.1:4318'));

      // Tray "打开阅卷台" via command -> one more OpenWindow request, service unchanged
      const rOpen = runExe(sbx.exe, ['--command', 'open', '--no-browser'], { env: sbx.env });
      assert.equal(rOpen.status, 0);
      await sleep(200);
      const log3 = await readLauncherLog(sbx);
      assert.ok((log3.match(/OpenWindow:/g) || []).length > openCount2);

      // Tray "退出服务" (WM_COMMAND ID_EXIT -> pipe CLOSE -> app.close -> port released)
      const rExit = runExe(sbx.exe, ['--command', 'exit'], { env: sbx.env });
      assert.equal(rExit.status, 0);
      const supExit = await new Promise((resolve) => {
        const tmr = setTimeout(() => resolve('timeout'), 12000);
        sup.child.once('exit', (c) => {
          clearTimeout(tmr);
          resolve(c);
        });
      });
      assert.equal(supExit, 0, `supervisor should exit 0 cleanly, got ${supExit}, stderr=${sup.getStderr()}`);

      for (let i = 0; i < 40 && !(await isPortFree(4318)); i++) await sleep(100);
      assert.equal(await isPortFree(4318), true, 'port 4318 released after tray exit');
      assert.throws(() => process.kill(rec.pid, 0), 'service process must have exited');
      assert.equal(otherNode.exitCode, null, 'unrelated Node program must still be running');

      // Restart after clean exit -> new service PID, works again, exit again
      const sup2 = startSupervisor(sbx);
      runningHandles.push(sup2);
      assert.equal(await waitForReady(sbx.exe, sbx.env), true, 'restart should succeed after clean exit');
      runExe(sbx.exe, ['--command', 'exit'], { env: sbx.env });
      await new Promise((resolve) => {
        const tmr = setTimeout(resolve, 8000);
        sup2.child.once('exit', () => {
          clearTimeout(tmr);
          resolve();
        });
      });
      for (let i = 0; i < 40 && !(await isPortFree(4318)); i++) await sleep(100);
      assert.equal(await isPortFree(4318), true);
    } finally {
      runExe(sbx.exe, ['--command', 'exit'], { env: sbx.env, timeout: 5000 });
      await sleep(300);
      for (const h of runningHandles) h.stopIfRunning();
      otherNode.kill();
      for (let i = 0; i < 30 && !(await isPortFree(4318)); i++) await sleep(100);
    }
  });

  await t.test('another install directory occupying 4318 with same version -> refuses to connect/kill and never opens browser to it', async () => {
    const sbxB = await makePortable('目录B占用者');
    const sharedLocalApp = path.join(tmpRoot, 'SharedLocalApp-两目录');
    sbxB.env.LOCALAPPDATA = sharedLocalApp;
    const supB = startSupervisor(sbxB);
    try {
      assert.equal(await waitForReady(sbxB.exe, sbxB.env), true, 'B should start');
      const instFiles = await fsp.readdir(path.join(sharedLocalApp, 'GeminiPaperGraderDesktop', 'instances'));
      const recB = JSON.parse(await fsp.readFile(path.join(sharedLocalApp, 'GeminiPaperGraderDesktop', 'instances', instFiles[0]), 'utf8'));
      // STATUS can succeed just before B logs its first OpenWindow request.
      for (let i = 0; i < 60 && !(await readLauncherLog(sbxB)).includes('OpenWindow:'); i++) await sleep(50);
      const openBBefore = ((await readLauncherLog(sbxB)).match(/OpenWindow:/g) || []).length;
      assert.equal(openBBefore, 1, 'B must have issued its own open request before the baseline');

      const sbxA = await makePortable('目录A误连者');
      sbxA.env.LOCALAPPDATA = sharedLocalApp;
      const rA = runExe(sbxA.exe, ['--no-dialog', '--no-browser'], { env: sbxA.env, cwd: unrelatedCwd, timeout: 12000 });
      assert.equal(rA.status, 7, `expected other-instance exit 7, got ${rA.status}: ${rA.stderr}`);
      assert.match(rA.stderr, /占用|退出原实例|实例/);

      const health = await fetch('http://127.0.0.1:4318/api/health').then((r) => r.json());
      assert.equal(health.ok, true);
      assert.doesNotThrow(() => process.kill(recB.pid, 0), 'B service process still alive');
      assert.equal(listNodeProcessesForMarker(sbxB.marker).length, 1);
      assert.equal(listNodeProcessesForMarker(sbxA.marker).length, 0, 'A must not spawn or connect its own data');
      const logBAfter = await fsp.readFile(path.join(sharedLocalApp, 'GeminiPaperGraderDesktop', 'Logs', 'launcher.log'), 'utf8');
      assert.equal((logBAfter.match(/OpenWindow:/g) || []).length, openBBefore, 'A must not open browser to B port');
    } finally {
      runExe(sbxB.exe, ['--command', 'exit'], { env: sbxB.env });
      await new Promise((resolve) => {
        const tmr = setTimeout(() => resolve(), 8000);
        supB.child.once('exit', () => {
          clearTimeout(tmr);
          resolve();
        });
      });
      supB.stopIfRunning();
    }
    for (let i = 0; i < 40 && !(await isPortFree(4318)); i++) await sleep(100);
    assert.equal(await isPortFree(4318), true, 'B cleanly releases port 4318');
  });

  await t.test('portable release BATs delegate to EXE and service can be exited via local control', async () => {
    const sbx = await makePortable('BAT转调验证');
    const env = { ...process.env, ...sbx.env, PAPER_GRADER_AUTO_CONFIRM_EXIT: '1', TEMP: process.env.TEMP, TMP: process.env.TMP };
    for (const bat of ['start-paper-grader.bat', '启动试卷阅卷助手.bat']) {
      try {
        const r = spawnSync(CMD_EXE, [`/d /s /c ""${path.join(sbx.dir, bat)}""`], {
          cwd: unrelatedCwd,
          env,
          windowsVerbatimArguments: true,
          encoding: 'utf8',
          timeout: 10000,
          windowsHide: true,
        });
        assert.equal(r.status, 0, `${bat} delegate failed: ${r.stdout} ${r.stderr}`);
        assert.equal(await waitForReady(sbx.exe, sbx.env), true, `service ready after ${bat}; log=${await readLauncherLog(sbx)}`);
        assert.equal(listNodeProcessesForMarker(sbx.marker).length, 1);
      } finally {
        runExe(sbx.exe, ['--command', 'exit'], { env, timeout: 20000 });
        for (let i = 0; i < 60 && !(await isPortFree(4318)); i++) await sleep(150);
      }
      assert.equal(await isPortFree(4318), true, `port released after ${bat} run`);
    }
  });
});
