// Source launcher only. Never stop a process by port or PID.
import net from 'node:net';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  defaultControlPipeName, defaultInstanceRecordPath, normalizeInstallRootKey,
} from '../desktop/lib/instance-control.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));

function exchange(pipe, line) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(pipe);
    let reply = '';
    socket.setTimeout(3000, () => socket.destroy(new Error('服务控制通道响应超时')));
    socket.setEncoding('utf8');
    socket.on('error', reject);
    socket.on('connect', () => socket.write(line + '\n'));
    socket.on('data', part => { reply += part; });
    socket.on('end', () => resolve(reply.trim()));
  });
}

async function portBusy() {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(4318, '127.0.0.1');
    socket.setTimeout(1500, () => socket.destroy(new Error('检查本机服务超时')));
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', err => err.code === 'ECONNREFUSED' ? resolve(false) : reject(err));
  });
}

export async function stopSourceServer({
  root = project, busy = portBusy, send = exchange, read = readFile, wait = sleep,
} = {}) {
  if (!await busy()) return;
  const pipe = defaultControlPipeName(root);
  const same = r => r?.listenPort === 4318 && r.installRoot &&
    normalizeInstallRootKey(r.installRoot) === normalizeInstallRootKey(root);
  const wrong = new Error('无法确认是本目录启动的后台，请先从原启动目录退出旧服务。');
  let record;
  try {
    record = JSON.parse(await read(defaultInstanceRecordPath(root), 'utf8'));
  } catch { throw wrong; }
  if (!same(record) || record.pipeName !== pipe || !/^[a-f0-9]{48}$/.test(record.token)) throw wrong;
  const status = JSON.parse(await send(pipe, 'STATUS ' + record.token));
  if (!status.ok || !same(status) || status.pid !== record.pid) throw wrong;
  if (await send(pipe, 'CLOSE ' + record.token) !== 'BYE') throw new Error('旧服务未确认退出');
  for (let i = 0; i < 60; i++) {
    await wait(150);
    if (!await busy()) return;
  }
  throw new Error('旧服务尚未释放端口，请稍后再试。');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.includes('--verify')) {
      const res = await fetch('http://127.0.0.1:4318/api/daily/capabilities', {signal: AbortSignal.timeout(4000)});
      const features = await res.json();
      if (!res.ok || features.crossReview !== 1 || features.singleSide !== true)
        throw new Error('新版逐空服务校验失败，请确认正在运行源码版。');
      console.log('单面批阅和跨卷复核已就绪。');
    } else {
      await stopSourceServer();
    }
  } catch (e) {
    console.error('重启失败：' + (e.code || (e instanceof SyntaxError ? '服务响应异常' : e.message)));
    process.exitCode = 1;
  }
}
