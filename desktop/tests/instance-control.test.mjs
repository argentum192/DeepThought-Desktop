import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createDesktopServer } from '../server.mjs';
import {
  defaultInstanceRecordPath,
  instanceScopeHash,
  startInstanceControl,
} from '../lib/instance-control.mjs';
import { DESKTOP_VERSION } from '../lib/version.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_MJS_URL = pathToFileURL(path.resolve(__dirname, '..', 'server.mjs')).href;
const CONTROL_MJS_URL = pathToFileURL(path.resolve(__dirname, '..', 'lib', 'instance-control.mjs')).href;

function pipeRoundTrip(pipeName, line) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(pipeName);
    let buf = '';
    sock.setTimeout(5000, () => {
      sock.destroy();
      reject(new Error('pipe round trip timed out'));
    });
    sock.on('connect', () => sock.write(line + '\n'));
    sock.on('data', (d) => {
      buf += d.toString('utf8');
    });
    sock.on('end', () => resolve(buf));
    sock.on('error', reject);
  });
}

test('W05 instance-control module: token-protected STATUS over named pipe, record lifecycle and clean close', async () => {
  assert.equal(instanceScopeHash('C:\\Foo\\Bar'), instanceScopeHash('c:\\foo\\bar\\'));
  assert.notEqual(instanceScopeHash('C:\\Foo\\Bar'), instanceScopeHash('C:\\Foo\\Baz'));

  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'pg-w05-ctrl-'));
  const installRoot = path.join(tmp, '安装目录');
  const dataDir = path.join(installRoot, 'desktop', 'data');
  const env = { ...process.env, LOCALAPPDATA: path.join(tmp, 'LocalAppData') };
  const recordPath = path.join(env.LOCALAPPDATA, 'GeminiPaperGraderDesktop', 'instances', 'test.json');
  const pipeName = `\\\\.\\pipe\\pg_test_${process.pid}_${Date.now()}`;
  const app = createDesktopServer({ dataDir, fetcher: async () => { throw new Error('no network'); } });
  const addr = await app.listen(0, '127.0.0.1');
  const control = await startInstanceControl({
    installRoot,
    serverApp: app,
    listenPort: addr.port,
    pipeName,
    recordPath,
    exitProcess: () => {}, // unit test overrides exit so test runner never exits
  });
  try {
    const rec = JSON.parse(await fsp.readFile(recordPath, 'utf8'));
    assert.equal(rec.pid, process.pid);
    assert.equal(rec.token, control.token);
    assert.equal(rec.installRoot, path.resolve(installRoot));

    assert.equal(await pipeRoundTrip(pipeName, 'STATUS wrong-token'), 'ERR unauthorized\n');
    assert.equal(await pipeRoundTrip(pipeName, 'BAD_CMD'), 'ERR unauthorized\n');
    const status = JSON.parse(await pipeRoundTrip(pipeName, `STATUS ${control.token}`));
    assert.equal(status.ok, true);
    assert.equal(status.pid, process.pid);
    assert.equal(status.listenPort, addr.port);
    assert.equal(status.version, DESKTOP_VERSION);
    assert.equal(status.installRoot, path.resolve(installRoot));
  } finally {
    await control.close();
    await app.close();
  }
  assert.equal((await pipeRoundTripSafe(pipeName, 'STATUS x')), null, 'pipe closed after control.close()');
  await fsp.rm(tmp, { recursive: true, force: true });
});

async function pipeRoundTripSafe(pipeName, line) {
  try {
    return await pipeRoundTrip(pipeName, line);
  } catch {
    return null;
  }
}

test('W05 child process: CLOSE with valid token calls app.close(), releases port, removes record and exits 0', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'pg-w05-close-'));
  const installRoot = path.join(tmp, '便携版 目录');
  const recordPath = path.join(tmp, 'instances', 'child.json');
  const pipeName = `\\\\.\\pipe\\pg_test_child_${process.pid}_${Date.now()}`;
  const childScript = [
    `import { createDesktopServer } from ${JSON.stringify(SERVER_MJS_URL)};`,
    `import { startInstanceControl } from ${JSON.stringify(CONTROL_MJS_URL)};`,
    `import fs from 'node:fs';`,
    `const app = createDesktopServer({ dataDir: ${JSON.stringify(path.join(installRoot, 'desktop', 'data'))}, fetcher: async () => ({ ok: false }) });`,
    `await app.listen(0, '127.0.0.1');`,
    `const port = app.server.address().port;`,
    `let closedCalled = 0;`,
    `const origClose = app.close;`,
    `app.close = async () => { closedCalled++; await origClose(); };`,
    `await startInstanceControl({ installRoot: ${JSON.stringify(installRoot)}, serverApp: app, listenPort: port, pipeName: ${JSON.stringify(pipeName)}, recordPath: ${JSON.stringify(recordPath)} });`,
    `fs.writeFileSync(${JSON.stringify(path.join(tmp, 'ready.json'))}, JSON.stringify({ pid: process.pid, port }));`,
    `process.on('beforeExit', () => { if (closedCalled < 1) process.exit(99); });`,
  ].join('\n');

  const child = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
    cwd: os.tmpdir(),
    env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, PATH: path.dirname(process.execPath), ELECTRON_RUN_AS_NODE: '', NODE_OPTIONS: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  child.stderr.on('data', (d) => (stderr += d));
  const readyFile = path.join(tmp, 'ready.json');
  for (let i = 0; i < 100 && child.exitCode === null; i++) {
    try {
      await fsp.access(readyFile);
      break;
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  try {
    const info = JSON.parse(await fsp.readFile(readyFile, 'utf8'));
    const rec = JSON.parse(await fsp.readFile(recordPath, 'utf8'));
    assert.equal(rec.pid, info.pid);

    // Wrong token CLOSE must be rejected and leave service alive
    assert.equal(await pipeRoundTrip(pipeName, 'CLOSE attacker-token'), 'ERR unauthorized\n');
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(child.exitCode, null);
    const health = await fetch(`http://127.0.0.1:${info.port}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true);

    // Valid token CLOSE -> BYE then app.close() and exit 0
    assert.equal(await pipeRoundTrip(pipeName, `CLOSE ${rec.token}`), 'BYE\n');
    const exitCode = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve('timeout'), 8000);
      child.once('exit', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    assert.equal(exitCode, 0, `expected clean exit 0, stderr: ${stderr}`);
    await assert.rejects(fetch(`http://127.0.0.1:${info.port}/api/health`), 'HTTP port closed after app.close()');
    await assert.rejects(fsp.access(recordPath), 'instance record removed');
  } finally {
    if (child.exitCode === null) child.kill();
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});
