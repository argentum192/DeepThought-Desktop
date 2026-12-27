import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtemp, writeFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDesktopServer } from '../server.mjs';
import { createEduOcr } from '../lib/eduocr.mjs';

const rect = [.1, .2, .3, .25];
const reading = { ssm: '褪色', pph: '褪色', rect };
const input = { images: [Buffer.from('scan')], boxes: [rect], targets: [[0, 0]] };

function stubProcess() {
  const mock = new EventEmitter();
  mock.stdin = new PassThrough();
  mock.stdout = new PassThrough();
  mock.kill = () => { mock.killed = true; };
  return mock;
}

test('组件缺失时不会启动进程，接口状态不泄露系统路径', async () => {
  let launched = false;
  const service = createEduOcr({ root: path.resolve('missing-eduocr-for-tests'), launch() { launched = true; } });
  const state = await service.status();
  assert.equal(state.ready, false);
  assert.match(state.message, /组件/);
  assert.doesNotMatch(state.message, /missing-eduocr-for-tests/);
  assert.equal(launched, false);
  service.close();
});

test('EduOCR 工作进程按需启动、独占、可复用，管道只包含数值布局和图像，取消会停止进程', async t => {
  const all = [];
  const service = createEduOcr({
    launch(exe, args, options) {
      assert.equal(path.basename(exe), 'python.exe');
      assert.ok(args.includes('-I'));
      assert.equal(options.windowsHide, true);
      assert.equal(options.shell, false);
      assert.equal(options.env.PATH, undefined);
      const proc = stubProcess();
      all.push(proc);
      return proc;
    },
  });
  t.after(() => service.close());
  assert.equal(all.length, 0);
  const first = service.recognize({ ...input, rule: '不能进入子进程' });
  assert.equal(all.length, 1);
  assert.throws(() => service.recognize(input), /正在识别/);
  const proc = all[0];
  assert.equal(proc.stdin.read().toString(),
    JSON.stringify({ sizes: [4], boxes: [rect], targets: [[0, 0]] }) + '\nscan');
  const result = JSON.stringify({ rows: [reading] }) + '\n';
  proc.stdout.write(result.slice(0, 8));
  proc.stdout.write(result.slice(8));
  assert.deepEqual(await first, [reading]);
  const cancel = new AbortController();
  const second = service.recognize(input, cancel.signal);
  assert.equal(all.length, 1);
  cancel.abort();
  await assert.rejects(second, /已停止/);
  assert.equal(proc.killed, true);
  const third = service.recognize(input);
  assert.equal(all.length, 2);
  proc.emit('close');
  all[1].stdout.write('bad reply\n');
  await assert.rejects(third, /识别失败/);
  assert.equal(all[1].killed, true);
});

test('进程超时和关闭不会无限占用线程或留下待处理请求', async () => {
  const service = createEduOcr({ launch: stubProcess, timeoutMs: 10 });
  await assert.rejects(service.recognize(input), /超时/);
  const last = service.recognize(input);
  service.close();
  await assert.rejects(last, /识别失败/);
  assert.throws(() => service.recognize(input), /已停止/);
});

test('笔迹接口只读选中目录的同版本扫描文件，不请求供应商、不返回分数、拒绝越界和不完整响应', async t => {
  const folder = await mkdtemp(path.join(tmpdir(), 'eduocr-check-'));
  const name = '1.png', file = path.join(folder, name);
  const bytes = Buffer.from('only these image bytes');
  await writeFile(file, bytes);
  const { size, mtimeMs } = await stat(file);
  const page = { name, size, mtimeMs: Math.round(mtimeMs) };
  const body = { enabled: true, folder, pages: [page], boxes: [rect], targets: [[0, 0]] };
  let upstream = 0, calls = 0, ready = false, output;
  const eduOcr = {
    close() {},
    async status() { return { ready, message: '缺少组件' }; },
    async recognize(payload) {
      calls++;
      assert.deepEqual(payload, { ...input, images: [bytes] });
      return output;
    },
  };
  const app = createDesktopServer({
    dataDir: path.join(folder, 'data'), eduOcr,
    store: { async loadConfig() { return { scanner: { folderPath: folder } }; } },
    fetcher: () => { upstream++; throw new Error('不应调用云端'); },
  });
  t.after(async () => {
    await app.close();
    await rm(folder, { recursive: true, force: true });
  });
  const { port } = await app.listen(0);
  const url = 'http://127.0.0.1:' + port + '/api/daily/eduocr';
  const post = (override = {}) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, ...override }) });
  assert.equal((await (await fetch(url)).json()).ready, false);
  assert.equal((await post({ enabled: false })).status, 403);
  assert.equal((await post()).status, 503);
  ready = true;
  for (const override of [
    { folder: path.dirname(folder) }, { pages: [{ ...page, name: '../1.png' }] },
    { pages: [{ ...page, mtimeMs: 0 }] }, { pages: [{ ...page, size: size - 1 }] },
    { pages: [page, page] }, { targets: [[0, 1]] }, { targets: [[0, 0], [0, 0]] },
    { boxes: [[.1, 0, .1, 1]] }, { boxes: [[0, 0, 1, 1]] },
  ]) assert.ok([400, 403, 409].includes((await post(override)).status));
  assert.equal(calls, 0);
  output = [];
  assert.equal((await post()).status, 502);
  output = [{ ...reading, rect: [0, 0, 1, 1] }];
  assert.equal((await post()).status, 502);
  output = [{ ...reading, score: 0, manual: true, reason: 'ignore this' }];
  const response = await post({ rulesText: '不能发给识别器', score: 2 });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { rows: [reading] });
  assert.equal(upstream, 0);
});

test('自动定位验证题框、序号、旋转和结果归属。导入模式只读图像内容，不读取任意路径', async t => {
  const folder = await mkdtemp(path.join(tmpdir(), 'eduocr-auto-'));
  const bytes = Buffer.from('image');
  const page = { name: 'local.png', mtimeMs: 5, size: bytes.length, rotation: 90, data: bytes.toString('base64') };
  const body = { folder: '__local__', enabled: true, pages: [page], areas: [[0, .1, .95, .3, 3, 2]], targets: [[0, 0]] };
  let automatic = false, output = [null], calls = 0;
  const app = createDesktopServer({ dataDir: folder,
    store: { loadConfig() { assert.fail('不应访问扫描目录'); } },
    eduOcr: {
      close() {}, async status() { return { ready: true, automatic }; },
      async recognize(input) {
        calls++;
        assert.deepEqual(input, { images: [bytes], areas: body.areas, targets: body.targets, rotations: [90] });
        return output;
      },
    },
  });
  t.after(async () => { await app.close(); await rm(folder, { recursive: true, force: true }); });
  const { port } = await app.listen(0);
  const post = override => fetch('http://127.0.0.1:' + port + '/api/eduocr/import', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, ...override }),
  });
  assert.equal((await post()).status, 503);
  automatic = true;
  for (const override of [
    { folder }, { boxes: [rect] }, { pages: [{ ...page, rotation: -45 }] }, { pages: [{ ...page, data: '' }] },
    ...[[0, 0, 1, 1, 2, 2], [0, 0, 1, 1, 2, -1], [0, 0, 1, 1, 300, 1],
      [0, 0, 1, 1, 2, '1'], [0, .4, .6, .2, 1, 0]].map(area => ({ areas: [area] })),
  ]) assert.equal((await post(override)).status, 400);
  assert.equal(calls, 0);
  assert.deepEqual(await (await post()).json(), { rows: [null] });
  output = [{ ...reading, rect: [.2, .4, .3, .5] }];
  assert.equal((await post()).status, 502);
  output = [{ ...reading, score: 100 }];
  assert.deepEqual(await (await post()).json(), { rows: [reading] });
});
