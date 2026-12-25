import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGradingSession } from '../public/grading/session.js';
import { createGradingController } from '../public/grading/controller.js';
import { ScoreOverlay } from '../public/overlay.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');

async function walkJs(dir) {
  const out = [];
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walkJs(p)));
    else if (e.name.endsWith('.js')) out.push(p);
  }
  return out;
}

function extractImportSpecs(src) {
  const specs = [];
  for (const re of [
    /import\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /export\s+[^'"]*?\s+from\s+['"]([^'"]+)['"]/g,
    /import\s*\(\s*['"]([^'"]+)['"]/g,
  ]) {
    let m;
    while ((m = re.exec(src))) specs.push(m[1]);
  }
  return specs;
}

test('B single-writer interface names match execution book section 6 table', async () => {
  const session = createGradingSession();
  for (const m of ['begin', 'applyEvent', 'override', 'restore', 'snapshot', 'getCommitState', 'setCommitState', 'getActiveRun']) {
    assert.equal(typeof session[m], 'function', `session.${m} exists`);
  }
  session.begin([{ questionDef: { id: 'q1', maxScore: 2, box: { x: 0, y: 0, w: 1, h: 0.2 } }, image: 'c1' }]);
  session.applyEvent({ type: 'question_done', result: { id: 'q1', score: 2, status: 'scored' } });
  assert.equal(session.getRows()[0].result.score, 2);
  session.override('q1', 0);
  assert.equal(session.getRows()[0].manualScore, 0, 'session.override sets manual 0');
  session.setActiveRun({ runSeq: 7 });
  session.setCommitState('grading');
  assert.equal(session.getActiveRun().runSeq, 7);
  assert.equal(session.getCommitState(), 'grading');
  assert.equal(session.snapshot().activeRun.runSeq, 7);

  const overlay = new ScoreOverlay({ layerEl: null, popoverEl: null, storage: null, session });
  let renders = 0;
  const origRender = overlay.render.bind(overlay);
  overlay.render = () => {
    renders++;
    return origRender();
  };
  const ctrl = createGradingController({
    session, overlay, writer: { enqueue() {}, flush: async () => true },
    getPageSnapshot: () => ({ folderKey: 'fk', sourceKind: 'folder', activeFileName: 'a.jpg', activeFileMtime: 1, paperIndex: 1 }),
    getTemplate: () => null, getActiveTemplateKey: () => 'k', buildCacheKey: () => 'ck',
  });
  ctrl.handleStreamEvent({ type: 'question_start', id: 'q1' });
  assert.equal(session.getRows()[0].state, 'grading');
  ctrl.handleStreamEvent({ type: 'question_done', result: { id: 'q1', score: 2 } });
  assert.equal(session.getRows()[0].result.score, 2);
  assert.equal(renders, 2, 'one render per streamed question event, data via session.applyEvent');

  const tSrc = await fs.readFile(path.join(PUBLIC_DIR, 'templates/controller.js'), 'utf8');
  for (const m of ['select', 'save', 'remove', 'generate']) {
    assert.ok(new RegExp(`\\bfunction ${m}\\(`).test(tSrc), `templates/controller has ${m}()`);
  }
  const qSrc = await fs.readFile(path.join(PUBLIC_DIR, 'queue/controller.js'), 'utf8');
  assert.ok(qSrc.includes('makePageToken') && qSrc.includes('isPageTokenCurrent'));

  const appSrc = await fs.readFile(path.join(PUBLIC_DIR, 'app.js'), 'utf8');
  assert.ok(!appSrc.includes('state.config ='), 'app never writes state.config directly');
  assert.ok(!appSrc.includes('state.templates ='), 'app never writes state.templates directly');
  assert.ok(!appSrc.includes('queueSession.makePageToken'), 'page tokens read through queueController narrow interface');
  assert.ok(!appSrc.includes('queueSession.isPageTokenCurrent'), 'token checks read through queueController');
  assert.ok(/\bfunction init\(\)/.test(appSrc) && /\bfunction dispose\(\)/.test(appSrc), 'app assembly exposes init/dispose');
  assert.equal((appSrc.match(/createRecordWriter\(/g) || []).length, 1, 'one recordWriter instance');
  assert.doesNotMatch(appSrc, /\bsetTimeout\s*\(/, 'app.js has no private debounce timer');
});

test('B module boundary audit: no reverse import of app.js, .js suffixes, public closure, shared purity', async () => {
  const files = await walkJs(PUBLIC_DIR);
  assert.ok(files.length >= 35, `expected broad public module set, got ${files.length}`);
  const sharedFiles = files.filter((f) => f.includes(`${path.sep}shared${path.sep}`));
  assert.ok(sharedFiles.length >= 2);

  for (const file of files) {
    const rel = path.relative(PUBLIC_DIR, file).replaceAll('\\', '/');
    const src = await fs.readFile(file, 'utf8');
    const specs = extractImportSpecs(src);
    for (const spec of specs) {
      if (!spec.startsWith('.')) {
        if (rel.startsWith('shared/')) throw new Error(`shared module ${rel} has bare/Node import ${spec}`);
        continue;
      }
      assert.ok(spec.endsWith('.js'), `${rel} relative import ${spec} keeps .js suffix`);
      assert.ok(!/(^|\/)app\.js$/.test(spec), `${rel} must not import entry app.js`);
      const resolved = path.resolve(path.dirname(file), spec);
      assert.ok(
        resolved.startsWith(PUBLIC_DIR + path.sep),
        `${rel} relative import ${spec} must stay inside public/ (no desktop/lib or root src)`,
      );
    }
    if (rel.startsWith('shared/')) {
      assert.doesNotMatch(src, /\b(document|window)\b/, `shared/${rel} must be DOM-free`);
      assert.doesNotMatch(src, /node:/, `shared/${rel} must have no Node built-in imports`);
      assert.doesNotMatch(src, /addEventListener\s*\(/, `shared/${rel} has no top-level listener side effect`);
    }
  }
});
