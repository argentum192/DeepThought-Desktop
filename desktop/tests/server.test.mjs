import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDesktopServer } from '../server.mjs';

const pngBase64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const png = `data:image/png;base64,${pngBase64}`;
const pngBytes = Buffer.from(pngBase64, 'base64');

test('desktop HTTP server handles scanner folder, config, templates, samples, and NDJSON grading end-to-end', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'paper-grader-test-'));
  const scanDir = await mkdtemp(path.join(os.tmpdir(), 'paper-grader-scans-'));
  await writeFile(path.join(scanDir, 'scan_001.png'), pngBytes);
  await writeFile(path.join(scanDir, 'scan_002.png'), pngBytes);

  // Seed a legacy config containing removed camera & corner fields to verify seamless migration
  await writeFile(
    path.join(dataDir, 'config.json'),
    JSON.stringify({
      provider: { active: 'google', googleApiKey: '' },
      scanner: {
        autoDetectPaper: true,
        detectorEngine: 'ml',
        lockCorners: true,
        lockedCorners: [{ x: 0, y: 0 }],
        cropPadding: 0.015,
      },
      camera: {
        sourceMode: 'scrcpy-direct',
        cameraId: '0',
        zoom: 1.5,
      },
    }),
  );

  const mockFetcher = async (url, init) => {
    if (url.endsWith('/decisions')) {
      const parsed = init?.body ? JSON.parse(init.body) : {};
      if (parsed?.questions?.template) {
        return {
          ok: true,
          json: async () => ({
            answers: {
              template: {
                type: 'choice',
                choice: 'tpl_1',
                confidence: 0.94,
              },
            },
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          answers: {
            grade: {
              type: 'choice',
              choice: 'score_3',
              confidence: 0.96,
              probabilities: {
                score_0: 0.01,
                score_1: 0.01,
                score_2: 0.01,
                score_3: 0.96,
                review: 0.01,
              },
            },
          },
        }),
      };
    }
    if (url.includes('hydrogen')) {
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
    throw new Error('Unexpected fetch URL: ' + url);
  };

  const app = createDesktopServer({
    dataDir,
    fetcher: mockFetcher,
    folderPicker: async () => ({ cancelled: false, path: scanDir }),
  });
  const addr = await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Health, static index & removal of camera/scanic endpoints
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.deepEqual(Object.keys(health).sort(), ['app', 'ok', 'platform', 'version']);
    assert.equal('isWsl' in health, false);
    assert.equal(health.app, 'gemini-paper-grader-desktop');
    assert.equal(health.platform, 'win32');
    const html = await (await fetch(`${base}/`)).text();
    assert.ok(html.includes('纸质试卷辅助阅卷台'));
    assert.ok(html.includes('详细打分单'));
    assert.ok(html.includes('选择扫描文件夹'));
    assert.ok(html.includes('chkAutoNextAfterGrade'));
    assert.ok(html.includes('btnCancelAutoNext'));
    assert.ok(html.includes('btnToggleAutoNextPill'));
    assert.ok(html.includes('cfgAutoNextAfterGrade'));
    assert.ok(!html.includes('小米 15'));
    assert.ok(!html.includes('DocCornerNet'));

    const removedCamRes = await fetch(`${base}/api/camera/status`);
    assert.equal(removedCamRes.status, 404);
    const removedScanicRes = await fetch(`${base}/vendor/scanic/scanic.js`);
    assert.equal(removedScanicRes.status, 404);

    // 2. Legacy config loaded cleanly without camera/corner fields leaking
    const cfgInitial = await (await fetch(`${base}/api/config`)).json();
    assert.equal(cfgInitial.camera, undefined);
    assert.equal(cfgInitial.scanner.cropPadding, 0.015);
    assert.equal(cfgInitial.scanner.lockedCorners, undefined);

    // 3. Scanner folder pick, listing & secure HD image streaming
    const emptyFolder = await (await fetch(`${base}/api/folder/files`)).json();
    assert.equal(emptyFolder.configured, false);

    const picked = await (
      await fetch(`${base}/api/folder/pick`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
    ).json();
    assert.equal(picked.ok, true);
    assert.equal(picked.cancelled, false);
    assert.equal(picked.folder.totalCount, 2);
    assert.deepEqual(
      picked.folder.files.map((f) => f.name),
      ['scan_001.png', 'scan_002.png'],
    );

    const imgRes = await fetch(`${base}/api/folder/image?name=scan_001.png`);
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await imgRes.arrayBuffer()), pngBytes);

    const traversalRes = await fetch(
      `${base}/api/folder/image?name=${encodeURIComponent('../secret.png')}`,
    );
    assert.equal(traversalRes.status, 400);

    // 4. Import .env key (never echoed back in public config)
    const imp = await (
      await fetch(`${base}/api/provider/import-env`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'DECISIONS_API_KEY=secret_test_key_999' }),
      })
    ).json();
    assert.equal(imp.ok, true);
    assert.equal(imp.config.provider.hasGoogleApiKey, true);
    assert.ok(!JSON.stringify(imp).includes('secret_test_key_999'));

    // 5. Templates CRUD
    const tpls = await (await fetch(`${base}/api/templates`)).json();
    assert.ok(tpls.templates.length >= 2);
    const created = await (
      await fetch(`${base}/api/templates`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: '测试物理卷',
          questions: [
            {
              question: '1',
              maxScore: 3,
              rubric: '牛顿第二定律',
              box: { x: 0.1, y: 0.1, w: 0.8, h: 0.3 },
            },
          ],
        }),
      })
    ).json();
    assert.equal(created.ok, true);
    assert.equal(created.template.name, '测试物理卷');

    // 6. NDJSON streaming paper grading with sourceFile tracked in history
    const gradeRes = await fetch(`${base}/api/grade/paper`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceFile: 'scan_001.png',
        templateId: created.template.id,
        templateName: created.template.name,
        items: [{ questionDef: created.template.questions[0], image: png }],
      }),
    });
    assert.equal(gradeRes.status, 200);
    const ndjson = (await gradeRes.text())
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    const completeEv = ndjson.find((e) => e.type === 'complete');
    assert.ok(completeEv);
    assert.equal(completeEv.summary.totalScore, 3);
    assert.equal(completeEv.summary.maxTotal, 3);
    assert.equal(completeEv.summary.sourceFile, 'scan_001.png');

    // 7. Single-question deep review (forceReview: true) returns full transcription & reason
    const deepRes = await (
      await fetch(`${base}/api/grade/question`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          questionDef: created.template.questions[0],
          image: png,
          forceReview: true,
        }),
      })
    ).json();
    assert.equal(deepRes.ok, true);
    assert.equal(deepRes.result.route, 'agreement');
    assert.equal(deepRes.result.transcription, 'F = ma');
    assert.ok(deepRes.result.fullReason.includes('满分 3 分'));
    assert.equal(deepRes.result.decision.probabilities.score_3, 0.96);

    // 8. History recorded with sourceFile
    const hist = await (await fetch(`${base}/api/history`)).json();
    assert.equal(hist.history.length, 1);
    assert.equal(hist.history[0].totalScore, 3);
    assert.equal(hist.history[0].sourceFile, 'scan_001.png');

    // 9. UI detailFilter, scanner sortOrder & auto-switch settings validation
    const cfgBefore = await (await fetch(`${base}/api/config`)).json();
    assert.equal(cfgBefore.ui.detailFilter, 'all');
    assert.equal(cfgBefore.scanner.autoNextAfterGrade, false);
    assert.equal(cfgBefore.scanner.autoNextDelaySec, 2);
    assert.equal(cfgBefore.scanner.autoNextPauseOnUnresolved, true);

    const cfgSaved = await (
      await fetch(`${base}/api/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ui: { detailFilter: 'attention' },
          scanner: {
            sortOrder: 'mtime-asc',
            autoNextAfterGrade: true,
            autoNextDelaySec: 1.5,
            autoNextPauseOnUnresolved: false,
          },
        }),
      })
    ).json();
    assert.equal(cfgSaved.ui.detailFilter, 'attention');
    assert.equal(cfgSaved.scanner.sortOrder, 'mtime-asc');
    assert.equal(cfgSaved.scanner.autoNextAfterGrade, true);
    assert.equal(cfgSaved.scanner.autoNextDelaySec, 1.5);
    assert.equal(cfgSaved.scanner.autoNextPauseOnUnresolved, false);

    const cfgImmediate = await (
      await fetch(`${base}/api/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scanner: { autoNextDelaySec: 0 } }),
      })
    ).json();
    assert.equal(cfgImmediate.scanner.autoNextDelaySec, 0);

    const badDelayHigh = await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scanner: { autoNextDelaySec: 31 } }),
    });
    assert.equal(badDelayHigh.status, 400);

    const badDelayNeg = await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scanner: { autoNextDelaySec: -1 } }),
    });
    assert.equal(badDelayNeg.status, 400);

    const badDelayEmpty = await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scanner: { autoNextDelaySec: '' } }),
    });
    assert.equal(badDelayEmpty.status, 400);

    const badFilterRes = await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ui: { detailFilter: 'bogus' } }),
    });
    assert.equal(badFilterRes.status, 400);

    const badSortRes = await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scanner: { sortOrder: 'random' } }),
    });
    assert.equal(badSortRes.status, 400);

    // 10. Exam code scan-index persistence, manual override preservation, merged score export (CSV & XLSX), and optional Decision side-classifier
    const tplFront = await (
      await fetch(`${base}/api/templates`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: '限时正面',
          pageSide: 'front',
          questions: [
            { question: '1', maxScore: 4, rubric: '选B', box: { x: 0.1, y: 0.1, w: 0.4, h: 0.2 } },
          ],
        }),
      })
    ).json();
    assert.equal(tplFront.template.pageSide, 'front');

    const tplBack = await (
      await fetch(`${base}/api/templates`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: '限时背面',
          pageSide: 'back',
          questions: [
            {
              question: '11',
              maxScore: 6,
              rubric: '方程',
              box: { x: 0.1, y: 0.1, w: 0.4, h: 0.2 },
            },
          ],
        }),
      })
    ).json();
    assert.equal(tplBack.template.pageSide, 'back');

    await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scanner: {
          frontTemplateId: tplFront.template.id,
          backTemplateId: tplBack.template.id,
          autoMatchMode: 'pair',
        },
      }),
    });

    // Save scan-index with manual code override on scan_001.png and auto code on scan_002.png
    const idxSaved = await (
      await fetch(`${base}/api/folder/index`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          entries: [
            {
              fileName: 'scan_001.png',
              paperCode: '046',
              codeManual: true,
              matchedTemplateId: tplFront.template.id,
              matchedTemplateName: '限时正面',
              matchedSide: 'front',
              sideSource: 'local',
            },
            {
              fileName: 'scan_002.png',
              paperCode: '046',
              matchedTemplateId: tplBack.template.id,
              matchedTemplateName: '限时背面',
              matchedSide: 'back',
              sideSource: 'local',
            },
          ],
        }),
      })
    ).json();
    assert.equal(idxSaved.ok, true);
    assert.equal(idxSaved.entries['scan_001.png'].paperCode, '046');

    // Subsequent auto-scan must NOT overwrite manual codeManual override
    const idxRescan = await (
      await fetch(`${base}/api/folder/index`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          entry: {
            fileName: 'scan_001.png',
            paperCode: '099',
            codeManual: false,
            matchedTemplateId: tplFront.template.id,
            matchedSide: 'front',
            sideSource: 'local',
          },
        }),
      })
    ).json();
    assert.equal(idxRescan.entries['scan_001.png'].paperCode, '046');
    assert.equal(idxRescan.entries['scan_001.png'].codeManual, true);

    // Persist graded records for both sides of paper 046 (including a manual teacher override!)
    await fetch(`${base}/api/folder/records`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        record: {
          fileName: 'scan_001.png',
          paperCode: '046',
          pageSide: 'front',
          templateId: tplFront.template.id,
          templateName: '限时正面',
          questions: [{ id: 'q1', question: '1', maxScore: 4, score: 4, manualScore: null }],
        },
      }),
    });
    await fetch(`${base}/api/folder/records`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        record: {
          fileName: 'scan_002.png',
          paperCode: '046',
          pageSide: 'back',
          templateId: tplBack.template.id,
          templateName: '限时背面',
          questions: [{ id: 'q11', question: '11', maxScore: 6, score: 4, manualScore: 5 }],
        },
      }),
    });

    const batchRecRes = await (
      await fetch(`${base}/api/folder/records`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          records: [
            {
              fileName: 'scan_001.png',
              paperCode: '046',
              pageSide: 'front',
              templateId: tplFront.template.id,
              templateName: '限时正面',
              questions: [{ id: 'q1', question: '1', maxScore: 4, score: 4, manualScore: null }],
            },
            {
              fileName: 'scan_002.png',
              paperCode: '046',
              pageSide: 'back',
              templateId: tplBack.template.id,
              templateName: '限时背面',
              questions: [{ id: 'q11', question: '11', maxScore: 6, score: 4, manualScore: 5 }],
            },
          ],
        }),
      })
    ).json();
    assert.equal(batchRecRes.ok, true);
    assert.equal(batchRecRes.count, 2);

    // Verify merged summary & exports
    const summaryRes = await (await fetch(`${base}/api/export/summary`)).json();
    assert.equal(summaryRes.ok, true);
    assert.equal(summaryRes.report.papers.length, 1);
    assert.equal(summaryRes.report.papers[0].paperCode, '001');
    assert.equal(summaryRes.report.papers[0].completeness, '正反齐全');
    assert.equal(summaryRes.report.papers[0].totalScore, 9);
    assert.equal(summaryRes.report.papers[0].maxTotal, 10);

    const csvRes = await fetch(`${base}/api/export/scores?format=csv`);
    assert.equal(csvRes.status, 200);
    assert.ok(csvRes.headers.get('content-type').includes('text/csv'));
    const csvBuf = Buffer.from(await csvRes.arrayBuffer());
    assert.deepEqual([...csvBuf.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
    const csvText = csvBuf.subarray(3).toString('utf8');
    assert.ok(csvText.startsWith('试卷序号'));
    assert.ok(csvText.includes('001,正反齐全,已完成,9,10,90.0%,4,5,4,5'));

    const xlsxRes = await fetch(`${base}/api/export/scores?format=xlsx`);
    assert.equal(xlsxRes.status, 200);
    assert.ok(
      xlsxRes.headers
        .get('content-type')
        .includes('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'),
    );
    const xlsxBuf = Buffer.from(await xlsxRes.arrayBuffer());
    assert.equal(xlsxBuf.readUInt32LE(0), 0x04034b50);

    // Optional Decision-model low-confidence side-classifier endpoint
    const sideRes = await (
      await fetch(`${base}/api/paper/classify-side`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          image: png,
          candidateTemplateIds: [tplFront.template.id, tplBack.template.id],
        }),
      })
    ).json();
    assert.equal(sideRes.ok, true);
    assert.equal(sideRes.matched, true);
    assert.equal(sideRes.templateId, tplBack.template.id);
    assert.equal(sideRes.side, 'back');
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
    await rm(scanDir, { recursive: true, force: true });
  }
});
