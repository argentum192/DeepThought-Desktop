import { spawn } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { PROJECT_ROOT } from './paths.mjs';

const unavailable = '本地 EduOCR 中文组件缺失或版本不符，请将完整的 EduOCR 文件夹放在程序根目录。';
const failed = '本地笔迹识别失败，请检查中文组件和原图。已保存的成绩不受影响。';
const failure = (message, statusCode = 503) => Object.assign(new Error(message), { statusCode });

// One lazy, CPU-only process per desktop server. Its input consists of a numerical
// layout header and a bounded series of scan bytes. No input paths or cloud keys.
export function createEduOcr({
  root = path.join(PROJECT_ROOT, 'EduOCR'),
  launch = spawn,
  timeoutMs = 240_000,
  idleMs = 60_000,
} = {}) {
  const python = path.join(root, 'python.exe');
  const worker = path.join(root, 'worker.py');
  let child, active, idle;
  let closed = false;

  async function status() {
    try {
      const meta = JSON.parse(await readFile(path.join(root, 'pack.json'), 'utf8'));
      const required = [python, worker, path.join(root, 'best.pth'), path.join(root, 'python312._pth')];
      if (meta.protocol === 2) required.push(path.join(root, 'locate.py'));
      const files = await Promise.all(required.map(file => stat(file)));
      if (!closed && [1, 2].includes(meta.protocol) && meta.model === 'EduOCR-zh' &&
          files.every(f => f.isFile()) && files[2].size === 134278186)
        return { ready: true, automatic: meta.protocol === 2 };
    } catch { /* Optional pack not installed. */ }
    return { ready: false, message: unavailable };
  }

  function stop(err = failure(failed)) {
    clearTimeout(idle);
    const previous = child;
    child = undefined;
    previous?.kill();
    active?.finish(err);
  }

  function start() {
    const env = {};
    for (const key of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'ProgramFiles', 'NUMBER_OF_PROCESSORS'])
      if (process.env[key]) env[key] = process.env[key];
    const proc = launch(python, ['-I', '-B', '-X', 'utf8', '-u', worker], {
      cwd: root, env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    });
    child = proc;
    const fail = () => { if (child === proc) stop(); };
    proc.once('error', fail);
    proc.once('close', fail);
    proc.stdin.on('error', fail);
    proc.stdout.on('error', fail);
    proc.stdout.setEncoding('utf8');
    let text = '';
    proc.stdout.on('data', (chunk) => {
      if (child !== proc) return;
      text += chunk;
      if (!active || text.length > 256 * 1024) return fail();
      if (!text.includes('\n')) return;
      try {
        const { rows } = JSON.parse(text);
        text = '';
        if (!Array.isArray(rows)) return fail();
        active.finish(null, rows);
        idle = setTimeout(() => stop(), idleMs);
        idle.unref();
      } catch { fail(); }
    });
  }

  function recognize({ images, boxes, targets, areas, rotations }, signal) {
    if (closed || signal?.aborted) throw failure('笔迹复核已停止。', 409);
    if (active) throw failure('本机正在识别其他试卷，请稍后重试。', 409);
    clearTimeout(idle);
    if (!child) {
      try { start(); } catch { throw failure(failed); }
    }
    return new Promise((resolve, reject) => {
      const abort = () => stop(failure('笔迹复核已停止。', 409));
      const timer = setTimeout(() => stop(failure('本地笔迹识别超时，原成绩保留。', 504)), timeoutMs);
      signal?.addEventListener('abort', abort, { once: true });
      active = {
        finish(err, rows) {
          clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          active = undefined;
          if (err) reject(err);
          else resolve(rows);
        },
      };
      try {
        child.stdin.write(JSON.stringify({ sizes: images.map(b => b.length), boxes, targets, areas, rotations }) + '\n');
        for (const bytes of images) child.stdin.write(bytes);
      } catch { stop(); }
    });
  }
  return { status, recognize, close() { closed = true; stop(); } };
}
