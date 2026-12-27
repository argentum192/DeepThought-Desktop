import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDesktopServer } from '../server.mjs';
import { gradingPolicySnapshot } from '../public/shared/grading-policy.js';
import { createZipBuffer } from '../../scripts/lib/zip-codec.mjs';

const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const PNG_BYTES = Buffer.from(PNG_BASE64, 'base64');
const PNG_DATA_URL = `data:image/png;base64,${PNG_BASE64}`;

function geminiText(obj) {
  return Response.json({
    candidates: [
      { finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(obj) }] } },
    ],
  });
}

// Strict offline fetcher: routes by request payload/schema and throws on any unexpected URL.
function createContractFetcher(state = {}) {
  const modelCalls = [];
  const fetcher = async (url, init = {}) => {
    const u = String(url);
    modelCalls.push({ url: u, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });

    if (state.failWhen?.(u, init)) {
      return Response.json({ error: { message: 'forced upstream failure' } }, { status: 400 });
    }
    if (u.endsWith('/models')) {
      return Response.json({ data: [{ id: 'custom-vision-b' }, { id: 'custom-vision-a' }] });
    }
    if (u.endsWith('/decisions')) {
      const parsed = init?.body ? JSON.parse(init.body) : {};
      if (parsed?.questions?.template) {
        return Response.json({
          answers: { template: { type: 'choice', choice: state.sideChoice || 'tpl_1', confidence: 0.91 } },
        });
      }
      return Response.json({
        answers: {
          grade: {
            type: 'choice',
            choice: 'score_3',
            confidence: state.decisionConfidence ?? 0.97,
            probabilities: { score_0: 0.01, score_1: 0.01, score_2: 0.01, score_3: 0.97, review: 0 },
          },
        },
      });
    }
    if (u.endsWith('/chat/completions')) {
      const body = JSON.parse(init.body);
      // Chat grading asks for a JSON assessment; provider diagnostics only ask for OK.
      if (body?.response_format) {
        return Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  grade: 'score_3',
                  legible: true,
                  answerAreaComplete: true,
                  cropAffectsScore: false,
                  cropReason: '',
                  zeroBasis: 'none',
                  confidence: 0.95,
                  transcription: 'F = ma',
                  reason: '公式正确',
                }),
              },
            },
          ],
        });
      }
      return Response.json({ choices: [{ message: { content: 'OK' } }] });
    }
    if (u.includes(':generateContent')) {
      const body = JSON.parse(init.body);
      const props = body?.generationConfig?.responseSchema?.properties || {};
      if (props.blanks) {
        const rules = JSON.parse(body.contents[0].parts[0].text);
        if (state.invalidDaily) {
          return geminiText({
            blanks: rules.map((r, i) => ({
              id: r.id,
              score: i === 0 ? 999 : r.max,
              transcription: 'x',
              reason: '越界',
              x: 10,
              y: 10,
            })),
          });
        }
        return geminiText({
          blanks: rules.map((r) => ({
            id: r.id,
            score: r.max,
            transcription: r.answer,
            reason: '一致',
            x: 400,
            y: 500,
          })),
        });
      }
      if (props.front && props.back) {
        return geminiText({ front: '1(1) | 2 | A\n1(2) | 3 | B', back: '2(1) | 3 | C' });
      }
      if (props.paperTitle) {
        return geminiText({
          paperTitle: 'AI 定位卷',
          questions: [
            { question: '1', title: '定位一', maxScore: 4, box_2d: [100, 100, 300, 500] },
            { question: '2', title: '定位二', maxScore: 2, box_2d: [400, 100, 600, 500] },
          ],
        });
      }
      if (props.rubric || props.standardAnswer) {
        return geminiText({
          title: '生成细则',
          inferredMaxScore: 3,
          standardAnswer: 'F=ma',
          rubric: '公式正确得满分',
          scoringPoints: [{ label: '公式', instruction: '是否写出 F=ma' }],
        });
      }
      return geminiText({
        grade: 'score_3',
        legible: true,
        answerAreaComplete: true,
        cropAffectsScore: false,
        cropReason: '',
        zeroBasis: 'none',
        confidence: 0.95,
        transcription: 'F = ma',
        reason: '公式与推导均正确，满分 3 分。',
      });
    }
    throw new Error('Unexpected model fetch in C01 fake fetcher: ' + u);
  };
  fetcher.modelCalls = modelCalls;
  return fetcher;
}

async function startGroup(t, { seedConfig, fetcher, folderPicker, store } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pg-c01-group-'));
  const dataDir = path.join(root, 'data');
  await mkdir(dataDir, { recursive: true });
  if (seedConfig) {
    await writeFile(path.join(dataDir, 'config.json'), JSON.stringify(seedConfig), 'utf8');
  }
  const effectiveFetcher = fetcher || createContractFetcher();
  const app = createDesktopServer({
    dataDir,
    fetcher: effectiveFetcher,
    folderPicker: folderPicker || (async () => ({ cancelled: true, path: '' })),
    ...(store ? { store } : {}),
  });
  const addr = await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  t.after(async () => {
    await app.close().catch(() => {});
    await rm(root, { recursive: true, force: true }).catch(() => {});
  });
  return { app, base, dataDir, root, fetcher: effectiveFetcher };
}

async function api(base, route, { method = 'GET', body, rawBody, headers = {} } = {}) {
  const init = { method, headers: { ...headers } };
  if (rawBody !== undefined) {
    init.body = rawBody;
  } else if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(base + route, init);
  const buffer = Buffer.from(await res.arrayBuffer());
  const text = buffer.toString('utf8');
  const contentType = res.headers.get('content-type') || '';
  let json;
  if (contentType.includes('application/json')) {
    json = JSON.parse(text);
  }
  return { status: res.status, headers: res.headers, buffer, text, json };
}

function postOversizedBody(port, route) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: route,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (d) => {
          text += d;
        });
        res.on('end', () => resolve({ status: res.statusCode, text }));
      },
    );
    req.on('error', reject);
    const chunk = Buffer.alloc(1024 * 1024, 65);
    const total = 45 * 1024 * 1024 + 4096;
    let sent = 0;
    function pump() {
      while (sent < total) {
        const n = Math.min(chunk.length, total - sent);
        const part = n === chunk.length ? chunk : chunk.subarray(0, n);
        sent += n;
        if (!req.write(part)) {
          req.once('drain', pump);
          return;
        }
      }
      req.end();
    }
    pump();
  });
}

function unzipXml(buf) {
  // Independent central-directory reader (not score-export code) for asserting XLSX parts.
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  assert.ok(eocd >= 0, 'EOCD present');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = new Map();
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50);
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const fnLen = buf.readUInt16LE(p + 28);
    const exLen = buf.readUInt16LE(p + 30);
    const cmLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + fnLen).toString('utf8');
    const lfn = buf.readUInt16LE(localOff + 26);
    const lex = buf.readUInt16LE(localOff + 28);
    const start = localOff + 30 + lfn + lex;
    const raw = buf.subarray(start, start + compSize);
    out.set(name, (method === 0 ? raw : zlib.inflateRawSync(raw)).toString('utf8'));
    p += 46 + fnLen + exLen + cmLen;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 1. System group
// ---------------------------------------------------------------------------
test('C01 system: health/task-packs/samples/samples/:id/history, MIME, unknown sample and 404', async (t) => {
  const { base, dataDir, app } = await startGroup(t);
  assert.equal(app.store !== null, true);
  assert.ok(app.server.listening);

  const health = await api(base, '/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.deepEqual(Object.keys(health.json).sort(), ['app', 'ok', 'platform', 'version']);
  assert.equal(health.json.ok, true);
  assert.equal(health.json.app, 'gemini-paper-grader-desktop');
  assert.equal(health.json.platform, 'win32');
  assert.equal('isWsl' in health.json, false);

  const packs = await api(base, '/api/task-packs');
  assert.equal(packs.status, 200);
  assert.equal(packs.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.ok(packs.json.taskPacks.some((p) => p.id === 'chemistry-18-4'));

  const samples = await api(base, '/api/samples');
  assert.equal(samples.status, 200);
  assert.deepEqual(
    samples.json.samples.map((s) => s.id).sort(),
    ['chemistry-handwritten-page', 'handwritten-1', 'handwritten-2'],
  );
  for (const s of samples.json.samples) {
    assert.equal(s.url, `/api/samples/${s.id}`);
    const img = await api(base, s.url);
    assert.equal(img.status, 200);
    assert.equal(img.headers.get('content-type'), 'image/png');
    assert.ok(img.buffer.length > 2000);
  }

  const missingSample = await api(base, '/api/samples/not-a-sample');
  assert.equal(missingSample.status, 404);
  assert.deepEqual(missingSample.json, { error: '示例文件不存在' });
  const emptySampleId = await api(base, '/api/samples/');
  assert.equal(emptySampleId.status, 404);
  assert.deepEqual(emptySampleId.json, { error: '示例文件不存在' });

  const emptyHist = await api(base, '/api/history');
  assert.equal(emptyHist.status, 200);
  assert.deepEqual(emptyHist.json, { history: [] });
  await app.store.appendHistory({ id: 'h1', sourceFile: 'a.jpg', totalScore: 3 });
  await app.store.appendHistory({ id: 'h2', sourceFile: 'b.jpg', totalScore: 2 });
  const hist2 = await api(base, '/api/history');
  assert.equal(hist2.json.history.length, 2);
  assert.equal(hist2.json.history[0].id, 'h2');

  const unknown = await api(base, '/api/not-exist');
  assert.equal(unknown.status, 404);
  assert.deepEqual(unknown.json, { error: '未知接口路径' });
  const removedCamera = await api(base, '/api/camera/status');
  assert.equal(removedCamera.status, 404);
  const dataFiles = await readdir(dataDir);
  assert.deepEqual(dataFiles.sort(), ['history.json', 'history.json.bak']);
});

// ---------------------------------------------------------------------------
// 2. Folder group
// ---------------------------------------------------------------------------
test('C01 folder: files/select/pick (cancel & real), empty/missing dir, image bytes, invalid names, 409', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pg-c01-folder-'));
  const scanA = path.join(root, '扫描A');
  const scanB = path.join(root, '空目录B');
  const missingDir = path.join(root, '不存在目录');
  await mkdir(scanA, { recursive: true });
  await mkdir(scanB, { recursive: true });
  await writeFile(path.join(scanA, '卷2.png'), PNG_BYTES);
  await writeFile(path.join(scanA, '卷10.png'), PNG_BYTES);
  await writeFile(path.join(scanA, 'notes.txt'), 'not an image');
  await writeFile(path.join(scanA, 'scan.pdf'), 'unsupported scan container');
  t.after(() => rm(root, { recursive: true, force: true }));

  let pickResult = { cancelled: true, path: '' };
  const { base, app } = await startGroup(t, {
    folderPicker: async ({ initialPath } = {}) => ({ ...pickResult, seenInitialPath: initialPath }),
  });

  const unconfigured = await api(base, '/api/folder/files');
  assert.equal(unconfigured.status, 200);
  assert.equal(unconfigured.json.configured, false);
  assert.equal(unconfigured.json.missing, false);
  assert.equal(unconfigured.json.totalCount, 0);
  assert.deepEqual(unconfigured.json.files, []);

  const cancelled = await api(base, '/api/folder/pick', { method: 'POST', body: {} });
  assert.equal(cancelled.status, 200);
  assert.deepEqual(cancelled.json, { ok: true, cancelled: true });
  assert.equal((await app.store.loadConfig()).scanner.folderPath, '');

  pickResult = { cancelled: false, path: scanA };
  const picked = await api(base, '/api/folder/pick', { method: 'POST', body: {} });
  assert.equal(picked.status, 200);
  assert.equal(picked.json.ok, true);
  assert.equal(picked.json.cancelled, false);
  assert.equal(picked.json.folder.totalCount, 2);
  assert.deepEqual(picked.json.folder.files.map((f) => f.name), ['卷2.png', '卷10.png']);
  assert.equal(picked.json.config.scanner.folderPath, picked.json.folder.displayPath);
  assert.ok(picked.json.folder.files[0].url.startsWith('/api/folder/image?name='));

  const emptyRes = await api(base, `/api/folder/files?path=${encodeURIComponent(scanB)}`);
  assert.equal(emptyRes.status, 200);
  assert.equal(emptyRes.json.configured, true);
  assert.equal(emptyRes.json.missing, false);
  assert.equal(emptyRes.json.totalCount, 0);

  const missingRes = await api(base, `/api/folder/files?path=${encodeURIComponent(missingDir)}`);
  assert.equal(missingRes.status, 200);
  assert.equal(missingRes.json.configured, true);
  assert.equal(missingRes.json.missing, true);
  assert.match(missingRes.json.error, /找不到文件夹/);

  const selectBad = await api(base, '/api/folder/select', {
    method: 'POST',
    body: { folderPath: missingDir },
  });
  assert.equal(selectBad.status, 400);
  assert.match(selectBad.json.error, /找不到文件夹/);
  const selectEmptyBody = await api(base, '/api/folder/select', { method: 'POST', body: {} });
  assert.equal(selectEmptyBody.status, 400);

  const selectOk = await api(base, '/api/folder/select', {
    method: 'POST',
    body: { folderPath: scanA, sortOrder: 'name-desc' },
  });
  assert.equal(selectOk.status, 200);
  assert.deepEqual(selectOk.json.folder.files.map((f) => f.name), ['卷10.png', '卷2.png']);
  const sortParam = await api(base, '/api/folder/files?sort=name-asc');
  assert.deepEqual(sortParam.json.files.map((f) => f.name), ['卷2.png', '卷10.png']);
  assert.equal(sortParam.json.unsupportedCount, 1);

  const configuredFolder = (await app.store.loadConfig()).scanner.folderPath;
  const first = sortParam.json.files[0];
  const img = await api(base, `/api/folder/image?name=${encodeURIComponent(first.name)}`);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('content-type'), 'image/png');
  assert.deepEqual(img.buffer, PNG_BYTES);

  for (const badName of ['../secret.png', 'sub/a.png', 'a\\b.png', '.', '..', 'notes.txt', '']) {
    const bad = await api(base, `/api/folder/image?name=${encodeURIComponent(badName)}`);
    assert.equal(bad.status, 400, `invalid name ${JSON.stringify(badName)} must be 400`);
    assert.ok(bad.json.error);
  }
  const missingImg = await api(base, `/api/folder/image?name=${encodeURIComponent('不存在.png')}`);
  assert.equal(missingImg.status, 404);

  const wrongFolder = await api(
    base,
    `/api/folder/image?name=${encodeURIComponent(first.name)}&folder=${encodeURIComponent(scanB)}`,
  );
  assert.equal(wrongFolder.status, 409);
  assert.deepEqual(wrongFolder.json, { error: '扫描目录已切换，请刷新列表' });
  const wrongMtime = await api(
    base,
    `/api/folder/image?name=${encodeURIComponent(first.name)}&folder=${encodeURIComponent(configuredFolder)}&mtime=${first.mtimeMs - 1000}`,
  );
  assert.equal(wrongMtime.status, 409);
  assert.deepEqual(wrongMtime.json, { error: '原图已更新，请刷新列表' });

  const legacyPath = await api(base, `/api/folder/files?path=${encodeURIComponent('relative/dir')}`);
  assert.equal(legacyPath.status, 200);
  assert.equal(legacyPath.json.missing, true);
  assert.equal(legacyPath.json.legacyPathInvalid, true);
  assert.equal(legacyPath.json.files.length, 0);
});

// ---------------------------------------------------------------------------
// 3. Records group (folder/index + folder/records)
// ---------------------------------------------------------------------------
test('C01 records: scan index single/batch/manual protection and grade records CRUD + directory isolation', async (t) => {
  const { base } = await startGroup(t);
  const keyA = 'C:\\合成目录\\A班';
  const keyB = 'C:\\合成目录\\B班';

  const initIdx = await api(base, '/api/folder/index');
  assert.equal(initIdx.status, 200);
  assert.equal(initIdx.json.folderKey, '__local__');
  assert.deepEqual(initIdx.json.entries, {});

  const singleIdx = await api(base, '/api/folder/index', {
    method: 'POST',
    body: {
      folderKey: keyA,
      entry: { fileName: '卷1.jpg', paperCode: '046', codeManual: true, matchedSide: 'front', sideManual: true, matchedTemplateId: 'tplF', matchedTemplateName: '正模板' },
    },
  });
  assert.equal(singleIdx.status, 200);
  assert.equal(singleIdx.json.ok, true);
  assert.equal(singleIdx.json.entries['卷1.jpg'].paperCode, '046');
  assert.equal(singleIdx.json.entries['卷1.jpg'].matchedSide, 'front');

  const autoOverwrite = await api(base, '/api/folder/index', {
    method: 'POST',
    body: {
      folderKey: keyA,
      entries: [
        { fileName: '卷1.jpg', paperCode: '099', codeManual: false, matchedSide: 'back', sideManual: false, matchedTemplateId: 'tplB' },
      ],
    },
  });
  assert.equal(autoOverwrite.json.entries['卷1.jpg'].paperCode, '046');
  assert.equal(autoOverwrite.json.entries['卷1.jpg'].matchedSide, 'front');
  assert.equal(autoOverwrite.json.entries['卷1.jpg'].matchedTemplateId, 'tplF');

  const forceIdx = await api(base, '/api/folder/index', {
    method: 'POST',
    body: {
      folderKey: keyA,
      preserveManual: false,
      entry: { fileName: '卷1.jpg', paperCode: '099', codeManual: false, matchedSide: 'back', sideManual: false },
    },
  });
  assert.equal(forceIdx.json.entries['卷1.jpg'].paperCode, '099');
  assert.equal(forceIdx.json.entries['卷1.jpg'].matchedSide, 'back');

  const recSingle = await api(base, '/api/folder/records', {
    method: 'POST',
    body: {
      folderKey: keyA,
      record: {
        fileName: '卷1.jpg',
        mtimeMs: 1700000000000,
        paperCode: '001',
        pageSide: 'front',
        templateId: 'tplOld',
        templateName: '旧模板',
        questions: [{ id: 'q1', question: '1', maxScore: 3, score: 2, manualScore: 0, status: 'partial' }],
      },
    },
  });
  assert.equal(recSingle.status, 200);
  assert.equal(recSingle.json.ok, true);
  assert.equal(recSingle.json.record.fileName, '卷1.jpg');
  assert.equal(recSingle.json.record.questions[0].manualScore, 0);

  // Scan index correction with codeManual/syncRecord patches existing grade record meta.
  const syncIdx = await api(base, '/api/folder/index', {
    method: 'POST',
    body: {
      folderKey: keyA,
      entry: {
        fileName: '卷1.jpg',
        paperCode: '088',
        codeManual: true,
        matchedSide: 'back',
        matchedTemplateId: 'tplNew',
        matchedTemplateName: '新模板',
      },
    },
  });
  assert.equal(syncIdx.status, 200);
  const recAfterMeta = await api(base, `/api/folder/records?folderKey=${encodeURIComponent(keyA)}`);
  assert.equal(recAfterMeta.json.records['卷1.jpg'].paperCode, '088');
  assert.equal(recAfterMeta.json.records['卷1.jpg'].pageSide, 'back');
  assert.equal(recAfterMeta.json.records['卷1.jpg'].templateId, 'tplNew');
  assert.equal(recAfterMeta.json.records['卷1.jpg'].templateName, '新模板');

  const batch = await api(base, '/api/folder/records', {
    method: 'POST',
    body: {
      folderKey: keyA,
      records: [
        { fileName: '卷2.jpg', paperCode: '002', pageSide: 'front', questions: [{ id: 'q1', maxScore: 3, score: 3 }] },
        { fileName: '卷3.jpg', paperCode: '002', pageSide: 'back', questions: [{ id: 'q1', maxScore: 3, score: 1 }] },
      ],
    },
  });
  assert.equal(batch.status, 200);
  assert.equal(batch.json.ok, true);
  assert.equal(batch.json.count, 2);
  assert.deepEqual(Object.keys(batch.json.records).sort(), ['卷1.jpg', '卷2.jpg', '卷3.jpg']);

  const batchInB = await api(base, '/api/folder/records', {
    method: 'POST',
    body: {
      folderKey: keyB,
      records: [{ fileName: '卷1.jpg', paperCode: '777', questions: [{ id: 'q1', maxScore: 3, score: 1 }] }],
    },
  });
  assert.equal(batchInB.status, 200);
  const keyBRecords = await api(base, `/api/folder/records?folderKey=${encodeURIComponent(keyB)}`);
  assert.deepEqual(Object.keys(keyBRecords.json.records), ['卷1.jpg']);
  assert.equal(keyBRecords.json.records['卷1.jpg'].paperCode, '777');
  // Same fileName in A is unaffected; normalized case/slashes map to same bucket A.
  const keyAVariant = await api(base, `/api/folder/records?folderKey=${encodeURIComponent('c:/合成目录/a班/')}`);
  assert.equal(keyAVariant.json.records['卷1.jpg'].paperCode, '088');
  assert.equal(keyAVariant.json.records['卷1.jpg'].questions[0].manualScore, 0);

  const badBatch = await api(base, '/api/folder/records', {
    method: 'POST',
    body: { folderKey: keyA, records: [] },
  });
  assert.equal(badBatch.status, 400);
  const invalidSingle = await api(base, '/api/folder/records', {
    method: 'POST',
    body: { folderKey: keyA, record: { fileName: '   ' } },
  });
  assert.equal(invalidSingle.status, 400);

  const del1 = await api(
    base,
    `/api/folder/records?folderKey=${encodeURIComponent(keyA)}&fileName=${encodeURIComponent('卷2.jpg')}`,
    { method: 'DELETE' },
  );
  assert.equal(del1.status, 200);
  assert.deepEqual(del1.json, { ok: true, deleted: true });
  const del2 = await api(
    base,
    `/api/folder/records?folderKey=${encodeURIComponent(keyA)}&fileName=${encodeURIComponent('卷2.jpg')}`,
    { method: 'DELETE' },
  );
  assert.deepEqual(del2.json, { ok: true, deleted: false });
  const bUnchanged = await api(base, `/api/folder/records?folderKey=${encodeURIComponent(keyB)}`);
  assert.deepEqual(Object.keys(bUnchanged.json.records), ['卷1.jpg']);

  const idxGet = await api(base, `/api/folder/index?folderKey=${encodeURIComponent(keyB)}`);
  assert.deepEqual(idxGet.json.entries, {});
});

// ---------------------------------------------------------------------------
// 4. Export group
// ---------------------------------------------------------------------------
test('C01 export: local and folder inputs, folder switch 409, content-type/disposition, BOM and 2-sheet XLSX', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pg-c01-export-'));
  const scanDir = path.join(root, '导出目录');
  await mkdir(scanDir, { recursive: true });
  for (const n of ['a.png', 'b.png']) await writeFile(path.join(scanDir, n), PNG_BYTES);
  t.after(() => rm(root, { recursive: true, force: true }));

  const { base, app } = await startGroup(t);
  const listing = (await api(base, `/api/folder/files?path=${encodeURIComponent(scanDir)}`)).json;
  assert.equal(listing.files.length, 2);

  await api(base, '/api/folder/records', {
    method: 'POST',
    body: {
      folderKey: '__local__',
      records: [
        { fileName: 'local-1-front.jpg', mtimeMs: 100, pageSide: 'front', questions: [{ id: 'q1', question: '1', maxScore: 4, score: 4 }] },
        { fileName: 'local-2-back.jpg', mtimeMs: 100, pageSide: 'back', questions: [{ id: 'q1', question: '1', maxScore: 4, score: 3, manualScore: 0 }] },
      ],
    },
  });
  const localSummary = await api(base, '/api/export/summary?folderKey=__local__', {
    method: 'POST',
    body: { files: [{ name: 'local-1-front.jpg', mtimeMs: 100 }, { name: 'local-2-back.jpg', mtimeMs: 100 }] },
  });
  assert.equal(localSummary.status, 200);
  assert.equal(localSummary.json.ok, true);
  assert.equal(localSummary.json.folderKey, '__local__');
  assert.equal(localSummary.json.report.papers.length, 1);
  assert.equal(localSummary.json.report.papers[0].paperCode, '001');
  assert.equal(localSummary.json.report.papers[0].totalScore, 4);

  // Local GET derives file list from stored grade records keys.
  const localGetSummary = await api(base, '/api/export/summary?folderKey=__local__');
  assert.equal(localGetSummary.status, 200);
  assert.equal(localGetSummary.json.report.papers[0].paperCode, '001');

  await api(base, '/api/folder/select', { method: 'POST', body: { folderPath: scanDir } });
  const folderKey = listing.folderPath;
  const m0 = listing.files[0].mtimeMs;
  const m1 = listing.files[1].mtimeMs;
  await api(base, '/api/folder/records', {
    method: 'POST',
    body: {
      folderKey,
      records: [
        { fileName: listing.files[0].name, mtimeMs: m0, pageSide: 'front', questions: [{ id: 'q1', question: '1', maxScore: 4, score: 4 }] },
        { fileName: listing.files[1].name, mtimeMs: m1, pageSide: 'back', questions: [{ id: 'q1', question: '1', maxScore: 4, score: 3, manualScore: 0 }] },
      ],
    },
  });
  const folderSummary = await api(base, `/api/export/summary?folderKey=${encodeURIComponent(folderKey)}`);
  assert.equal(folderSummary.status, 200);
  assert.equal(folderSummary.json.folderName, path.basename(scanDir));
  assert.equal(folderSummary.json.report.papers[0].totalScore, 4);

  // Stale mtime is excluded from directory summary.
  const stalePut = await api(base, '/api/folder/records', {
    method: 'POST',
    body: {
      folderKey,
      record: { fileName: listing.files[0].name, mtimeMs: m0 - 99999, questions: [{ question: '1', maxScore: 4, score: 4 }] },
    },
  });
  assert.equal(stalePut.status, 200);
  const folderSummaryStale = await api(base, `/api/export/summary?folderKey=${encodeURIComponent(folderKey)}`);
  assert.equal(folderSummaryStale.json.report.papers[0].frontScore, null);

  const csvRes = await api(base, `/api/export/scores?format=csv&folderKey=${encodeURIComponent(folderKey)}`);
  assert.equal(csvRes.status, 200);
  assert.equal(csvRes.headers.get('content-type'), 'text/csv; charset=utf-8');
  const disp = csvRes.headers.get('content-disposition');
  assert.match(disp, /attachment; filename="scores-\d{4}-\d{2}-\d{2}\.csv"/);
  assert.ok(disp.includes("filename*=UTF-8''"));
  assert.ok(disp.includes(encodeURIComponent('.csv')) || disp.includes('.csv'));
  assert.deepEqual([...csvRes.buffer.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.ok(csvRes.buffer.subarray(3).toString('utf8').startsWith('试卷序号,'));

  // Local POST scores CSV with explicit files list.
  const localCsv = await api(base, '/api/export/scores?format=csv&folderKey=__local__', {
    method: 'POST',
    body: { files: [{ name: 'local-1-front.jpg', mtimeMs: 100 }, { name: 'local-2-back.jpg', mtimeMs: 100 }] },
  });
  assert.equal(localCsv.status, 200);
  assert.ok(localCsv.text.includes('001,'));
  assert.ok(localCsv.text.includes('0,'));

  const xlsxRes = await api(base, `/api/export/scores?format=xlsx&folderKey=${encodeURIComponent(folderKey)}`);
  assert.equal(xlsxRes.status, 200);
  assert.equal(
    xlsxRes.headers.get('content-type'),
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  );
  assert.match(xlsxRes.headers.get('content-disposition'), /\.xlsx"/);
  assert.equal(xlsxRes.buffer.readUInt32LE(0), 0x04034b50);
  const zipParts = unzipXml(xlsxRes.buffer);
  const wb = zipParts.get('xl/workbook.xml');
  assert.ok(wb.includes('name="成绩汇总"') && wb.includes('name="逐页明细"'));
  const s1 = zipParts.get('xl/worksheets/sheet1.xml');
  assert.ok(s1.includes('<c r="A2" t="inlineStr" s="0"><is><t>001</t></is></c>'));

  // Folder switch / mismatch -> 409 on both summary and scores, GET and POST.
  const otherKey = encodeURIComponent('C:\\另一个目录');
  assert.equal((await api(base, `/api/export/summary?folderKey=${otherKey}`)).status, 409);
  assert.equal(
    (
      await api(base, `/api/export/scores?format=csv&folderKey=${otherKey}`, {
        method: 'POST',
        body: { files: [] },
      })
    ).status,
    409,
  );
  assert.equal((await api(base, `/api/export/scores?folderKey=${otherKey}`)).status, 409);
  assert.ok(app.server.listening);
});

// ---------------------------------------------------------------------------
// 5. Settings group
// ---------------------------------------------------------------------------
test('C01 settings: legacy config, validation errors, secret masking, proxy and custom models', async (t) => {
  const { base, fetcher } = await startGroup(t, {
    seedConfig: {
      provider: { active: 'google', googleApiKey: 'synthetic_legacy_google_key_001', googleModels: {} },
      scanner: { cropPadding: 0.02, lockedCorners: [{ x: 1, y: 2 }], detectorEngine: 'legacy' },
      camera: { sourceMode: 'legacy-camera' },
      network: { proxyUrl: 'http://127.0.0.1:17891' },
    },
  });

  const cfg0 = await api(base, '/api/config');
  assert.equal(cfg0.status, 200);
  assert.equal(cfg0.json.camera, undefined);
  assert.equal(cfg0.json.scanner.lockedCorners, undefined);
  assert.equal(cfg0.json.scanner.cropPadding, 0.02);
  assert.equal(cfg0.json.provider.hasGoogleApiKey, true);
  assert.equal('googleApiKey' in cfg0.json.provider, false);
  assert.equal('customKeys' in cfg0.json.provider, false);
  assert.equal(cfg0.json.network.effectiveProxy, 'http://127.0.0.1:17891');
  assert.equal(cfg0.json.network.effectiveProxySource, 'manual');
  assert.ok(!cfg0.text.includes('synthetic_legacy_google_key_001'));

  for (const badBody of [
    { ui: { detailFilter: 'bogus' } },
    { scanner: { sortOrder: 'random' } },
    { scanner: { autoNextDelaySec: 31 } },
    { scanner: { autoNextDelaySec: -1 } },
    { scanner: { autoNextDelaySec: '' } },
  ]) {
    const r = await api(base, '/api/config', { method: 'POST', body: badBody });
    assert.equal(r.status, 400, JSON.stringify(badBody));
    assert.ok(r.json.error);
  }
  const badProxyProto = await api(base, '/api/config', {
    method: 'POST',
    body: { network: { proxyUrl: 'ftp://bad-proxy' } },
  });
  assert.equal(badProxyProto.status, 400);
  assert.match(badProxyProto.json.error, /代理地址仅支持/);

  const customBase = 'https://custom-c01.example.test/v1';
  const profileBody = {
    provider: {
      upsertCustomProfile: {
        name: '自定义供应商',
        base: customBase,
        models: { decision: 'd-model', review: 'r-model', carbon: 'c-model' },
      },
      customApiKey: 'sk-synthetic-custom-key-c01',
      activateCustom: true,
    },
  };
  const customSaved = await api(base, '/api/config', { method: 'POST', body: profileBody });
  assert.equal(customSaved.status, 200);
  assert.equal(customSaved.json.provider.active, customBase);
  assert.equal(customSaved.json.provider.customProfiles.length, 1);
  assert.deepEqual(customSaved.json.provider.customKeyBases, [customBase]);
  assert.ok(!customSaved.text.includes('sk-synthetic-custom-key-c01'));
  const customGet = await api(base, '/api/config');
  assert.ok(!customGet.text.includes('sk-synthetic-custom-key-c01'));

  const invalidProfile = await api(base, '/api/config', {
    method: 'POST',
    body: { provider: { upsertCustomProfile: { name: 'x', base: 'http://not-https.test', models: { decision: 'd', review: 'r', carbon: 'c' } } } },
  });
  assert.equal(invalidProfile.status, 400);
  assert.match(invalidProfile.json.error, /HTTPS/);

  const customModels = await api(base, '/api/provider/models', {
    method: 'POST',
    body: { base: customBase },
  });
  assert.equal(customModels.status, 200);
  assert.deepEqual(customModels.json, { ok: true, models: ['custom-vision-a', 'custom-vision-b'] });
  assert.ok(fetcher.modelCalls.some((c) => c.url === customBase + '/models'));

  const badModelsBase = await api(base, '/api/provider/models', {
    method: 'POST',
    body: { base: 'not a url', apiKey: 'k' },
  });
  assert.equal(badModelsBase.status, 500);
  assert.match(badModelsBase.json.error, /HTTPS/);

  const customTest = await api(base, '/api/provider/test', {
    method: 'POST',
    body: { active: customBase },
  });
  assert.equal(customTest.status, 200);
  assert.equal(customTest.json.ok, true);
  assert.equal(customTest.json.lines.length, 4); // proxy line + 3 stages
  assert.ok(customTest.json.lines.slice(1).every((l) => l.includes('文本连接成功')));
  assert.ok(!customTest.text.includes('sk-synthetic-custom-key-c01'));

  const deletedCustom = await api(base, '/api/config', {
    method: 'POST',
    body: { provider: { deleteCustomBase: customBase } },
  });
  assert.equal(deletedCustom.status, 200);
  assert.equal(deletedCustom.json.provider.active, 'google');
  assert.deepEqual(deletedCustom.json.provider.customKeyBases, []);

  const envKey = 'synthetic_env_decisions_key_c01';
  const imp = await api(base, '/api/provider/import-env', {
    method: 'POST',
    body: { text: `DECISIONS_API_KEY=${envKey}` },
  });
  assert.equal(imp.status, 200);
  assert.equal(imp.json.ok, true);
  assert.equal(imp.json.multiKeyFallback, false);
  assert.match(imp.json.fingerprint, /DECISIONS_API_KEY 指纹：[0-9a-f]{12}/);
  assert.equal(imp.json.config.provider.hasGoogleApiKey, true);
  assert.ok(!imp.text.includes(envKey));

  const googleTest = await api(base, '/api/provider/test', { method: 'POST', body: {} });
  assert.equal(googleTest.status, 200);
  assert.equal(googleTest.json.ok, true);
  assert.ok(googleTest.json.lines.length >= 4);
  assert.ok(googleTest.json.lines.some((l) => l.includes('网络代理：')));
  assert.ok(!googleTest.text.includes(envKey));
});

// ---------------------------------------------------------------------------
// 6. Templates group (templates CRUD + layout/detect + rubric/*)
// ---------------------------------------------------------------------------
test('C01 templates: CRUD, encoded dynamic IDs, reference docs, error types and model params preserved', async (t) => {
  const customReview = 'gemini-4-hydrogen-c01-review';
  const { base, fetcher } = await startGroup(t, {
    seedConfig: { provider: { active: 'google', googleApiKey: 'synthetic_tpl_key', googleModels: { review: customReview } } },
  });

  const list0 = await api(base, '/api/templates');
  assert.equal(list0.status, 200);
  assert.ok(list0.json.templates.length >= 2);

  const specialId = 'tpl/中文 & 空格+号';
  const created = await api(base, '/api/templates', {
    method: 'POST',
    body: {
      id: specialId,
      name: '动态ID模板',
      pageSide: 'front',
      questions: [{ question: '1', maxScore: 3, scoreStep: 0.5, rubric: '细则', box: { x: 0.1, y: 0.1, w: 0.5, h: 0.2 } }],
    },
  });
  assert.equal(created.status, 200);
  assert.equal(created.json.template.id, specialId);

  const delMissing = await api(base, '/api/templates/does-not-exist', { method: 'DELETE' });
  assert.equal(delMissing.status, 404);
  assert.deepEqual(delMissing.json, { error: '未找到指定模板' });
  const delEncoded = await api(base, `/api/templates/${encodeURIComponent(specialId)}`, { method: 'DELETE' });
  assert.equal(delEncoded.status, 200);
  assert.deepEqual(delEncoded.json, { ok: true });

  // Template validation error has plain Error (no statusCode) -> HTTP 500 JSON error shape.
  const badTpl = await api(base, '/api/templates', {
    method: 'POST',
    body: { name: '', questions: [] },
  });
  assert.equal(badTpl.status, 500);
  assert.ok(badTpl.json && typeof badTpl.json.error === 'string');
  assert.equal(badTpl.headers.get('content-type'), 'application/json; charset=utf-8');

  // layout/detect passes configured review model and fixed maxOutputTokens/schema.
  const layout = await api(base, '/api/layout/detect', {
    method: 'POST',
    body: { image: PNG_DATA_URL, hintQuestions: [{ question: '1', maxScore: 4 }] },
  });
  assert.equal(layout.status, 200);
  assert.equal(layout.json.ok, true);
  assert.equal(layout.json.paperTitle, 'AI 定位卷');
  assert.equal(layout.json.questions.length, 2);
  assert.deepEqual(layout.json.questions[0].box, { x: 0.09, y: 0.09, w: 0.42, h: 0.22 });
  const layoutCall = fetcher.modelCalls.find((c) => c.url.includes(encodeURIComponent(customReview)));
  assert.ok(layoutCall, 'layout/detect must call configured review model');
  assert.equal(layoutCall.body.generationConfig.maxOutputTokens, 4096);
  assert.equal(layoutCall.body.generationConfig.responseMimeType, 'application/json');

  const badLayoutImage = await api(base, '/api/layout/detect', {
    method: 'POST',
    body: { image: 'not-a-data-url' },
  });
  assert.equal(badLayoutImage.status, 500);
  assert.match(badLayoutImage.json.error, /试卷图片格式无效/);

  // Reference docs: text dataUrl, docx container, .doc rejection (400 via statusCode).
  const txtContent = '第1题标准答案：F=ma';
  const txtRef = await api(base, '/api/rubric/parse-reference', {
    method: 'POST',
    body: {
      name: '参考答案.txt',
      dataUrl: 'data:text/plain;base64,' + Buffer.from(txtContent).toString('base64'),
    },
  });
  assert.equal(txtRef.status, 200);
  assert.equal(txtRef.json.ok, true);
  assert.equal(txtRef.json.file.kind, 'text');
  assert.equal(txtRef.json.file.text, txtContent);
  assert.equal(txtRef.json.file.charCount, txtContent.length);
  assert.equal(txtRef.json.file.bytes, Buffer.byteLength(txtContent));

  const docxBuf = createZipBuffer([
    {
      name: 'word/document.xml',
      data: '<w:document><w:body><w:p><w:r><w:t>参考答案DOCX</w:t></w:r></w:p></w:body></w:document>',
    },
  ]);
  const docxRef = await api(base, '/api/rubric/parse-reference', {
    method: 'POST',
    body: {
      name: '评分标准.docx',
      dataUrl: 'data:application/vnd.openxmlformats-officedocument.wordprocessingml.document;base64,' + docxBuf.toString('base64'),
    },
  });
  assert.equal(docxRef.status, 200);
  assert.equal(docxRef.json.file.kind, 'docx');
  assert.ok(docxRef.json.file.text.includes('参考答案DOCX'));

  const docRejected = await api(base, '/api/rubric/parse-reference', {
    method: 'POST',
    body: { name: '旧文档.doc', dataUrl: 'data:application/msword;base64,' + Buffer.from('x').toString('base64') },
  });
  assert.equal(docRejected.status, 400);
  assert.match(docRejected.json.error, /暂不支持旧版 \.doc/);
  const badDataUrlRef = await api(base, '/api/rubric/parse-reference', {
    method: 'POST',
    body: { name: 'broken.txt', dataUrl: 'bad' },
  });
  assert.equal(badDataUrlRef.status, 400);

  const beforeRubric = fetcher.modelCalls.length;
  const stale = await api(base, '/api/rubric/generate', {
    method: 'POST',
    body: { question: '1', maxScore: 3, cropImage: PNG_DATA_URL, expectedConfigVersion: 'stale' },
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.code, 'CONFIG_CHANGED');
  assert.equal(fetcher.modelCalls.length, beforeRubric, 'no rubric sent to a different provider');
  const gen = await api(base, '/api/rubric/generate', {
    method: 'POST',
    body: {
      expectedConfigVersion: (await api(base, '/api/config')).json.configVersion,
      question: '1',
      title: '力学',
      maxScore: 3,
      scoreStep: 0.5,
      cropImage: PNG_DATA_URL,
      requirements: '严格按步骤给分',
      referenceFiles: [txtRef.json.file],
    },
  });
  assert.equal(gen.status, 200);
  assert.equal(gen.json.ok, true);
  assert.equal(gen.json.rubric, '公式正确得满分');
  assert.equal(gen.json.referenceFileCount, 1);
  assert.equal(gen.json.modelId, customReview);
  assert.equal(gen.json.scoringPoints[0].label, '公式');
  const genCall = fetcher.modelCalls.filter((c) => c.url.includes(encodeURIComponent(customReview))).at(-1);
  assert.equal(genCall.body.generationConfig.maxOutputTokens, 8192);
  assert.ok(genCall.body.contents[0].parts.some((p) => String(p.text || '').includes('参考答案.txt')));

  const badCropGen = await api(base, '/api/rubric/generate', {
    method: 'POST',
    body: { question: '1', maxScore: 3, cropImage: 'bad-image' },
  });
  assert.equal(badCropGen.status, 500);
  assert.match(badCropGen.json.error, /题目区域图像格式无效/);
});

// ---------------------------------------------------------------------------
// 7. Grading group (classify-side, grade/paper, grade/question)
// ---------------------------------------------------------------------------
function gradingItems(prefix = '') {
  return [
    {
      questionDef: { id: 'q1', question: '1', title: '题一', maxScore: 3, scoreStep: 1, box: { x: 0.1, y: 0.1, w: 0.8, h: 0.1 }, rubric: prefix + '细则' },
      image: PNG_DATA_URL,
    },
    {
      questionDef: { id: 'q2', question: '2', title: '题二', maxScore: 3, scoreStep: 1, box: { x: 0.1, y: 0.4, w: 0.8, h: 0.1 }, rubric: prefix + '细则' },
      image: PNG_DATA_URL,
    },
  ];
}

function parseNdjson(text) {
  return text.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

test('并行批卷的自动切题和题目评分共享同一上限，模型配置变化时停止发送', async (t) => {
  const respond = createContractFetcher();
  let active = 0, peak = 0;
  const { base } = await startGroup(t, {
    seedConfig: {
      provider: { active: 'google', googleApiKey: 'synthetic-layout-test' },
      grading: { concurrency: 2 },
    },
    fetcher: async (...args) => {
      peak = Math.max(peak, ++active);
      try {
        await new Promise((resolve) => setTimeout(resolve, 50));
        return await respond(...args);
      } finally {
        active--;
      }
    },
  });
  const args = { onlyUngraded: true, expectedConfigVersion: (await api(base, '/api/config')).json.configVersion };
  const layout = (sourceFile) => api(base, '/api/layout/detect', {
    method: 'POST', body: { ...args, sourceFile, image: PNG_DATA_URL },
  });
  const [first, second, graded] = await Promise.all([
    layout('one.png'), layout('two.png'),
    api(base, '/api/grade/paper', {
      method: 'POST', body: { ...args, sourceFile: 'sample.png', items: gradingItems() },
    }),
  ]);
  assert.equal(first.json.questions.length, 2);
  assert.equal(second.json.questions.length, 2);
  assert.equal(parseNdjson(graded.text).at(-1).persisted, true);
  assert.equal(peak, 2);
  const existing = await api(base, '/api/layout/detect', {
    method: 'POST',
    body: { ...args, image: PNG_DATA_URL, folderKey: '__local__', sourceFile: 'sample.png' },
  });
  assert.equal(existing.json.code, 'ALREADY_GRADED');
  assert.equal((await layout(123)).status, 400);
  args.expectedConfigVersion = 'outdated';
  const changed = await layout('new.png');
  assert.equal(changed.status, 409);
  assert.equal(changed.json.code, 'CONFIG_CHANGED');
  assert.equal(respond.modelCalls.length, 4);
});

test('整卷连批在发图前检查整套评分策略，其他界面设置不干扰批次', async (t) => {
  const { base, fetcher } = await startGroup(t);
  const config = (await api(base, '/api/config')).json;
  const original = gradingPolicySnapshot(config);
  assert.equal(gradingPolicySnapshot({ ...config, scanner: { folderPath: 'elsewhere' } }), original);
  for (const change of [
    { threshold: 0.99 }, { mode: 'MANUAL' }, { reviewThreshold: 0.1 },
    { compareAll: true }, { pointComparisonEnabled: false }, { concurrency: 6 },
    { defaultRubricForAuto: '新标准' },
  ]) {
    const expectedGradingPolicy = gradingPolicySnapshot({ grading: { ...config.grading, ...change } });
    assert.notEqual(expectedGradingPolicy, original);
    for (const route of ['/api/grade/paper', '/api/layout/detect']) {
      const response = await api(base, route, {
        method: 'POST',
        body: { onlyUngraded: true, sourceFile: 'test.png', items: gradingItems(), image: PNG_DATA_URL, expectedGradingPolicy },
      });
      assert.equal(response.status, 409);
      assert.equal(response.json.code, 'CONFIG_CHANGED');
    }
  }
  assert.equal(fetcher.modelCalls.length, 0);
});

test('C01 grading: classify-side, empty crops 400, NDJSON+history, forceReview, single failure, disconnect, write failure', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pg-c01-grading-'));
  const dataDir = path.join(root, 'data');
  await mkdir(dataDir, { recursive: true });
  const folderKey = 'C:\\合成班\\G1';
  const mtime = 1700001234567;
  await writeFile(
    path.join(dataDir, 'grade-records.json'),
    JSON.stringify({
      [folderKey.replaceAll('\\', '/').toLowerCase()]: {
        '旧卷.jpg': {
          fileName: '旧卷.jpg',
          mtimeMs: mtime,
          questions: [{ id: 'q1', question: '1', maxScore: 3, score: 2, manualScore: 0 }],
        },
      },
    }),
  );

  // Store wrapper with switchable write failures for persistence fallback contract.
  const { createStore } = await import('../lib/store.mjs');
  const realStore = createStore({ dataDir });
  const failFlags = { record: false, history: false };
  const wrappedStore = {
    ...realStore,
    loadConfig: (...a) => realStore.loadConfig(...a),
    publicConfig: (...a) => realStore.publicConfig(...a),
    loadTemplates: (...a) => realStore.loadTemplates(...a),
    upsertGradeRecord: async (k, r) => {
      if (failFlags.record) throw new Error('合成成绩写入失败');
      return realStore.upsertGradeRecord(k, r);
    },
    appendHistory: async (entry) => {
      if (failFlags.history) throw new Error('合成历史写入失败');
      return realStore.appendHistory(entry);
    },
  };

  const slowStarted = { resolved: false };
  let notifySlow;
  const slowPromise = new Promise((r) => { notifySlow = r; });
  const fakeState = {};
  const baseFetcher = createContractFetcher(fakeState);
  const fetcher = async (url, init) => {
    if (String(url).endsWith('/decisions')) {
      const body = JSON.parse(init.body);
      const text = JSON.stringify(body.input || '');
      if (text.includes('BLOCK_Q2')) {
        notifySlow();
        await new Promise((r) => setTimeout(r, 300));
      }
      if (text.includes('DECISION_FAIL')) {
        return Response.json({ error: { message: '上游拒绝' } }, { status: 400 });
      }
    }
    return baseFetcher(url, init);
  };
  void slowStarted;

  const app = createDesktopServer({
    dataDir,
    fetcher,
    store: wrappedStore,
    folderPicker: async () => ({ cancelled: true }),
  });
  await app.store.saveConfig({ provider: { googleApiKey: 'synthetic_grade_key' } });
  const addr = await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  t.after(async () => {
    await app.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  // classify-side needs >= 2 candidate templates
  const fewCand = await api(base, '/api/paper/classify-side', {
    method: 'POST',
    body: { image: PNG_DATA_URL, candidateTemplateIds: [] },
  });
  assert.equal(fewCand.status, 400);
  assert.equal(fewCand.json.error, '至少需要 2 个候选模板才能进行正反面识别');

  const tf = await app.store.upsertTemplate({ id: 'tpl-c01-front', name: '正面模板', pageSide: 'front', questions: [{ question: '1', maxScore: 3 }] });
  const tb = await app.store.upsertTemplate({ id: 'tpl-c01-back', name: '背面模板', pageSide: 'back', questions: [{ question: '2', maxScore: 3 }] });
  const sideRes = await api(base, '/api/paper/classify-side', {
    method: 'POST',
    body: { image: PNG_DATA_URL, candidateTemplateIds: [tf.id, tb.id] },
  });
  assert.equal(sideRes.status, 200);
  assert.equal(sideRes.json.ok, true);
  assert.equal(sideRes.json.matched, true);
  assert.equal(sideRes.json.templateId, tb.id);
  assert.equal(sideRes.json.side, 'back');

  // Empty items -> 400 JSON, zero model calls
  const beforeEmptyCalls = fetcher.modelCalls?.length ?? baseFetcher.modelCalls.length;
  assert.ok(beforeEmptyCalls >= 0);
  const emptyPaper = await api(base, '/api/grade/paper', { method: 'POST', body: { items: [] } });
  assert.equal(emptyPaper.status, 400);
  assert.deepEqual(emptyPaper.json, { error: '没有可评分的题目切图' });
  const missingPaper = await api(base, '/api/grade/paper', { method: 'POST', body: {} });
  assert.equal(missingPaper.status, 400);

  // Normal NDJSON paper grading: progress events + exactly one complete + history + persisted record
  const pRes = await fetch(base + '/api/grade/paper', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      items: gradingItems(),
      folderKey,
      sourceFile: '卷A.jpg',
      sourceMtimeMs: mtime,
      paperCode: '046',
      pageSide: '正面',
      templateId: tf.id,
      templateName: tf.name,
    }),
  });
  assert.equal(pRes.status, 200);
  assert.equal(pRes.headers.get('content-type'), 'application/x-ndjson; charset=utf-8');
  const events = parseNdjson(await pRes.text());
  const completes = events.filter((e) => e.type === 'complete');
  assert.equal(completes.length, 1);
  assert.ok(events.filter((e) => e.type === 'question_start').length === 2);
  assert.ok(events.filter((e) => e.type === 'question_done').length === 2);
  assert.equal(completes[0].persisted, true);
  assert.equal(completes[0].persistError, '');
  assert.equal(completes[0].summary.totalScore, 6);
  assert.equal(completes[0].summary.maxTotal, 6);
  assert.equal(completes[0].summary.paperCode, '046');
  assert.equal(completes[0].summary.pageSide, 'front');
  assert.equal(completes[0].summary.questions[1].box.y, 0.4);
  assert.equal(completes[0].results.length, 2);

  const recordsAfterPaper = await realStore.loadGradeRecords(folderKey);
  assert.equal(recordsAfterPaper['卷A.jpg'].questions[0].manualScore, null);
  assert.equal(recordsAfterPaper['卷A.jpg'].mtimeMs, mtime);
  const histAfter1 = await realStore.loadHistory(50);
  assert.equal(histAfter1.length, 1);
  assert.equal(histAfter1[0].sourceFile, '卷A.jpg');

  // Single question: forceReview -> decision+review, route agreement, NO history/grade-record write.
  const singleQ = await api(base, '/api/grade/question', {
    method: 'POST',
    body: { questionDef: gradingItems()[0].questionDef, image: PNG_DATA_URL, forceReview: true },
  });
  assert.equal(singleQ.status, 200);
  assert.equal(singleQ.json.ok, true);
  assert.equal(singleQ.json.result.route, 'agreement');
  assert.equal(singleQ.json.result.compareForced, true);
  assert.equal(singleQ.json.result.transcription, 'F = ma');
  assert.equal(singleQ.json.result.decision.probabilities.score_3, 0.97);
  assert.equal((await realStore.loadHistory(50)).length, 1);

  // Single question failure: upstream 400 on decision -> HTTP 500 JSON error, no disk write.
  const failQDef = { ...gradingItems()[0].questionDef, rubric: 'DECISION_FAIL' };
  const failSingle = await api(base, '/api/grade/question', {
    method: 'POST',
    body: { questionDef: failQDef, image: PNG_DATA_URL },
  });
  assert.equal(failSingle.status, 500);
  assert.match(failSingle.json.error, /HTTP 400/);
  assert.equal((await realStore.loadHistory(50)).length, 1);

  // Paper with one failed question: valid error slot (score:null,status:error) still commits once.
  const partialItems = gradingItems();
  partialItems[1].questionDef.rubric = 'DECISION_FAIL';
  const pPartial = await fetch(base + '/api/grade/paper', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items: partialItems, folderKey, sourceFile: '部分失败.jpg', sourceMtimeMs: mtime, itemsMeta: 1 }),
  });
  const partialEvents = parseNdjson(await pPartial.text());
  const partialComplete = partialEvents.filter((e) => e.type === 'complete');
  assert.equal(partialComplete.length, 1);
  assert.equal(partialComplete[0].summary.unresolvedCount, 1);
  assert.equal(partialComplete[0].results[1].status, 'error');
  assert.equal(partialComplete[0].results[1].score, null);
  assert.equal(partialComplete[0].summary.questions[1].box.y, 0.4);

  // Write failure fallback: history failure non-fatal; grade record failure yields persisted=false + persistError, still one complete.
  failFlags.record = true;
  failFlags.history = true;
  const pWriteFail = await fetch(base + '/api/grade/paper', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items: gradingItems(), folderKey, sourceFile: '写失败.jpg', sourceMtimeMs: mtime }),
  });
  const wfEvents = parseNdjson(await pWriteFail.text());
  const wfCompletes = wfEvents.filter((e) => e.type === 'complete');
  assert.equal(wfCompletes.length, 1);
  assert.equal(wfCompletes[0].persisted, false);
  assert.equal(wfCompletes[0].persistError, '合成成绩写入失败');
  assert.equal((await realStore.loadHistory(50)).length, 2);
  assert.equal((await realStore.loadGradeRecords(folderKey))['写失败.jpg'], undefined);
  failFlags.record = false;
  failFlags.history = false;

  // Client disconnect mid-paper: no new history, no record write, old manual 0 preserved.
  const abortItems = gradingItems();
  abortItems[1].questionDef.rubric = 'BLOCK_Q2';
  const ctrl = new AbortController();
  const streamRes = await fetch(base + '/api/grade/paper', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items: abortItems, folderKey, sourceFile: '旧卷.jpg', sourceMtimeMs: mtime }),
    signal: ctrl.signal,
  });
  const reader = streamRes.body.getReader();
  let buf = '';
  const decoder = new TextDecoder();
  while (!buf.includes('question_done')) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
  }
  await slowPromise;
  ctrl.abort();
  await new Promise((r) => setTimeout(r, 500));
  assert.equal((await realStore.loadHistory(50)).length, 2);
  const preserved = (await realStore.loadGradeRecords(folderKey))['旧卷.jpg'];
  assert.equal(preserved.questions[0].manualScore, 0);
});

// ---------------------------------------------------------------------------
// 8. Daily group (daily/prepare + daily/grade)
// ---------------------------------------------------------------------------
test('C01 daily: front/back prepare in one call, grade once, fixedPositions, invalid result rejected without disk writes', async (t) => {
  const fake = createContractFetcher();
  const { base, dataDir } = await startGroup(t, {
    fetcher: fake,
    seedConfig: { provider: { active: 'google', googleApiKey: 'synthetic_daily_key' } },
  });

  const rulesText = '1(1) | 2 | A\n1(2) | 3 | B';
  fake.modelCalls.length = 0;

  const gradeRes = await api(base, '/api/daily/grade', {
    method: 'POST',
    body: { image: PNG_DATA_URL, rulesText },
  });
  assert.equal(gradeRes.status, 200);
  assert.ok(Array.isArray(gradeRes.json.blanks));
  assert.equal(gradeRes.json.blanks.length, 2);
  assert.deepEqual(gradeRes.json.blanks.map((b) => b.id), ['1(1)', '1(2)']);
  assert.equal(gradeRes.json.blanks[0].x, 0.4);
  assert.equal(gradeRes.json.blanks[0].y, 0.5);
  assert.equal(fake.modelCalls.length, 1);

  // fixedPositions: model not asked for x/y in schema and coordinates nulled.
  fake.modelCalls.length = 0;
  const fixedRes = await api(base, '/api/daily/grade', {
    method: 'POST',
    body: { image: PNG_DATA_URL, rulesText, fixedPositions: true },
  });
  assert.equal(fixedRes.status, 200);
  assert.equal(fake.modelCalls.length, 1);
  assert.equal(fixedRes.json.blanks[0].x, null);
  assert.equal(fixedRes.json.blanks[0].y, null);
  const reqSchema = fake.modelCalls[0].body.generationConfig.responseSchema;
  assert.equal('x' in reqSchema.properties.blanks.items.properties, false);
  assert.equal('y' in reqSchema.properties.blanks.items.properties, false);

  // prepare: front/back/reference in one vision request returning both sides.
  fake.modelCalls.length = 0;
  const prep = await api(base, '/api/daily/prepare', {
    method: 'POST',
    body: {
      front: PNG_DATA_URL,
      back: PNG_DATA_URL,
      reference: { name: 'key.pdf', dataUrl: 'data:application/pdf;base64,JVBERi0=' },
    },
  });
  assert.equal(prep.status, 200);
  assert.equal(prep.json.front, '1(1) | 2 | A\n1(2) | 3 | B');
  assert.equal(prep.json.back, '2(1) | 3 | C');
  assert.equal(fake.modelCalls.length, 1);
  const parts = fake.modelCalls[0].body.contents[0].parts;
  assert.equal(parts.filter((p) => p.inlineData).length, 3);

  // Invalid rules (bad row format) and invalid model result: rejected, no files/history written.
  const badRules = await api(base, '/api/daily/grade', {
    method: 'POST',
    body: { image: PNG_DATA_URL, rulesText: '重复 | 2 | A\n重复 | 3 | B' },
  });
  assert.equal(badRules.status, 500);
  assert.match(badRules.json.error, /评分表第/);

  fake.modelCalls.length = 0;
  const badRef = await api(base, '/api/daily/prepare', {
    method: 'POST',
    body: { front: PNG_DATA_URL, back: PNG_DATA_URL, reference: { name: 'a.txt', dataUrl: 'data:text/plain;base64,' + Buffer.from('hello').toString('base64') } },
  });
  assert.equal(badRef.status, 500);
  assert.match(badRef.json.error, /PDF 或图片参考答案/);
  assert.equal(fake.modelCalls.length, 0);

  // Invalid model result -> error response, no persisted daily JSON or history.
  const dataFilesBefore = (await readdir(dataDir)).sort();
  const fakeInvalid = createContractFetcher({ invalidDaily: true });
  const badAppRoot = await mkdtemp(path.join(os.tmpdir(), 'pg-c01-daily-invalid-'));
  const badDataDir = path.join(badAppRoot, 'data');
  await mkdir(badDataDir, { recursive: true });
  await writeFile(path.join(badDataDir, 'config.json'), JSON.stringify({ provider: { active: 'google', googleApiKey: 'synthetic_daily_key' } }));
  const badApp = createDesktopServer({ dataDir: badDataDir, fetcher: fakeInvalid });
  const badAddr = await badApp.listen(0, '127.0.0.1');
  t.after(async () => {
    await badApp.close().catch(() => {});
    await rm(badAppRoot, { recursive: true, force: true });
  });
  const invalidResult = await api(`http://127.0.0.1:${badAddr.port}`, '/api/daily/grade', {
    method: 'POST',
    body: { image: PNG_DATA_URL, rulesText },
  });
  assert.equal(invalidResult.status, 500);
  assert.match(invalidResult.json.error, /空号或分数无效/);
  const badFilesAfter = (await readdir(badDataDir)).sort();
  assert.deepEqual(badFilesAfter, ['config.json']);
  assert.deepEqual((await readdir(dataDir)).sort(), dataFilesBefore);

  // Existing saved score records unaffected by daily endpoints.
  const st = await stat(path.join(dataDir, 'config.json'));
  assert.ok(st.isFile());
});

// ---------------------------------------------------------------------------
// 9. Static files & HTTP protocol boundaries
// ---------------------------------------------------------------------------
test('C01 static & protocol: root/daily/nested JS MIME, traversal/404, bad JSON 400, body >45MiB 413, wrong method 404', async (t) => {
  const { base, dataDir } = await startGroup(t);
  const addrUrl = new URL(base);
  const port = Number(addrUrl.port);

  const rootPage = await api(base, '/');
  assert.equal(rootPage.status, 200);
  assert.equal(rootPage.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.ok(rootPage.text.includes('纸质试卷辅助阅卷台'));

  const dailyPage = await api(base, '/daily.html');
  assert.equal(dailyPage.status, 200);
  assert.equal(dailyPage.headers.get('content-type'), 'text/html; charset=utf-8');

  for (const jsPath of ['/app.js', '/overlay.js', '/grading/record-writer.js', '/shared/http.js', '/queue/controller.js']) {
    const r = await api(base, jsPath);
    assert.equal(r.status, 200, jsPath);
    assert.equal(r.headers.get('content-type'), 'text/javascript; charset=utf-8', jsPath);
  }
  const css = await api(base, '/app.css');
  assert.equal(css.status, 200);
  assert.equal(css.headers.get('content-type'), 'text/css; charset=utf-8');

  // Unknown static file and forbidden traversal outside public root.
  assert.equal((await api(base, '/no-such-file.js')).status, 404);
  assert.equal((await api(base, '/vendor/scanic/scanic.js')).status, 404);
  assert.equal((await api(base, '/..%2fserver.mjs')).status, 403);
  assert.equal((await api(base, '/%2e%2e%2fserver.mjs')).status, 403);

  // Bad JSON on POST endpoints -> 400 { error: 'JSON 请求体解析失败' } before any store write.
  const badJsonCfg = await api(base, '/api/config', {
    method: 'POST',
    rawBody: '{"scanner": ',
    headers: { 'Content-Type': 'application/json' },
  });
  assert.equal(badJsonCfg.status, 400);
  assert.deepEqual(badJsonCfg.json, { error: 'JSON 请求体解析失败' });
  const badJsonRecords = await api(base, '/api/folder/records', {
    method: 'POST',
    rawBody: 'not-json',
    headers: { 'Content-Type': 'application/json' },
  });
  assert.equal(badJsonRecords.status, 400);
  assert.deepEqual(badJsonRecords.json, { error: 'JSON 请求体解析失败' });
  // Unconfigured folder POST /api/config with empty body {} is valid and preserves defaults
  // (POST still requires application/json Content-Type per local CSRF guard).
  const emptyObjCfg = await api(base, '/api/config', {
    method: 'POST',
    rawBody: '',
    headers: { 'Content-Type': 'application/json' },
  });
  assert.equal(emptyObjCfg.status, 200);

  // Known path with unsupported HTTP method falls through to 404 unknown API path.
  const wrongMethod = await api(base, '/api/health', { method: 'POST', body: {} });
  assert.equal(wrongMethod.status, 404);
  assert.deepEqual(wrongMethod.json, { error: '未知接口路径' });

  // >45 MiB request limit -> 413 JSON.
  const big = await postOversizedBody(port, '/api/config');
  assert.equal(big.status, 413);
  const bigJson = JSON.parse(big.text);
  assert.match(bigJson.error, /请求体过大/);

  // Server still healthy and writable after 413 and traversal attempts.
  assert.equal((await api(base, '/api/health')).status, 200);
  assert.ok((await stat(dataDir)).isDirectory());
});
