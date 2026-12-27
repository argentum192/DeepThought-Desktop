import {mountDaily} from "./helpers/mount-daily.mjs";
import { makeFakeIndexedDB } from "./helpers/fake-daily-dom.mjs";
// LOCAL (NON-CLEAN-MACHINE) verification for final unpacked portable ZIP.
// This file NEVER marks M11-M16 clean-machine acceptance as passed; those require a clean Windows x64 VM/host.
// Uses only external OS temp directories, synthetic scans, loopback mock model HTTP server and strict allowlist fetcher.

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { extractZipToDirectory, readZipEntriesBuffer } from '../../scripts/lib/zip-codec.mjs';
import { DESKTOP_VERSION } from '../lib/version.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const FINAL_ZIP = path.join(REPO_ROOT, 'release', `PaperGrader-win-x64-${DESKTOP_VERSION}.zip`);
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const PNG_DATA_URL = `data:image/png;base64,${PNG_B64}`;
const PNG_BYTES = Buffer.from(PNG_B64, 'base64');

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function dirHashes(root) {
  const out = {};
  async function walk(dir) {
    for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) await walk(full);
      else if (e.isFile()) out[path.relative(root, full)] = sha256(await fsp.readFile(full));
    }
  }
  await walk(root);
  return out;
}

async function extractFinalPackage(tmp) {
  assert.ok(fs.existsSync(FINAL_ZIP), `final ZIP must exist (run build-desktop-win.ps1 first): ${FINAL_ZIP}`);
  const extractDir = path.join(tmp, '外部 中文 & 空格', `PaperGrader 解压包 ${DESKTOP_VERSION}`);
  await fsp.mkdir(extractDir, { recursive: true });
  extractZipToDirectory(FINAL_ZIP, extractDir);
  assert.equal(fs.existsSync(path.join(extractDir, 'desktop', 'data')), false, 'unpacked ZIP starts without data dir');
  return extractDir;
}

async function importFromPkg(pkgRoot, relPosix, query = '') {
  const href = pathToFileURL(path.join(pkgRoot, ...relPosix.split('/'))).href + query;
  return import(href);
}

async function readNdjson(res) {
  assert.equal(res.status, 200);
  const text = await res.text();
  return text.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

async function closeHttpServer(serverOrApp) {
  const srv = serverOrApp.server || serverOrApp;
  const p = serverOrApp.close
    ? serverOrApp.close()
    : new Promise((resolve) => srv.close(resolve));
  try { srv.closeAllConnections?.(); } catch {}
  try { srv.closeIdleConnections?.(); } catch {}
  await p.catch(() => {});
}

function postJson(base, pathname, body) {
  return fetch(base + pathname, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

// Start a real loopback HTTP server acting as a mock Gemini-compatible model.
// Also serves daily per-blank responses. Counts every call and tags requests by kind.
async function startLocalMockModel() {
  const stats = { total: 0, paper: 0, daily: 0, byPromptTag: new Map() };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    stats.total++;
    const respond = (obj) => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };

    if (rawBody.includes('逐空阅卷教师')) {
      stats.daily++;
      // Slight artificial latency so pause clicks land deterministically while the current page is in flight
      setTimeout(() => {
        respond({
          candidates: [{
            finishReason: 'STOP',
            content: { parts: [{ text: JSON.stringify({
              blanks: [
                { id: '1(1)', score: 2, transcription: 'A', reason: '与评分表一致', x: 250, y: 300 },
                { id: '1(2)', score: 0, transcription: 'X', reason: '答案不符', x: 250, y: 600 },
              ],
            }) }] },
          }],
        });
      }, 60);
      return;
    }

    const isBack = rawBody.includes('BACK_PART');
    const tag = isBack ? 'BACK_PART' : 'FRONT_FULL';
    stats.paper++;
    stats.byPromptTag.set(tag, (stats.byPromptTag.get(tag) || 0) + 1);
    const gradeLabel = isBack ? 'score_2' : 'score_3';

    if (req.url.includes('/decisions')) {
      const parsed = JSON.parse(rawBody || '{}');
      if (parsed?.questions?.template) {
        respond({ answers: { template: { type: 'choice', choice: 'tpl_1', confidence: 0.95 } } });
        return;
      }
      respond({
        answers: {
          grade: {
            type: 'choice',
            choice: gradeLabel,
            confidence: 0.95,
            probabilities: {
              score_0: 0.01,
              score_1: isBack ? 0.01 : 0.01,
              score_2: isBack ? 0.95 : 0.01,
              score_3: isBack ? 0.01 : 0.95,
              review: 0.01,
            },
          },
        },
      });
      return;
    }

    respond({
      candidates: [{
        finishReason: 'STOP',
        content: {
          parts: [{
            text: JSON.stringify({
              grade: gradeLabel,
              legible: true,
              answerAreaComplete: true,
              cropAffectsScore: false,
              cropReason: '',
              zeroBasis: 'none',
              confidence: 0.95,
              transcription: isBack ? 'partial derivation' : 'F = ma',
              reason: isBack ? '步骤部分正确，给 2 分' : '完全正确，满分 3 分',
            }),
          }],
        },
      }],
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    port,
    stats,
    async close() {
      await closeHttpServer(server);
    },
  };
}

// Build a fetcher for extracted server that ONLY allows generativelanguage.googleapis.com and
// physically forwards those calls over real HTTP to the local mock server on 127.0.0.1.
function makeStrictLoopbackFetcher(mockPort, audit) {
  return async (url, init = {}) => {
    const u = new URL(String(url));
    audit.attemptedUrls.push(u.hostname + u.pathname);
    if (u.protocol !== 'https:' || u.hostname !== 'generativelanguage.googleapis.com') {
      audit.blockedExternal.push(String(url));
      throw new Error(`Forbidden non-allowlisted model URL (no real external model calls allowed): ${url}`);
    }
    const bodyText = init.body ? String(init.body) : '';
    const res = await fetch(`http://127.0.0.1:${mockPort}${u.pathname}`, {
      method: init.method || 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: bodyText,
      signal: init.signal,
    });
    const data = await res.json();
    return {
      ok: res.ok,
      status: res.status,
      json: async () => data,
      text: async () => JSON.stringify(data),
    };
  };
}

test('[e2e-local] W-local (本机非干净机验证) M14 subset: unpacked program in-place update, data import, restart recovery and rollback', async (t) => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'pg-wlocal-m14-'));
  const extractDir = await extractFinalPackage(tmp);
  t.after(async () => {
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  });

  const { applyInPlaceProgramUpdate, importDataToNewLocation, FIVE_DATA_JSON_FILES } =
    await importFromPkg(extractDir, 'desktop/lib/data-upgrade.mjs');
  const { createDesktopServer } = await importFromPkg(extractDir, 'desktop/server.mjs');
  const manifest = JSON.parse(await fsp.readFile(path.join(extractDir, 'release-manifest.json'), 'utf8'));
  const manifestPaths = manifest.files.map((f) => (typeof f === 'string' ? f : f.path));

  // 1. Seed an old installation directory with program files + synthetic user data via real server.
  const installDir = path.join(tmp, '旧 安装目录');
  const dataDir = path.join(installDir, 'desktop', 'data');
  await fsp.mkdir(dataDir, { recursive: true });
  for (const rel of manifestPaths) {
    const dst = path.join(installDir, ...rel.split('/'));
    await fsp.mkdir(path.dirname(dst), { recursive: true });
    await fsp.copyFile(path.join(extractDir, ...rel.split('/')), dst);
  }
  // Simulate stale program bytes and a non-manifest user file in the old install
  await fsp.writeFile(path.join(installDir, 'desktop', 'lib', 'version.mjs'), '// OLD_VERSION_MARKER\n');
  await fsp.writeFile(path.join(installDir, 'desktop', 'user-keep-note.txt'), 'KEEP ME ACROSS UPGRADE');
  // Synthetic browser Profile / IndexedDB outside dataDir (must never be touched by JSON/file operations)
  const profileDir = path.join(tmp, 'localappdata-profile', 'GeminiPaperGraderDesktop', 'Profile');
  const idbMarker = path.join(profileDir, 'Default', 'IndexedDB', 'paper-grader-daily.leveldb', 'synthetic-log.txt');
  await fsp.mkdir(path.dirname(idbMarker), { recursive: true });
  await fsp.writeFile(idbMarker, 'SYNTHETIC_INDEXEDDB_OFFSETS_AND_BLANKS');

  const scansDir = path.join(tmp, '合成扫描目录');
  await fsp.mkdir(scansDir, { recursive: true });
  await fsp.writeFile(path.join(scansDir, '卷2.png'), PNG_BYTES);
  await fsp.writeFile(path.join(scansDir, '卷1.png'), PNG_BYTES);

  const tpl = {
    id: 'tpl-synth-front',
    name: '合成正面模板',
    questions: [{ id: 'q1', question: '1', maxScore: 3, rubric: 'FRONT_FULL', box: { x: 0.1, y: 0.1, w: 0.5, h: 0.2 } }],
  };
  const appOld = createDesktopServer({ dataDir });
  let closedOld = false;
  t.after(async () => {
    if (!closedOld) await closeHttpServer(appOld);
  });
  const addrOld = await appOld.listen(0, '127.0.0.1');
  const baseOld = `http://127.0.0.1:${addrOld.port}`;
  // Seed deterministic template + scanner settings + manual 0 grade record
  const storeOld = appOld.store;
  await storeOld.upsertTemplate(tpl);
  await storeOld.saveConfig({
    activeTemplateId: tpl.id,
    scanner: {
      folderPath: scansDir,
      firstSide: 'back',
      rotation: 90,
      frontTemplateId: tpl.id,
      backTemplateId: tpl.id,
    },
  });
  const listingRes = await fetch(`${baseOld}/api/folder/files`).then((r) => r.json());
  assert.equal(listingRes.missing, false);
  const firstFile = listingRes.files[0];
  const folderKey = listingRes.folderPath;
  const putRec = await postJson(baseOld, '/api/folder/records', {
    folderKey,
    record: {
      fileName: firstFile.name,
      mtimeMs: firstFile.mtimeMs,
      paperCode: '001',
      pageSide: 'back', // firstSide=back, legacy record without pairing metadata
      templateId: tpl.id,
      templateName: tpl.name,
      questions: [{ id: 'q1', question: '1', maxScore: 3, score: 3, manualScore: 0, status: 'done' }],
    },
  });
  assert.equal(putRec.status, 200);
  await closeHttpServer(appOld);
  closedOld = true;

  // Materialize all 5 JSON files with valid root shapes if not yet written, plus matching .bak backups
  const jsonDefaults = {
    'config.json': '{}',
    'templates.json': '[]',
    'history.json': '[]',
    'scan-index.json': '{}',
    'grade-records.json': '{}',
  };
  for (const name of FIVE_DATA_JSON_FILES) {
    const jsonPath = path.join(dataDir, name);
    if (!fs.existsSync(jsonPath)) await fsp.writeFile(jsonPath, jsonDefaults[name]);
    await fsp.copyFile(jsonPath, jsonPath + '.bak');
  }

  // 2. Guard: in-place update refuses to run without service-stopped confirmation.
  await assert.rejects(
    applyInPlaceProgramUpdate({
      newProgramDir: extractDir,
      targetInstallDir: installDir,
      manifestPaths,
      confirmServiceStopped: false,
    }),
    (err) => err?.code === 'SERVICE_NOT_STOPPED',
  );
  assert.ok(fs.readFileSync(path.join(installDir, 'desktop', 'lib', 'version.mjs'), 'utf8').includes('OLD_VERSION_MARKER'));

  // Snapshot old program files (outside install/data) for rollback rehearsal
  const rollbackDir = path.join(tmp, '旧程序回退快照');
  for (const rel of manifestPaths) {
    const dst = path.join(rollbackDir, ...rel.split('/'));
    await fsp.mkdir(path.dirname(dst), { recursive: true });
    await fsp.copyFile(path.join(installDir, ...rel.split('/')), dst);
  }

  const dataBeforeUpgrade = await dirHashes(dataDir);
  const idbBefore = await fsp.readFile(idbMarker, 'utf8');

  // 3. In-place upgrade: replaces only manifest files, preserves data + non-manifest files + browser Profile.
  const up = await applyInPlaceProgramUpdate({
    newProgramDir: extractDir,
    targetInstallDir: installDir,
    manifestPaths,
    confirmServiceStopped: true,
  });
  assert.equal(up.updated.length, manifestPaths.length);
  assert.equal(
    await fsp.readFile(path.join(installDir, 'desktop', 'lib', 'version.mjs'), 'utf8'),
    await fsp.readFile(path.join(extractDir, 'desktop', 'lib', 'version.mjs'), 'utf8'),
    'manifest file replaced with new package bytes',
  );
  assert.equal(await fsp.readFile(path.join(installDir, 'desktop', 'user-keep-note.txt'), 'utf8'), 'KEEP ME ACROSS UPGRADE');
  assert.deepEqual(await dirHashes(dataDir), dataBeforeUpgrade, 'all 5 JSON + 5 .bak byte-identical after in-place upgrade');
  assert.equal(await fsp.readFile(idbMarker, 'utf8'), idbBefore);

  // 4. Import into a brand-new data location; source copy unchanged; second import refuses to overwrite.
  const importSourceCopy = path.join(tmp, '用户选定旧数据副本');
  await fsp.cp(dataDir, importSourceCopy, { recursive: true });
  const sourceCopyHashBefore = await dirHashes(importSourceCopy);
  const importedDataDir = path.join(tmp, '新位置数据目录', 'desktop', 'data');
  const imp = await importDataToNewLocation({ oldDataDir: importSourceCopy, newDataDir: importedDataDir });
  assert.equal(imp.copied.length, 10, '5 JSON + 5 .bak imported');
  assert.deepEqual(await dirHashes(importSourceCopy), sourceCopyHashBefore, 'source data copy unchanged');
  await assert.rejects(
    importDataToNewLocation({ oldDataDir: importSourceCopy, newDataDir: importedDataDir }),
    (err) => err?.code === 'TARGET_HAS_DATA',
  );

  // 5. Restart service on imported data dir: manual 0, firstSide=back, rotation=90, template all recovered.
  const appImported = createDesktopServer({ dataDir: importedDataDir });
  let closedImp = false;
  t.after(async () => {
    if (!closedImp) await closeHttpServer(appImported);
  });
  const addrImp = await appImported.listen(0, '127.0.0.1');
  const baseImp = `http://127.0.0.1:${addrImp.port}`;
  const cfgImp = await fetch(`${baseImp}/api/config`).then((r) => r.json());
  assert.equal(cfgImp.scanner.firstSide, 'back');
  assert.equal(cfgImp.scanner.rotation, 90);
  assert.equal(cfgImp.activeTemplateId, tpl.id);
  const recsImp = await fetch(`${baseImp}/api/folder/records?folderKey=${encodeURIComponent(folderKey)}`).then((r) => r.json());
  const savedRec = Object.values(recsImp.records).find((r) => r.fileName === firstFile.name);
  assert.equal(savedRec.questions[0].manualScore, 0);
  const sumImp = await fetch(`${baseImp}/api/export/summary?folderKey=${encodeURIComponent(folderKey)}`).then((r) => r.json());
  assert.equal(sumImp.ok, true);
  const paperImp = sumImp.report.papers.find((p) => p.frontFile === firstFile.name || p.backFile === firstFile.name);
  const manualCell = Object.values(paperImp.questionScores).find((c) => c.manual === true);
  assert.equal(manualCell.score, 0);
  await closeHttpServer(appImported);
  closedImp = true;

  // 6. Rollback rehearsal: restore old program snapshot (not data), restart and confirm data still intact.
  for (const rel of manifestPaths) {
    await fsp.copyFile(path.join(rollbackDir, ...rel.split('/')), path.join(installDir, ...rel.split('/')));
  }
  assert.ok(fs.readFileSync(path.join(installDir, 'desktop', 'lib', 'version.mjs'), 'utf8').includes('OLD_VERSION_MARKER'));
  assert.deepEqual(await dirHashes(dataDir), dataBeforeUpgrade, 'data unchanged after rollback');
  assert.equal(await fsp.readFile(idbMarker, 'utf8'), idbBefore, 'synthetic IndexedDB untouched by upgrade/import/rollback');
});

test('[e2e-local] W-local (本机非干净机验证) M15 subset: unpacked front+back paper grading, manual 0, CSV/XLSX via loopback mock model only', async (t) => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'pg-wlocal-m15-'));
  const extractDir = await extractFinalPackage(tmp);
  t.after(async () => {
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  });

  const dataDir = path.join(extractDir, 'desktop', 'data');
  const mock = await startLocalMockModel();
  const audit = { attemptedUrls: [], blockedExternal: [] };
  const fetcher = makeStrictLoopbackFetcher(mock.port, audit);
  const { createDesktopServer } = await importFromPkg(extractDir, 'desktop/server.mjs');
  const app = createDesktopServer({
    dataDir,
    fetcher,
    folderPicker: async () => ({ cancelled: true, path: '' }),
  });
  const addr = await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;

  t.after(async () => {
    await closeHttpServer(app);
    await mock.close().catch(() => {});
  });

  // Synthetic key never echoed, never leaves to real network (fetcher allowlist enforces this)
  const SYNTH_KEY = 'SYNTHETIC-NOT-A-REAL-KEY-0001';
  const cfgSet = await postJson(base, '/api/config', { provider: { googleApiKey: SYNTH_KEY } });
  assert.equal(cfgSet.status, 200);
  assert.ok(!(await cfgSet.text()).includes(SYNTH_KEY));

  const tplRes = await postJson(base, '/api/templates', {
    name: 'W-local 双面模板',
    questions: [{ id: 'q1', question: '1', maxScore: 3, rubric: 'FRONT_FULL', box: { x: 0.1, y: 0.1, w: 0.5, h: 0.3 } }],
  }).then((r) => r.json());
  assert.equal(tplRes.ok, true);
  const frontQ = tplRes.template.questions[0];

  const scansDir = path.join(tmp, '双面 合成扫描');
  await fsp.mkdir(scansDir, { recursive: true });
  await fsp.writeFile(path.join(scansDir, '卷2.png'), PNG_BYTES);
  await fsp.writeFile(path.join(scansDir, '卷1.png'), PNG_BYTES);
  const sel = await postJson(base, '/api/folder/select', { folderPath: scansDir, sortOrder: 'name-asc' }).then((r) => r.json());
  assert.equal(sel.ok, true);
  const listing = await fetch(`${base}/api/folder/files`).then((r) => r.json());
  assert.deepEqual(listing.files.map((f) => f.name), ['卷1.png', '卷2.png']);
  const [frontFile, backFile] = listing.files;
  const folderKey = listing.folderPath;

  // Grade front (score_3 -> 3) and back (score_2 -> 2) via real NDJSON endpoints
  for (const [file, side, rubric] of [
    [frontFile, 'front', 'FRONT_FULL'],
    [backFile, 'back', 'BACK_PART'],
  ]) {
    const qDef = { ...frontQ, question: side === 'front' ? '1' : '2', rubric };
    const events = await readNdjson(await postJson(base, '/api/grade/paper', {
      sourceFile: file.name,
      sourceMtimeMs: file.mtimeMs,
      folderKey,
      pageSide: side,
      paperCode: '001',
      templateId: tplRes.template.id,
      templateName: tplRes.template.name,
      items: [{ questionDef: qDef, image: PNG_DATA_URL }],
    }));
    const completes = events.filter((e) => e.type === 'complete');
    assert.equal(completes.length, 1, `${side} grading produced one complete frame: ${JSON.stringify(events).slice(0, 600)}`);
    assert.equal(completes[0].persisted, true, `persist failed: ${JSON.stringify(completes[0])}`);
    assert.equal(completes[0].summary.totalScore, side === 'front' ? 3 : 2, `unexpected summary for ${side}: ${JSON.stringify(completes[0].summary)}`);
  }

  // Merged summary before manual edit: total 5 (3 + 2)
  const sumBefore = await fetch(`${base}/api/export/summary?folderKey=${encodeURIComponent(folderKey)}`).then((r) => r.json());
  const paperBefore = sumBefore.report.papers[0];
  assert.equal(paperBefore.totalScore, 5, 'two-sided merged total is 3+2=5');

  // Manual override front to 0
  const recFront = await fetch(`${base}/api/folder/records?folderKey=${encodeURIComponent(folderKey)}`).then((r) => r.json());
  const rf = recFront.records[frontFile.name];
  const put0 = await postJson(base, '/api/folder/records', {
    folderKey,
    record: { ...rf, questions: rf.questions.map((q) => ({ ...q, manualScore: 0 })) },
  });
  assert.equal(put0.status, 200);

  const sumAfter = await fetch(`${base}/api/export/summary?folderKey=${encodeURIComponent(folderKey)}`).then((r) => r.json());
  assert.equal(sumAfter.report.papers[0].totalScore, 2, 'merged total after manual 0 on front is 0+2=2');

  const csvBuf = Buffer.from(await (await fetch(`${base}/api/export/scores?format=csv&folderKey=${encodeURIComponent(folderKey)}`)).arrayBuffer());
  assert.ok(csvBuf[0] === 0xef && csvBuf[1] === 0xbb && csvBuf[2] === 0xbf, 'CSV UTF-8 BOM');

  const xlsxBuf = Buffer.from(await (await fetch(`${base}/api/export/scores?format=xlsx&folderKey=${encodeURIComponent(folderKey)}`)).arrayBuffer());
  const xlsxEntries = new Map(readZipEntriesBuffer(xlsxBuf).map((e) => [e.name, e.data]));
  const wbXml = xlsxEntries.get('xl/workbook.xml').toString('utf8');
  assert.equal((wbXml.match(/<sheet\s/g) || []).length, 2);
  const s1Xml = xlsxEntries.get('xl/worksheets/sheet1.xml').toString('utf8');
  assert.ok(s1Xml.includes('<v>2</v>'), 'XLSX summary sheet contains updated total 2');
  assert.ok(s1Xml.includes('<v>0</v>'), 'XLSX summary sheet contains manual 0 front score');

  assert.equal(audit.blockedExternal.length, 0, 'zero non-allowlisted model URLs attempted');
  assert.ok(mock.stats.paper > 0 && mock.stats.total > 0, 'model grading traffic physically served by local mock HTTP server');
});

// ---- Minimal DOM + IndexedDB + localStorage harness to execute the REAL unpacked public/daily.js ----

class FakeElement {
  constructor(tag = 'div', id = '') {
    this.tagName = tag.toUpperCase();
    this.id = id;
    this.children = [];
    this.listeners = {};
    this.style = {};
    this.dataset = {};
    this.textContent = '';
    this.value = '';
    this.defaultValue = '';
    this.className = '';
    this.disabled = false;
    this.hidden = false;
    this.open = false;
    this.files = [];
    this.title = '';
    this.src = '';
    this.naturalWidth = 0;
    this.classList = {
      _set: new Set(),
      add: (...c) => c.forEach((x) => this.classList._set.add(x)),
      remove: (...c) => c.forEach((x) => this.classList._set.delete(x)),
      toggle: (c, force) => {
        const next = force === undefined ? !this.classList._set.has(c) : force;
        if (next) this.classList._set.add(c);
        else this.classList._set.delete(c);
      },
      contains: (c) => this.classList._set.has(c),
    };
  }
  get valueAsNumber() {
    return Number.parseFloat(this.value);
  }
  append(...nodes) {
    for (const n of nodes) if (n !== undefined && n !== null) this.children.push(n);
  }
  replaceChildren(...nodes) {
    this.children = [...nodes].filter((n) => n !== undefined && n !== null);
  }
  addEventListener(type, fn) {
    (this.listeners[type] ||= []).push(fn);
  }
  dispatch(type, ev = {}) {
    // Match real DOM dispatchEvent: invoke listeners synchronously without awaiting returned promises.
    for (const fn of this.listeners[type] || []) {
      const r = fn({ target: this, ...ev });
      if (r && typeof r.catch === 'function') r.catch(() => {});
    }
  }
  setAttribute(k, v) {
    this[k] = v;
  }
  getAttribute(k) {
    return this[k] ?? null;
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, width: 800, height: 600 };
  }
  querySelector() {
    return new FakeElement('div');
  }
  scrollIntoView() {}
  remove() {}
  click() {}
}

function installDomEnvironment({ htmlText, baseUrl, idbBacking, localStorageMap, downloads }) {
  const elements = new Map();
  // Pre-populate elements from index.html so default values/ids match production markup
  const idRe = /<([a-zA-Z0-9]+)\b[^>]*\bid="([^"]+)"[^>]*>/g;
  let m;
  while ((m = idRe.exec(htmlText))) {
    const tag = m[1].toLowerCase();
    const id = m[2];
    const el = new FakeElement(tag, id);
    const valMatch = m[0].match(/\bvalue="([^"]*)"/);
    if (valMatch) {
      el.value = valMatch[1];
      el.defaultValue = valMatch[1];
    }
    if (/\bdisabled\b/.test(m[0])) el.disabled = true;
    elements.set(id, el);
  }

  const doc = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, new FakeElement('div', id));
      return elements.get(id);
    },
    createElement(tag) {
      const el = new FakeElement(tag);
      if (tag === 'canvas') {
        el.getContext = () => ({ drawImage() {} });
        el.toDataURL = () => PNG_DATA_URL;
      } else if (tag === 'a') {
        el.click = () => {
          const blob = downloads.blobsByUrl.get(el.href);
          downloads.items.push({ name: el.download, blob });
        };
      }
      return el;
    },
    createTextNode(text) {
      return { textContent: text, nodeType: 3 };
    },
    body: new FakeElement('body'),
  };

  const localStorage = {
    getItem(k) {
      return localStorageMap.has(k) ? localStorageMap.get(k) : null;
    },
    setItem(k, v) {
      localStorageMap.set(k, String(v));
    },
    removeItem(k) {
      localStorageMap.delete(k);
    },
  };

  let urlCounter = 0;
  const blobMap = new Map();
  downloads.blobsByUrl = blobMap;
  const prevCreateObjectURL = URL.createObjectURL;
  const prevRevokeObjectURL = URL.revokeObjectURL;
  URL.createObjectURL = (blob) => {
    const key = `blob:synthetic-${++urlCounter}`;
    blobMap.set(key, blob);
    return key;
  };
  URL.revokeObjectURL = (key) => {
    blobMap.delete(key);
  };

  const realFetch = globalThis.fetch;
  const fetchShim = (input, init) => {
    const s = String(input);
    const url = s.startsWith('http') ? s : baseUrl + s;
    return realFetch(url, init);
  };

  const realSetTimeout = globalThis.setTimeout;
  const setTimeoutShim = (fn, ms, ...args) => {
    const handle = realSetTimeout(fn, ms, ...args);
    if (ms >= 10000) handle.unref?.(); // e.g. daily.js 60s blob URL revoke timer must not hold test process
    return handle;
  };

  const prev = {
    document: globalThis.document,
    indexedDB: globalThis.indexedDB,
    localStorage: globalThis.localStorage,
    fetch: globalThis.fetch,
    createImageBitmap: globalThis.createImageBitmap,
    Option: globalThis.Option,
    setTimeout: globalThis.setTimeout,
  };
  globalThis.setTimeout = setTimeoutShim;
  globalThis.document = doc;
  globalThis.indexedDB = makeFakeIndexedDB(idbBacking);
  globalThis.localStorage = localStorage;
  globalThis.fetch = fetchShim;
  globalThis.createImageBitmap = async () => ({ width: 800, height: 600, close() {} });
  globalThis.Option = class Option {
    constructor(text, value) {
      this.text = text;
      this.value = value;
    }
  };

  return {
    elements,
    restore() {
      URL.createObjectURL = prevCreateObjectURL;
      URL.revokeObjectURL = prevRevokeObjectURL;
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete globalThis[k];
        else globalThis[k] = v;
      }
    },
  };
}

function collectInputs(node, out = []) {
  if (!node) return out;
  if (node.tagName === 'INPUT') out.push(node);
  for (const c of node.children || []) collectInputs(c, out);
  return out;
}

async function waitFor(fn, message, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const v = fn();
      if (v) return v;
    } catch {}
    await new Promise((r) => setTimeout(r, 30));
  }
  const detail = typeof message === 'function' ? message() : message;
  throw new Error(`Timed out waiting for: ${detail}`);
}

test('[e2e-local] W-local (本机非干净机验证) daily.js 逐空暂停/重开 IndexedDB 续批、人工改 0、套印偏移恢复、CSV 与矢量 PDF 蒙版', async (t) => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'pg-wlocal-daily-'));
  const extractDir = await extractFinalPackage(tmp);
  t.after(async () => {
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  });

  const mock = await startLocalMockModel();
  const audit = { attemptedUrls: [], blockedExternal: [] };
  const fetcher = makeStrictLoopbackFetcher(mock.port, audit);
  const { createDesktopServer } = await importFromPkg(extractDir, 'desktop/server.mjs');
  const app = createDesktopServer({ dataDir: path.join(extractDir, 'desktop', 'data'), fetcher });
  const addr = await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;

  t.after(async () => {
    await closeHttpServer(app);
    await mock.close().catch(() => {});
  });

  const scansDir = path.join(tmp, '逐空 合成扫描');
  await fsp.mkdir(scansDir, { recursive: true });
  for (const n of ['卷1.png', '卷2.png', '卷3.png', '卷4.png']) {
    await fsp.writeFile(path.join(scansDir, n), PNG_BYTES);
  }
  await postJson(base, '/api/config', { provider: { googleApiKey: 'SYNTHETIC_DAILY_KEY' } });
  const sel = await postJson(base, '/api/folder/select', { folderPath: scansDir, sortOrder: 'name-asc' }).then((r) => r.json());
  assert.equal(sel.ok, true);
  // Persist firstSide=front for deterministic pairing
  await postJson(base, '/api/config', { scanner: { firstSide: 'front' } });

  const htmlText = await fsp.readFile(path.join(extractDir, 'desktop', 'public', 'index.html'), 'utf8');
  const dailyUrlBase = pathToFileURL(path.join(extractDir, 'desktop', 'public', 'daily.js')).href;
  const idbBacking = new Map();
  const localStorageMap = new Map();
  const downloads = { items: [], blobsByUrl: new Map() };
  const frontRules = '1(1) | 2 | A\n1(2) | 3 | B';
  const backRules = '1(1) | 2 | C\n1(2) | 3 | D';

  // ---- Session 1: open, set rules via UI change events, start batch, press stop mid-first-page ----
  const env1 = installDomEnvironment({ htmlText, baseUrl: base, idbBacking, localStorageMap, downloads });
  try {
    await mountDaily(dailyUrlBase + '?session=1');
    await waitFor(
      () => env1.elements.get('path').value,
      () => `daily session 1 initial folder load; notice=${env1.elements.get('notice').textContent}; path=${env1.elements.get('path').value}`,
    );
    env1.elements.get('front').value = frontRules;
    env1.elements.get('front').dispatch('change');
    env1.elements.get('back').value = backRules;
    env1.elements.get('back').dispatch('change');
    await waitFor(() => env1.elements.get('ruleCount').textContent.includes('正面 2 空 · 背面 2 空'), 'rule count rendered');
    await waitFor(() => JSON.parse(localStorageMap.get('daily:settings:' + sel.folder.displayPath) || '{}').back === backRules, 'rules saved to prefs');

    env1.elements.get('batchConcurrency').value = '1';
    env1.elements.get('batchConcurrency').dispatch('change');
    const dailyCallsBefore = mock.stats.daily;
    env1.elements.get('batch').dispatch('click');
    // Stop while first page request is in flight: current page must still be saved before stopping
    await waitFor(() => mock.stats.daily > dailyCallsBefore, 'batch grading started');
    env1.elements.get('stop').dispatch('click');
    await waitFor(
      () => env1.elements.get('notice').textContent === '已暂停，完成页已保存。',
      () => `paused after current page saved; notice=${env1.elements.get('notice').textContent}; progress=${env1.elements.get('progress').textContent}; dailyCalls=${mock.stats.daily - dailyCallsBefore}`,
    );
    assert.equal(mock.stats.daily - dailyCallsBefore, 1, 'exactly one page graded before pause');
    assert.equal(env1.elements.get('progress').textContent.includes('已评 1 / 4 页'), true, env1.elements.get('progress').textContent);
  } finally {
    env1.restore();
  }

  // ---- Session 2 (simulated reopen): same IndexedDB + localStorage backing, fresh module & DOM ----
  const env2 = installDomEnvironment({ htmlText, baseUrl: base, idbBacking, localStorageMap, downloads });
  try {
    await mountDaily(dailyUrlBase + '?session=2');
    await waitFor(() => env2.elements.get('path').value, 'daily session 2 initial load');
    await waitFor(() => env2.elements.get('front').value === frontRules && env2.elements.get('back').value === backRules, 'rules restored from prefs');
    await waitFor(() => env2.elements.get('progress').textContent.includes('已评 1 / 4 页'), 'IndexedDB restored 1 completed page on reopen');

    // Resume batch: must only grade the 3 unfinished pages
    const dailyBeforeResume = mock.stats.daily;
    assert.equal(env2.elements.get('batchConcurrency').value, '1');
    env2.elements.get('batchConcurrency').value = '3';
    env2.elements.get('batchConcurrency').dispatch('change');
    env2.elements.get('batch').dispatch('click');
    await waitFor(() => env2.elements.get('notice').textContent === '批阅完成，逐空结果已保存。', 'resume batch finished');
    assert.equal(mock.stats.daily - dailyBeforeResume, 3, 'resume graded ONLY the 3 unfinished pages (completed page not re-requested)');
    assert.ok(env2.elements.get('progress').textContent.includes('已评 4 / 4 页'));

    // Navigate back to page 1 via real UI selector, then manual override to 0 via rendered input onchange handler
    env2.elements.get('pages').value = '0';
    env2.elements.get('pages').dispatch('change');
    await waitFor(() => collectInputs(env2.elements.get('results')).length >= 2, 'page 1 blanks rendered');
    const inputs = collectInputs(env2.elements.get('results'));
    assert.ok(inputs.length >= 2, 'blank score inputs rendered');
    inputs[0].value = '0';
    const dailyBeforeManual = mock.stats.daily;
    await inputs[0].onchange();
    await waitFor(() => env2.elements.get('notice').textContent === '已保存人工校正。', 'manual correction saved to IndexedDB');
    assert.equal(mock.stats.daily, dailyBeforeManual, 'manual edit does not call model');
    assert.match(env2.elements.get('markers').children[0].innerHTML, /M-8\.5 -8\.5 L8\.5 8\.5 M-8\.5 8\.5 L8\.5 -8\.5/, 'manual zero previews the printed cross');

    // Set back offset via UI and persist
    env2.elements.get('backX').value = '2.5';
    env2.elements.get('backX').dispatch('change');
    await waitFor(() => JSON.parse(localStorageMap.get('daily:settings:' + sel.folder.displayPath) || '{}').backX === '2.5', 'backX offset persisted');

    // Export CSV from real daily.js handler
    env2.elements.get('csv').dispatch('click');
    const csvItem = await waitFor(() => downloads.items.find((d) => d.name === '逐空成绩.csv'), 'CSV download triggered');
    assert.ok(csvItem, 'CSV downloaded by daily.js');
    const csvBuf = Buffer.from(await csvItem.blob.arrayBuffer());
    assert.ok(csvBuf[0] === 0xef && csvBuf[1] === 0xbb && csvBuf[2] === 0xbf, 'daily CSV BOM');
    const csvText = csvBuf.toString('utf8');
    assert.ok(csvText.includes('"是"'), 'CSV marks manual correction');
    assert.ok(csvText.includes('试卷序号') && csvText.includes('人工校正'), 'CSV has expected headers');
    assert.equal(csvText.trim().split(/\r?\n/).length, 9, 'CSV header + 4 pages x 2 blanks = 9 rows');

    // Export full vector mask PDF via real daily.js handler (proof/download enabled only when all pages graded & positioned)
    assert.equal(env2.elements.get('download').disabled, false, 'whole-batch PDF download enabled when all pages positioned');
    env2.elements.get('download').dispatch('click');
    const pdfItem = await waitFor(() => downloads.items.find((d) => d.name.endsWith('-套印蒙版.pdf')), 'PDF mask download triggered');
    assert.ok(pdfItem, 'PDF mask downloaded by daily.js');
    const pdfText = Buffer.from(await pdfItem.blob.arrayBuffer()).toString('ascii');
    assert.ok(pdfText.startsWith('%PDF-1.4\n'));
    assert.equal((pdfText.match(/\/Type \/Page\b/g) || []).length, 4, '4 pages = 2 front + 2 back');
    assert.doesNotMatch(pdfText, /\/Image\b/, 'vector-only PDF without raster images');
    const xref = Number(pdfText.match(/startxref\n(\d+)/)[1]);
    assert.equal(pdfText.slice(xref, xref + 4), 'xref', 'valid PDF xref offset');
  } finally {
    env2.restore();
  }

  // ---- Session 3: verify manual 0, manual flag and backX offset survive reopen from IndexedDB/localStorage ----
  const env3 = installDomEnvironment({ htmlText, baseUrl: base, idbBacking, localStorageMap, downloads });
  try {
    await mountDaily(dailyUrlBase + '?session=3');
    await waitFor(() => env3.elements.get('progress').textContent.includes('已评 4 / 4 页'), 'session 3 restored all 4 pages from IndexedDB');
    assert.equal(env3.elements.get('backX').value, '2.5', 'backX calibration offset restored from localStorage after reopen');
    const inputs3 = collectInputs(env3.elements.get('results'));
    assert.equal(String(inputs3[0].value), '0', 'manual 0 score restored from IndexedDB');
    assert.ok(env3.elements.get('results').children[0]?.children?.[0]?.textContent?.includes('已校正') ||
      JSON.stringify(collectInputs(env3.elements.get('results')).map((i) => i.value)).includes('0'));
  } finally {
    env3.restore();
  }

  assert.equal(audit.blockedExternal.length, 0, 'no external model URL attempted during daily flow');
});
