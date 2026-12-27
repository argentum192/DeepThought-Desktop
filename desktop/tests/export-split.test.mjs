import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  buildMergedScoreReport as entryBuildReport,
  exportReportToCsv as entryCsv,
  exportReportToXlsx as entryXlsx,
  normalizePageSide as entryNormalizeSide,
  formatSideLabel as entryFormatLabel,
} from '../lib/score-export.mjs';
import crypto from 'node:crypto';
import * as reportMod from '../lib/export/report.mjs';
import * as csvMod from '../lib/export/csv.mjs';
import * as xlsxMod from '../lib/export/xlsx.mjs';
import { readZipEntriesBuffer } from '../../scripts/lib/zip-codec.mjs';

const GOLDEN = JSON.parse(
  fs.readFileSync(new URL('./fixtures/score-report-golden.json', import.meta.url), 'utf8'),
);

const templates = [
  { id: 'tplF', name: '正面模板 & <A>', pageSide: 'front', questions: [{ id: 'f1', question: '1', maxScore: 4 }, { id: 'f2', question: '2', maxScore: 3 }] },
  { id: 'tplB', name: '背面模板', pageSide: 'back', questions: [{ id: 'b1', question: '1', maxScore: 5 }, { id: 'b2', question: '3', maxScore: 5 }] },
];
const mkQ = (question, maxScore, score, manualScore = null, status = 'done') => ({ id: 'id-' + question, question, maxScore, score, manualScore, status });

function buildInputs() {
  return {
    allUngraded: { files: [{ name: '卷1.jpg' }, { name: '卷2.jpg' }], gradeRecords: {}, templates, frontTemplateId: 'tplF', backTemplateId: 'tplB' },
    onlyBack: { files: [{ name: 'b2.jpg' }], firstSide: 'back', gradeRecords: { 'b2.jpg': { pageSide: 'back', templateId: 'tplB', mtimeMs: 100, questions: [mkQ('1', 5, 3), mkQ('3', 5, 5)] } }, templates, frontTemplateId: 'tplF', backTemplateId: 'tplB' },
    collisionAcrossSidesAndPendingAndManualZero: {
      files: [{ name: '卷10.jpg', mtimeMs: 10 }, { name: '卷2.jpg', mtimeMs: 10 }, { name: '卷1.jpg', mtimeMs: 10 }, { name: '卷20.jpg', mtimeMs: 10 }, { name: '过期卷.jpg', mtimeMs: 200 }],
      firstSide: 'front',
      gradeRecords: {
        '卷1.jpg': { mtimeMs: 10, pageSide: 'front', templateId: 'tplF', templateName: '正面模板', updatedAt: '2026-12-01T00:00:00.000Z', questions: [mkQ('1', 4, 3, 0), mkQ('2', 3, 2.5)] },
        '卷2.jpg': { mtimeMs: 10, pageSide: 'back', templateId: 'tplB', templateName: '背面模板', questions: [mkQ('1', 5, null, null, 'needs_review'), mkQ('3', 5, 4.5)] },
        '卷10.jpg': { mtimeMs: 10, pageSide: 'front', templateId: 'tplF', questions: [mkQ('1', 4, 4)] },
        '卷20.jpg': { mtimeMs: 10, pageSide: 'back', templateId: 'missing-tpl', templateName: '', questions: [] },
        '过期卷.jpg': { mtimeMs: 99, pageSide: 'front', templateId: 'tplF', questions: [mkQ('1', 4, 4), mkQ('2', 3, 3)] },
      },
      templates, frontTemplateId: 'tplF', backTemplateId: 'tplB',
    },
    missingTemplateAndLegacyCodeIgnored: {
      files: [{ name: 'x.jpg', paperCode: '046' }, { name: 'y.jpg', paperCode: '046' }, { name: 'z.jpg' }],
      gradeRecords: { 'x.jpg': { questions: [mkQ('9', 2, 1)] } },
      templates, frontTemplateId: '', backTemplateId: '',
    },
    legacyCodeFromScanIndexIgnored: {
      files: [{ name: 'a.jpg' }, { name: 'b.jpg' }], firstSide: 'back',
      gradeRecords: {}, scanIndex: { 'a.jpg': { paperCode: '046', matchedSide: 'back' } },
      templates, frontTemplateId: 'tplF', backTemplateId: 'tplB',
    },
  };
}

test('C06 report golden snapshot: report objects match deep-equal across 5 synthetic scenarios', () => {
  const inputs = buildInputs();
  assert.deepEqual(Object.keys(inputs), Object.keys(GOLDEN));
  for (const [name, input] of Object.entries(inputs)) {
    if (name === 'collisionAcrossSidesAndPendingAndManualZero') {
      // 过期卷 sorts before 卷1, shifting the stored front/back labels.
      assert.throws(() => entryBuildReport(input), { code: 'PAIRING_CHANGED' });
      input.allowPairingChange = true;
    }
    const fromEntry = entryBuildReport(input);
    const fromReportMod = reportMod.buildMergedScoreReport(input);
    for (const paper of fromEntry.papers) {
      for (const column of fromEntry.columns) {
        const cell = paper.questionScores[column.key];
        if (cell) assert.equal(cell.maxScore, column.maxScore, 'historical scores must match the column scale');
      }
    }
    assert.equal(typeof fromEntry.generatedAt, 'string');
    assert.ok(!Number.isNaN(Date.parse(fromEntry.generatedAt)));
    fromEntry.generatedAt = '<ISO_TIMESTAMP>';
    fromReportMod.generatedAt = '<ISO_TIMESTAMP>';
    assert.deepEqual(fromEntry, GOLDEN[name], `${name} via score-export entry`);
    assert.deepEqual(fromReportMod, GOLDEN[name], `${name} via lib/export/report.mjs`);
  }
});

test('C06 named export forwarding identity: score-export re-exports exact module bindings and side-classifier dependency preserved', async () => {
  assert.equal(entryBuildReport, reportMod.buildMergedScoreReport);
  assert.equal(entryNormalizeSide, reportMod.normalizePageSide);
  assert.equal(entryFormatLabel, reportMod.formatSideLabel);

  const sideClassifierSrc = fs.readFileSync(new URL('../lib/side-classifier.mjs', import.meta.url), 'utf8');
  assert.ok(sideClassifierSrc.includes("import { normalizePageSide } from './score-export.mjs'"));
  assert.equal(entryNormalizeSide('背面'), 'back');
  assert.equal(entryNormalizeSide('正面'), 'front');

  assert.equal(entryCsv, csvMod.exportReportToCsv);
  assert.equal(entryXlsx, xlsxMod.exportReportToXlsx);
});

const CODEC_HASHES = JSON.parse(
  fs.readFileSync(new URL('./fixtures/score-export-codec-hashes.json', import.meta.url), 'utf8'),
);

function specialCodecReport() {
  const tpls = [
    { id: 'tplF', name: '正<A>&"引号"', pageSide: 'front', questions: [{ id: 'q1', question: '1', maxScore: 4 }, { id: 'q2', question: '2', maxScore: 3 }] },
    { id: 'tplB', name: "背'单引号'", pageSide: 'back', questions: [{ id: 'q11', question: '1', maxScore: 6 }, { id: 'q12', question: '3', maxScore: 6 }] },
  ];
  return entryBuildReport({
    files: [{ name: 'a&"<1>.jpg' }, { name: 'b,含逗号.jpg' }, { name: 'c\n换行.jpg' }, { name: 'd.jpg' }],
    gradeRecords: {
      'a&"<1>.jpg': { templateId: 'tplF', templateName: '正<A>&"引号"', questions: [{ question: '1', maxScore: 4, score: 3, manualScore: 0, status: 'zero' }, { question: '2', maxScore: 3, score: null }] },
      'c\n换行.jpg': { questions: [{ question: '1', maxScore: 4, score: 4 }] },
      'd.jpg': { questions: [{ question: '1', maxScore: 6, score: 6 }] },
      'b,含逗号.jpg': { templateId: 'tplB', templateName: "背'单引号'", questions: [{ question: '1', maxScore: 6, score: 5 }, { question: '3', maxScore: 6, score: 6 }] },
    },
    templates: tpls, frontTemplateId: 'tplF', backTemplateId: 'tplB',
  });
}

test('C06 CSV codec: stable SHA-256, BOM, CRLF, quotes, escaping and exact column order', () => {
  const rep = specialCodecReport();
  const csv = entryCsv(rep);
  assert.ok(csv.includes('平均分,已完成 1 份,,10,,100.0%'));
  const buf = Buffer.from(csv, 'utf8');
  assert.equal(crypto.createHash('sha256').update(buf).digest('hex'), CODEC_HASHES.csvSha256);
  assert.equal(buf[0], 0xef, 'starts with EF');
  assert.deepEqual([...buf.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.equal(csv.startsWith('\uFEFF试卷序号,页面完整性,评阅状态,总分,满分,得分率,正面得分,背面得分,正-1 (4分),2 (3分),背-1 (6分),3 (6分),待核题号,正面文件,背面文件\r\n'), true);
  assert.equal(csv.endsWith('\r\n'), true);
  assert.ok(csv.includes('"a&""<1>.jpg"'), 'quote in file name doubled inside quoted CSV cell');
  assert.ok(csv.includes('待核'), 'null score rendered as 待核 in per-question cell');
  assert.ok(csv.includes('平均分,已完成'));

  // Current report sets isPairedMode=true, so hasFrontBackSplit stays true and headers keep 正面/背面 columns.
  const unpaired = entryBuildReport({ files: [{ name: 'only.jpg' }], gradeRecords: {}, templates: [] });
  assert.equal(unpaired.hasFrontBackSplit, true);
  const csvNoCols = entryCsv(unpaired);
  assert.equal(csvNoCols.split('\r\n')[0], '\uFEFF试卷序号,页面完整性,评阅状态,总分,满分,得分率,正面得分,背面得分,待核题号,正面文件,背面文件');
});

test('C06 XLSX codec: stable SHA-256 and full OOXML content checks (2 sheets, headers, numeric cells, leading zeros, escaping)', () => {
  const rep = specialCodecReport();
  const xlsx = entryXlsx(rep);
  assert.equal(xlsx.length, CODEC_HASHES.xlsxBytes);
  assert.equal(crypto.createHash('sha256').update(xlsx).digest('hex'), CODEC_HASHES.xlsxSha256);

  // Independent ZIP central-directory reader from scripts/lib/zip-codec.mjs (checks CRC32).
  const entries = new Map(readZipEntriesBuffer(xlsx).map((e) => [e.name, e.data.toString('utf8')]));
  assert.deepEqual([...entries.keys()].sort(), [
    '[Content_Types].xml',
    '_rels/.rels',
    'xl/_rels/workbook.xml.rels',
    'xl/styles.xml',
    'xl/workbook.xml',
    'xl/worksheets/sheet1.xml',
    'xl/worksheets/sheet2.xml',
  ]);

  const wb = entries.get('xl/workbook.xml');
  assert.match(wb, /<sheet name="成绩汇总" sheetId="1" r:id="rId1"\/>/);
  assert.match(wb, /<sheet name="逐页明细" sheetId="2" r:id="rId2"\/>/);

  const s1 = entries.get('xl/worksheets/sheet1.xml');
  assert.ok(s1.includes('<t>已完成 1 份</t>'));
  for (const h of ['试卷序号', '页面完整性', '评阅状态', '总分', '满分', '得分率', '正面得分', '背面得分', '待核题号', '正面文件', '背面文件']) {
    assert.ok(s1.includes(`<t>${h}</t>`), `sheet1 header contains ${h}`);
  }
  // Leading zero code stored as inline string, never numeric.
  assert.ok(s1.includes('<c r="A2" t="inlineStr" s="0"><is><t>001</t></is></c>'));
  assert.ok(s1.includes('<c r="A3" t="inlineStr" s="0"><is><t>002</t></is></c>'));
  // Numeric cells have <v> without inlineStr type.
  assert.match(s1, /<c r="D2" s="0"><v>11<\/v><\/c>/);
  assert.match(s1, /<c r="E2" s="0"><v>19<\/v><\/c>/);
  assert.ok(s1.includes('<t>2</t>') && s1.includes('班级平均分'));
  assert.ok(s1.includes('<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>'));

  const s2 = entries.get('xl/worksheets/sheet2.xml');
  for (const h of ['文件名', '试卷序号', '扫描页序', '正反面', '套用模板', '本页得分', '本页满分', '待核题数', '人工改分题数', '配对依据']) {
    assert.ok(s2.includes(`<t>${h}</t>`), `sheet2 header contains ${h}`);
  }
  // XML special characters escaped (&, <, >, ") and filenames preserved without raw tags.
  assert.ok(s2.includes('a&amp;&quot;&lt;1&gt;.jpg'));
  assert.ok(s2.includes('正&lt;A&gt;&amp;&quot;引号&quot;'));
  assert.ok(s2.includes('背&apos;单引号&apos;'));
  assert.ok(!s2.includes('正<A>'), 'no unescaped angle brackets from model/template strings');
  assert.ok(s2.includes('<t>扫描顺序</t>'));
});

test('C06 architecture: score-export.mjs is pure named-export forwarding with zero logic and no cycles', () => {
  const entrySrc = fs.readFileSync(new URL('../lib/score-export.mjs', import.meta.url), 'utf8');
  assert.ok(entrySrc.split('\n').length <= 12);
  assert.doesNotMatch(entrySrc, /\bfunction\b|\bconst\b|\bimport\b|Buffer|zlib/);

  for (const rel of ['../lib/export/report.mjs', '../lib/export/csv.mjs', '../lib/export/xlsx.mjs']) {
    const src = fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /from\s+['"][^'"]*score-export\.mjs['"]/);
  }
  const reportSrc = fs.readFileSync(new URL('../lib/export/report.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(reportSrc, /from\s+['"][^'"]*\/(csv|xlsx)\.mjs['"]/);
  assert.equal(typeof entryXlsx, 'function');
});
