// Cross-process lock for tests that must bind fixed port 4318 under `node --test` parallel file execution.
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const LOCK_PATH = path.join(os.tmpdir(), 'gemini-grader-test-port-4318.lock');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

export async function acquirePort4318Lock(timeoutMs = 90000) {
  const started = Date.now();
  for (;;) {
    try {
      const fh = await fsp.open(LOCK_PATH, 'wx');
      await fh.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() }));
      await fh.close();
      let released = false;
      return async function release() {
        if (released) return;
        released = true;
        await fsp.unlink(LOCK_PATH).catch(() => {});
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      // Inspect existing lock for dead owner or expired stale lock; steal atomically via rename.
      let ownerPid = null;
      let at = 0;
      try {
        const data = JSON.parse(await fsp.readFile(LOCK_PATH, 'utf8'));
        ownerPid = Number(data.pid);
        at = Number(data.at) || 0;
      } catch {
        try {
          const st = await fsp.stat(LOCK_PATH);
          at = st.mtimeMs;
        } catch {}
      }
      const alive = await pidAlive(ownerPid);
      if (!alive || Date.now() - at > 180000) {
        const stealPath = `${LOCK_PATH}.steal-${process.pid}-${Date.now()}`;
        try {
          await fsp.rename(LOCK_PATH, stealPath);
          await fsp.unlink(stealPath).catch(() => {});
          continue;
        } catch {
          // Another process stole it first; retry loop.
        }
      }
      if (Date.now() - started > timeoutMs) {
        throw new Error('Timed out waiting for port 4318 test lock');
      }
      await sleep(150);
    }
  }
}
