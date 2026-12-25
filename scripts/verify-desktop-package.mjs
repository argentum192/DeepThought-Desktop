// Standalone offline verification of an unpacked Windows portable ZIP.
// Run via the package's OWN runtime\node.exe with system Node hidden from PATH.
// Uses ONLY Node built-ins + files inside pkgRoot (never imports repo scripts).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function argVal(args, flag, fallback = '') {
  const i = args.indexOf(flag);
  if (i < 0 || !args[i + 1]) return fallback;
  return args[i + 1];
}

const args = process.argv.slice(2);
const pkgRoot = path.resolve(argVal(args, '--pkg-root', process.cwd()));
const resultFile = path.resolve(argVal(args, '--result', path.join(os.tmpdir(), 'verify-result.json')));
const verifyPort = Number(argVal(args, '--port', '4318'));

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function walkFiles(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walkFiles(f));
    else if (e.isFile()) out.push(f);
  }
  return out;
}

function readZipEntries(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  assert.ok(eocd >= 0, 'XLSX is a valid ZIP (EOCD found)');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const map = new Map();
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50, 'central header signature');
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
    const data = method === 0 ? Buffer.from(raw) : zlib.inflateRawSync(raw);
    map.set(name, data);
    p += 46 + fnLen + exLen + cmLen;
  }
  return map;
}

function extractRelativeImports(src) {
  const specs = [];
  for (const re of [
    /import\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /export\s+[^'"]*?\s+from\s+['"]([^'"]+)['"]/g,
    /import\s*\(\s*['"]([^'"]+)['"]/g,
  ]) {
    let m;
    while ((m = re.exec(src))) specs.push(m[1]);
  }
  return specs.filter((s) => s.startsWith('./') || s.startsWith('../'));
}

const checks = [];
const note = (name) => checks.push(name);

async function main() {
  // 1. Runtime identity & PATH check (must be package's own node.exe with no system node on PATH)
  const runtimeNode = path.join(pkgRoot, 'runtime', 'node.exe');
  assert.equal(path.resolve(process.execPath).toLowerCase(), path.resolve(runtimeNode).toLowerCase(), 'running under package runtime\\node.exe');
  assert.equal(process.platform, 'win32');
  assert.equal(process.arch, 'x64');

  const pathDirs = String(process.env.PATH || '').split(';').filter(Boolean);
  const nodeOnPath = [];
  for (const dir of pathDirs) {
    const cand = path.join(dir, 'node.exe');
    try {
      if (fs.existsSync(cand)) nodeOnPath.push(cand);
    } catch {}
  }
  assert.deepEqual(nodeOnPath, [], 'system Node must be hidden from PATH during verification');
  note('builtin runtime identity win32/x64 and system Node hidden from PATH');

  // 2. Manifest, clean data dir absence, file hashes, forbidden files
  const manifest = JSON.parse(await fsp.readFile(path.join(pkgRoot, 'release-manifest.json'), 'utf8'));
  assert.equal(manifest.nodeVersion, process.versions.node, 'bundled Node version matches release-manifest');
  assert.equal(typeof manifest.version, 'string');

  const dataDirInPkg = path.join(pkgRoot, 'desktop', 'data');
  assert.equal(fs.existsSync(dataDirInPkg), false, 'package ZIP must not contain desktop/data before launch');

  for (const rel of manifest.files) {
    const full = path.join(pkgRoot, ...rel.split('/'));
    assert.equal(fs.existsSync(full), true, `manifest file exists: ${rel}`);
    assert.equal(sha256(await fsp.readFile(full)), manifest.hashes[rel], `manifest SHA-256 matches: ${rel}`);
  }
  const allFiles = walkFiles(pkgRoot).map((f) => path.relative(pkgRoot, f).replaceAll('\\', '/'));
  const legacyEntryToken = ['start', ['w', 'sl'].join('')].join('-');
  for (const rel of allFiles) {
    assert.ok(!rel.toLowerCase().includes(legacyEntryToken), `legacy script absent from package: ${rel}`);
    assert.doesNotMatch(rel, /\.sh$|desktop\/data(\/|$)|\.env|\.pem$|\.key$|\.crx$|node_modules(\/|$)|^tests\/|^文档\//i, `forbidden file absent from package: ${rel}`);
  }
  assert.equal(fs.existsSync(path.join(pkgRoot, 'desktop', 'windows')), false, 'dev launcher sources/PS scripts not packed');
  note(`manifest hashes verified for ${manifest.files.length} files; zero data/secrets/Linux scripts in ZIP`);

  // EXE PE check + BAT CRLF/native checks
  const exeBytes = await fsp.readFile(path.join(pkgRoot, 'PaperGrader.exe'));
  const peOff = exeBytes.readUInt32LE(0x3c);
  assert.equal(exeBytes.readUInt16LE(peOff + 4), 0x8664, 'PaperGrader.exe is x64');
  assert.equal(exeBytes.readUInt16LE(peOff + 24 + 68), 2, 'PaperGrader.exe is GUI subsystem');
  const enBatText = (await fsp.readFile(path.join(pkgRoot, 'start-paper-grader.bat'))).toString('utf8');
  assert.ok(enBatText.includes('PaperGrader.exe') && enBatText.includes('\r\n'));
  for (const bat of ['start-paper-grader.bat', '启动试卷阅卷助手.bat']) {
    const t = (await fsp.readFile(path.join(pkgRoot, bat))).toString('utf8');
    assert.ok(t.includes('\r\n') && !/(?<!\r)\n/.test(t), `${bat} CRLF`);
    const forwardsDirect = t.includes('PaperGrader.exe');
    const forwardsViaEnBat = t.includes('start-paper-grader.bat');
    assert.ok(forwardsDirect || forwardsViaEnBat, `${bat} must forward only to EXE or the EXE-forwarding BAT`);
    const bannedTokens = [['w', 'sl'].join(''), ['ba', 'sh'].join(''), legacyEntryToken];
    for (const tok of bannedTokens) {
      assert.ok(!t.toLowerCase().includes(tok), `${bat} must not reference ${tok}`);
    }
  }
  const pkgJson = JSON.parse(await fsp.readFile(path.join(pkgRoot, 'package.json'), 'utf8'));
  assert.equal(pkgJson.type, 'module');
  note('EXE x64 GUI PE, CRLF native BATs, ESM metadata OK');

  // 3. ESM loading of every desktop/lib module + frontend relative import resolution
  const libDir = path.join(pkgRoot, 'desktop', 'lib');
  const libFiles = walkFiles(libDir).filter((f) => f.endsWith('.mjs'));
  for (const f of libFiles) {
    await import(pathToFileURL(f).href);
  }
  const publicDir = path.join(pkgRoot, 'desktop', 'public');
  let publicJsChecked = 0;
  for (const full of walkFiles(publicDir).filter((f) => f.endsWith('.js'))) {
    const src = await fsp.readFile(full, 'utf8');
    for (const spec of extractRelativeImports(src)) {
      const target = path.resolve(path.dirname(full), spec);
      assert.ok(target.startsWith(path.resolve(publicDir) + path.sep), `browser module stays in public/: ${spec} from ${full}`);
      assert.equal(fs.existsSync(target), true, `browser import exists: ${spec} from ${full}`);
      publicJsChecked++;
    }
  }
  note(`all ${libFiles.length} desktop/lib ESM modules import cleanly; ${publicJsChecked} browser relative imports resolve inside public/`);

  // 4. Offline fake model fetcher (copied contract shape from synthetic mock; no real network calls)
  let modelFetchCalls = 0;
  const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const png = `data:image/png;base64,${pngBase64}`;
  const pngBytes = Buffer.from(pngBase64, 'base64');
  const mockFetcher = async (url, init) => {
    modelFetchCalls++;
    const u = String(url || '');
    if (u.endsWith('/decisions') || u.includes('decisions')) {
      const parsed = init?.body ? JSON.parse(init.body) : {};
      if (parsed?.questions?.template) {
        return { ok: true, json: async () => ({ answers: { template: { type: 'choice', choice: 'tpl_1', confidence: 0.94 } } }) };
      }
      return {
        ok: true,
        json: async () => ({
          answers: {
            grade: {
              type: 'choice',
              choice: 'score_3',
              confidence: 0.96,
              probabilities: { score_0: 0.01, score_1: 0.01, score_2: 0.01, score_3: 0.96, review: 0.01 },
            },
          },
        }),
      };
    }
    if (u.includes('hydrogen') || u.includes('generativelanguage') || u.includes('carbon') || u.includes('openai')) {
      return {
        ok: true,
        json: async () => ({
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      grade: 'score_3',
                      legible: true,
                      answerAreaComplete: true,
                      cropAffectsScore: false,
                      cropReason: '',
                      zeroBasis: 'none',
                      confidence: 0.95,
                      transcription: 'F = ma',
                      reason: '公式与推导均正确，满分 3 分。',
                    }),
                  },
                ],
              },
            },
          ],
        }),
      };
    }
    throw new Error('Unexpected model fetch URL in offline verification: ' + u);
  };

  const pathsMod = await import(pathToFileURL(path.join(pkgRoot, 'desktop', 'lib', 'paths.mjs')).href);
  assert.equal(path.resolve(pathsMod.DATA_DIR), path.resolve(dataDirInPkg), 'default DATA_DIR is program-relative');

  const { createDesktopServer } = await import(pathToFileURL(path.join(pkgRoot, 'desktop', 'server.mjs')).href);
  const app = createDesktopServer({
    fetcher: mockFetcher,
    folderPicker: async () => ({ cancelled: true, path: '' }),
  });
  const addr = await app.listen(verifyPort, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  const tmpScans = await fsp.mkdtemp(path.join(os.tmpdir(), 'pg-pkg-verify-scans-'));

  try {
    const health = await fetch(`${base}/api/health`).then((r) => r.json());
    assert.deepEqual(Object.keys(health).sort(), ['app', 'ok', 'platform', 'version']);
    assert.equal(health.ok, true);
    assert.equal(health.app, 'gemini-paper-grader-desktop');
    assert.equal(health.platform, 'win32');
    assert.equal(health.version, manifest.version);

    for (const p of ['/', '/daily.html']) {
      const r = await fetch(`${base}${p}`);
      assert.equal(r.status, 200, `static ${p} 200`);
      assert.ok(r.headers.get('content-type').includes('text/html'));
      assert.ok((await r.text()).length > 500);
    }
    const jsPaths = ['/app.js', '/overlay.js', '/daily.js', '/auto-switch.js', '/grading/record-writer.js', '/grading/save-check.js', '/grading/run-session.js', '/grading/grade-stream.js', '/grading/commit.js', '/grading/auto-next.js', '/queue/session.js'];
    for (const p of jsPaths) {
      const r = await fetch(`${base}${p}`);
      assert.equal(r.status, 200, `static JS ${p} 200`);
      assert.ok(r.headers.get('content-type').includes('text/javascript'));
    }
    for (const p of ['/app.css', '/daily.css']) {
      const r = await fetch(`${base}${p}`);
      assert.equal(r.status, 200, `static CSS ${p} 200`);
    }
    assert.equal((await fetch(`${base}/api/no-such-endpoint`)).status, 404);
    note('health identity/version, two HTML pages, 11 JS modules, 2 CSS and 404 contract OK');

    const packs = await fetch(`${base}/api/task-packs`).then((r) => r.json());
    assert.ok(Array.isArray(packs.taskPacks) && packs.taskPacks.length > 0);
    assert.ok(JSON.stringify(packs).includes('chemistry-18-4'), 'builtin task pack chemistry-18-4 packed');

    const samples = await fetch(`${base}/api/samples`).then((r) => r.json());
    const expectedIds = ['chemistry-handwritten-page', 'handwritten-1', 'handwritten-2'];
    assert.deepEqual(samples.samples.map((s) => s.id).sort(), [...expectedIds].sort());
    for (const s of samples.samples) {
      const r = await fetch(`${base}${s.url}`);
      assert.equal(r.status, 200, `sample ${s.id} 200`);
      assert.ok(r.headers.get('content-type').includes('image/png'));
      const buf = Buffer.from(await r.arrayBuffer());
      assert.ok(buf.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])), 'PNG magic');
      assert.ok(buf.length > 2000);
    }
    note('task-packs and all 3 synthetic samples OK');

    // Templates & offline fake-model grading (configure a synthetic fake API key locally so pipeline invokes mock fetcher)
    const fakeKey = 'SYNTHETIC_FAKE_KEY_FOR_PACKAGE_AUDIT_0000';
    const cfgSetRes = await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: { googleApiKey: fakeKey } }),
    });
    assert.equal(cfgSetRes.status, 200);
    assert.ok(!(await cfgSetRes.text()).includes(fakeKey), 'POST /api/config response never echoes plaintext key');
    const cfgGetText = await (await fetch(`${base}/api/config`)).text();
    assert.ok(!cfgGetText.includes(fakeKey), 'GET /api/config never echoes plaintext key');

    const tplRes = await fetch(`${base}/api/templates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '便携包合成模板',
        questions: [{ question: '1', maxScore: 3, rubric: '牛顿第二定律', box: { x: 0.1, y: 0.1, w: 0.8, h: 0.3 } }],
      }),
    }).then((r) => r.json());
    assert.equal(tplRes.ok, true);
    const tpl = tplRes.template;

    const gRes = await fetch(`${base}/api/grade/paper`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceFile: 'scan_1.png',
        templateId: tpl.id,
        templateName: tpl.name,
        items: [{ questionDef: tpl.questions[0], image: png }],
      }),
    });
    assert.equal(gRes.status, 200);
    const events = (await gRes.text()).trim().split('\n').map((l) => JSON.parse(l));
    const completes = events.filter((e) => e.type === 'complete');
    assert.equal(completes.length, 1, 'exactly one complete frame from offline fake model');
    assert.equal(completes[0].summary.totalScore, 3);
    assert.equal(completes[0].persisted, true);
    assert.ok(modelFetchCalls > 0, 'fake model fetcher actually exercised');

    const qRes = await fetch(`${base}/api/grade/question`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ questionDef: tpl.questions[0], image: png, forceReview: true }),
    }).then((r) => r.json());
    assert.equal(qRes.ok, true);
    assert.equal(qRes.result.transcription, 'F = ma');
    note('offline fake-model paper NDJSON stream + single question review + persistence OK');

    // Synthetic scan directory reading & image protection
    for (const n of ['scan_10.png', 'scan_2.png', 'scan_1.png']) {
      await fsp.writeFile(path.join(tmpScans, n), pngBytes);
    }
    await fsp.writeFile(path.join(tmpScans, 'raw.tiff'), Buffer.from('TIFF'));

    const sel = await fetch(`${base}/api/folder/select`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folderPath: tmpScans, sortOrder: 'name-asc' }),
    });
    assert.equal(sel.status, 200);
    const files = await fetch(`${base}/api/folder/files`).then((r) => r.json());
    assert.deepEqual(files.files.map((f) => f.name), ['scan_1.png', 'scan_2.png', 'scan_10.png']);
    assert.equal(files.unsupportedCount, 1);
    const f0 = files.files[0];
    const imgOk = await fetch(`${base}${f0.url}&folder=${encodeURIComponent(files.folderPath)}&mtime=${f0.mtimeMs}`);
    assert.equal(imgOk.status, 200);
    assert.equal((await imgOk.arrayBuffer()).byteLength, pngBytes.length);
    assert.equal((await fetch(`${base}/api/folder/image?name=scan_1.png&folder=${encodeURIComponent('C:\\other')}`)).status, 409);

    // Manual 0 override + CSV / XLSX export with real format content check
    const putRec = await fetch(`${base}/api/folder/records`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        folderKey: files.folderPath,
        record: {
          fileName: 'scan_1.png',
          mtimeMs: f0.mtimeMs,
          pageSide: 'front',
          templateId: tpl.id,
          questions: [{ id: tpl.questions[0].id || 'q1', question: '1', maxScore: 3, score: 3, manualScore: 0, status: 'done' }],
        },
      }),
    });
    assert.equal(putRec.status, 200);

    const summary = await fetch(`${base}/api/export/summary?folderKey=${encodeURIComponent(files.folderPath)}`).then((r) => r.json());
    assert.equal(summary.ok, true);
    const ourPaper = summary.report.papers.find((p) => p.frontFile === 'scan_1.png' || p.backFile === 'scan_1.png') || summary.report.papers[0];
    const manualCells = Object.values(ourPaper.questionScores).filter((c) => c.manual === true);
    assert.ok(manualCells.length >= 1, 'summary has manual cell for scan_1');
    assert.equal(manualCells[0].score, 0, 'manual 0 exported as 0');
    assert.equal(Number(ourPaper.totalScore) <= 0, true, 'paper total reflects manual 0 on its only graded question');

    const csvRes = await fetch(`${base}/api/export/scores?format=csv&folderKey=${encodeURIComponent(files.folderPath)}`);
    assert.equal(csvRes.status, 200);
    const csvBuf = Buffer.from(await csvRes.arrayBuffer());
    assert.ok(csvBuf[0] === 0xef && csvBuf[1] === 0xbb && csvBuf[2] === 0xbf, 'CSV UTF-8 BOM');
    assert.ok(csvBuf.toString('utf8').includes('0'), 'CSV contains 0 score');

    const xlsxRes = await fetch(`${base}/api/export/scores?format=xlsx&folderKey=${encodeURIComponent(files.folderPath)}`);
    assert.equal(xlsxRes.status, 200);
    const xlsxMap = readZipEntries(Buffer.from(await xlsxRes.arrayBuffer()));
    assert.ok(xlsxMap.has('xl/workbook.xml'), 'XLSX workbook.xml present');
    const wbXml = xlsxMap.get('xl/workbook.xml').toString('utf8');
    const sheetCount = (wbXml.match(/<sheet\s/g) || []).length;
    assert.equal(sheetCount, 2, 'XLSX has two worksheets');
    const sheetXmls = [...xlsxMap.keys()].filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k));
    assert.equal(sheetXmls.length, 2, 'two worksheet XML files present');
    note('scan folder natural order, image mtime/folder 409, manual 0 summary/CSV BOM/2-sheet XLSX content OK');

    // Synthetic key masking already verified above; assert persisted config file is inside package data only
    assert.ok(fs.existsSync(path.join(dataDirInPkg, 'config.json')));

    await app.close();
    assert.equal(fs.existsSync(path.join(dataDirInPkg, 'grade-records.json')), true, 'data persisted to program-relative data dir');
    // Clean the throwaway extracted copy's generated data dir so verification leaves package pristine on disk
    await fsp.rm(dataDirInPkg, { recursive: true, force: true });
    assert.equal(fs.existsSync(dataDirInPkg), false);

    const result = {
      ok: true,
      checks,
      checksCount: checks.length,
      desktopVersion: manifest.version,
      nodeVersion: process.versions.node,
      platform: process.platform,
      arch: process.arch,
      execPath: process.execPath,
      libModulesLoaded: libFiles.length,
      browserImportsChecked: publicJsChecked,
      filesVerifiedBySha: manifest.files.length,
      modelFetchCalls,
      offlineFakeModelOnly: true,
    };
    await fsp.mkdir(path.dirname(resultFile), { recursive: true });
    await fsp.writeFile(resultFile, JSON.stringify(result, null, 2) + '\n', 'utf8');
    console.log('VERIFY_DESKTOP_PACKAGE_OK ' + JSON.stringify({ version: result.desktopVersion, node: result.nodeVersion, checks: checks.length, lib: result.libModulesLoaded }));
    process.exit(0);
  } catch (err) {
    await app.close().catch(() => {});
    throw err;
  } finally {
    await fsp.rm(tmpScans, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error('VERIFY_DESKTOP_PACKAGE_FAILED:', err?.stack || err?.message || String(err));
  process.exit(1);
});
