// Per-install local-only instance control channel for Windows desktop launcher.
// - Windows Named Pipe (not a TCP port, so no public HTTP shutdown endpoint is added).
// - Protected by a random per-start token stored in user-private %LOCALAPPDATA% instance record file.
// - Never exposes data paths via /api/health. Local record lives under user profile.

import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DESKTOP_VERSION } from './version.mjs';

export function normalizeInstallRootKey(installRoot) {
  let s = path.win32.resolve(String(installRoot || '')).replaceAll('/', '\\');
  while (s.length > 3 && s.endsWith('\\')) s = s.slice(0, -1);
  return s.toLowerCase();
}

// FNV-1a 64-bit over UTF-8 bytes; matches C++ launcher FnvHashHex for default naming.
export function instanceScopeHash(installRoot) {
  const key = normalizeInstallRootKey(installRoot);
  let h = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (const b of Buffer.from(key, 'utf8')) {
    h ^= BigInt(b);
    h = (h * prime) & mask;
  }
  return h.toString(16).padStart(16, '0');
}

export function instanceRecordDir(env = process.env) {
  const base = env.LOCALAPPDATA || path.join(os.tmpdir(), 'pg-localappdata');
  return path.join(base, 'GeminiPaperGraderDesktop', 'instances');
}

export function defaultInstanceRecordPath(installRoot, env = process.env) {
  return path.join(instanceRecordDir(env), `${instanceScopeHash(installRoot)}.json`);
}

export function defaultControlPipeName(installRoot) {
  return `\\\\.\\pipe\\GeminiPaperGrader_${instanceScopeHash(installRoot)}`;
}

function safeTokenEqual(a, b) {
  const da = crypto.createHash('sha256').update(String(a || '')).digest();
  const db = crypto.createHash('sha256').update(String(b || '')).digest();
  return crypto.timingSafeEqual(da, db);
}

/**
 * Start a local named-pipe control server and write the local instance record.
 * Supported commands (single UTF-8 line):
 *   STATUS <token>\n -> JSON { ok, pid, listenPort, installRoot, version }\n
 *   CLOSE  <token>\n -> BYE\n, then app.close() and process exit.
 */
export async function startInstanceControl({
  installRoot,
  serverApp,
  listenPort = null,
  pipeName,
  recordPath,
  token,
  exitProcess = (code) => process.exit(code),
  onBeforeExit = null,
} = {}) {
  if (!serverApp || !serverApp.server || typeof serverApp.close !== 'function') {
    throw new Error('startInstanceControl requires serverApp with server and close()');
  }
  const rootAbs = path.resolve(installRoot);
  const finalPipe =
    pipeName || process.env.PG_CONTROL_PIPE || defaultControlPipeName(rootAbs);
  const finalRecord =
    recordPath ||
    process.env.PG_INSTANCE_RECORD ||
    defaultInstanceRecordPath(rootAbs);

  const authToken = token || crypto.randomBytes(24).toString('hex');
  const getPort = () =>
    Number(listenPort || (serverApp.server.address() && serverApp.server.address().port) || 0);

  let closed = false;
  let closeRequested = false;
  const sockets = new Set();

  async function shutdownViaControl() {
    if (closeRequested) return;
    closeRequested = true;
    const forceTimer = setTimeout(() => {
      exitProcess(0);
    }, 5000);
    if (forceTimer && typeof forceTimer.unref === 'function') forceTimer.unref();

    try {
      for (const s of sockets) s.destroy();
      sockets.clear();
      if (pipeServer.listening) {
        await new Promise((resolve) => pipeServer.close(() => resolve()));
      }
      await removeOwnRecordFile();
      if (typeof onBeforeExit === 'function') await onBeforeExit();
      if (serverApp.server.closeIdleConnections) serverApp.server.closeIdleConnections();
      await serverApp.close();
      clearTimeout(forceTimer);
      exitProcess(0);
    } catch {
      clearTimeout(forceTimer);
      exitProcess(0);
    }
  }

  const pipeServer = net.createServer((socket) => {
    sockets.add(socket);
    socket.setTimeout(5000, () => socket.destroy());
    let buf = '';
    socket.on('data', (chunk) => {
      if (buf.length > 8192) {
        socket.destroy();
        return;
      }
      buf += chunk.toString('utf8');
      const idx = buf.indexOf('\n');
      if (idx < 0) return;
      const line = buf.slice(0, idx).replace(/\r$/, '').trim();
      const sp = line.indexOf(' ');
      const cmd = sp >= 0 ? line.slice(0, sp).toUpperCase() : line.toUpperCase();
      const arg = sp >= 0 ? line.slice(sp + 1).trim() : '';

      if (cmd === 'STATUS' && safeTokenEqual(arg, authToken)) {
        socket.end(
          JSON.stringify({
            ok: true,
            pid: process.pid,
            listenPort: getPort(),
            installRoot: rootAbs,
            version: DESKTOP_VERSION,
          }) + '\n',
        );
        return;
      }
      if (cmd === 'CLOSE' && safeTokenEqual(arg, authToken)) {
        socket.end('BYE\n', () => {
          setImmediate(() => {
            void shutdownViaControl();
          });
        });
        return;
      }
      socket.end('ERR unauthorized\n');
    });
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise((resolve, reject) => {
    pipeServer.once('error', reject);
    pipeServer.listen(finalPipe, resolve);
  });

  async function removeOwnRecordFile() {
    try {
      const raw = await fsp.readFile(finalRecord, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && safeTokenEqual(parsed.token, authToken)) {
        await fsp.unlink(finalRecord).catch(() => {});
      }
    } catch {}
  }

  const record = {
    version: DESKTOP_VERSION,
    installRoot: rootAbs,
    pid: process.pid,
    execPath: process.execPath,
    listenPort: getPort(),
    pipeName: finalPipe,
    token: authToken,
    startedAtMs: Date.now(),
  };
  await fsp.mkdir(path.dirname(finalRecord), { recursive: true });
  const tmpRecord = `${finalRecord}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  await fsp.writeFile(tmpRecord, JSON.stringify(record, null, 2) + '\n', 'utf8');
  await fsp.rename(tmpRecord, finalRecord);

  const syncCleanup = () => {
    if (closed) return;
    closed = true;
    try {
      const raw = fs.readFileSync(finalRecord, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && safeTokenEqual(parsed.token, authToken)) {
        fs.unlinkSync(finalRecord);
      }
    } catch {}
  };
  process.once('exit', syncCleanup);

  return {
    pipeName: finalPipe,
    recordPath: finalRecord,
    token: authToken,
    async close() {
      if (closed) return;
      closed = true;
      process.removeListener('exit', syncCleanup);
      for (const s of sockets) s.destroy();
      sockets.clear();
      if (pipeServer.listening) {
        await new Promise((resolve) => pipeServer.close(() => resolve()));
      }
      await removeOwnRecordFile();
    },
  };
}
