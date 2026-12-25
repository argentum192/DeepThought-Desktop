import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import {
  buildMergedScoreReport,
  exportReportToCsv,
  exportReportToXlsx,
} from '../lib/score-export.mjs';

function unzipEntries(buf) {
  const entries = new Map();
  let off = 0;
  while (off + 30 <= buf.length && buf.readUInt32LE(off) === 0x04034b50) {
    const compMethod = buf.readUInt16LE(off + 8);
    const compSize = buf.readUInt32LE(off + 18);
    const nameLen = buf.readUInt16LE(off + 26);
    const extraLen = buf.readUInt16LE(off + 28);
    const name = buf.subarray(off + 30, off + 30 + nameLen).toString('utf8');
    const dataStart = off + 30 + nameLen + extraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);
    const data = compMethod === 8 ? zlib.inflateRawSync(raw) : raw;
    entries.set(name, data.toString('utf8'));
    off = dataStart + compSize;
  }
  return entries;
}

const templates = [
  {
    id: 'tpl-front',
    name: '限时作业正面',
    pageSide: 'front',
    questions: [
      { id: 'q1', question: '1', maxScore: 4 },
      { id: 'q2', question: '2', maxScore: 4 },
    ],
  },
  {
    id: 'tpl-back',
    name: '限时作业背面',
    pageSide: 'back',
    questions: [
      { id: 'q11', question: '11(1)', maxScore: 6 },
      { id: 'q12', question: '11(2)', maxScore: 6 },
    ],
  },
];

test('buildMergedScoreReport pairs Front + Back by scan order despite legacy codes, honors manual overrides, and computes class stats', () => {
  const files = [
    { name: 'scan_001.jpg' }, // 046 back
    { name: 'scan_002.jpg' }, // 046 front
    { name: 'scan_003.jpg' }, // 001 back
    { name: 'scan_004.jpg' }, // 001 front
    { name: 'scan_005.jpg' }, // odd trailing back
  ];

  const scanIndex = {
    'scan_001.jpg': {
      paperCode: '046',
      matchedSide: 'back',
      matchedTemplateId: 'tpl-back',
      matchedTemplateName: '限时作业背面',
      sideSource: 'local',
    },
    'scan_002.jpg': {
      paperCode: '046',
      matchedSide: 'front',
      matchedTemplateId: 'tpl-front',
      matchedTemplateName: '限时作业正面',
      sideSource: 'local',
    },
    'scan_003.jpg': {
      paperCode: '001',
      matchedSide: 'back',
      matchedTemplateId: 'tpl-back',
      matchedTemplateName: '限时作业背面',
      sideSource: 'local',
    },
    'scan_004.jpg': {
      paperCode: '001',
      matchedSide: 'front',
      matchedTemplateId: 'tpl-front',
      matchedTemplateName: '限时作业正面',
      sideSource: 'local',
    },
    'scan_005.jpg': {
      paperCode: '047',
      matchedSide: 'front',
      matchedTemplateId: 'tpl-front',
      matchedTemplateName: '限时作业正面',
      sideSource: 'local',
    },
    'scan_006.jpg': {
      paperCode: '',
      codeNeedsReview: true,
      matchedSide: 'back',
      matchedTemplateId: 'tpl-back',
      sideSource: 'local',
    },
  };

  const gradeRecords = {
    'scan_001.jpg': {
      fileName: 'scan_001.jpg',
      paperCode: '046',
      pageSide: 'back',
      templateId: 'tpl-back',
      templateName: '限时作业背面',
      questions: [
        { id: 'q11', question: '11(1)', maxScore: 6, score: 4, manualScore: 5 }, // teacher overrode 4 -> 5!
        { id: 'q12', question: '11(2)', maxScore: 6, score: 6, manualScore: null },
      ],
    },
    'scan_002.jpg': {
      fileName: 'scan_002.jpg',
      paperCode: '046',
      pageSide: 'front',
      templateId: 'tpl-front',
      templateName: '限时作业正面',
      questions: [
        { id: 'q1', question: '1', maxScore: 4, score: 4, manualScore: null },
        { id: 'q2', question: '2', maxScore: 4, score: 0, manualScore: null },
      ],
    },
    'scan_003.jpg': {
      fileName: 'scan_003.jpg',
      paperCode: '001',
      pageSide: 'back',
      templateId: 'tpl-back',
      templateName: '限时作业背面',
      questions: [
        { id: 'q11', question: '11(1)', maxScore: 6, score: null, manualScore: null }, // unresolved
        { id: 'q12', question: '11(2)', maxScore: 6, score: 6, manualScore: null },
      ],
    },
    'scan_004.jpg': {
      fileName: 'scan_004.jpg',
      paperCode: '001',
      pageSide: 'front',
      templateId: 'tpl-front',
      templateName: '限时作业正面',
      questions: [
        { id: 'q1', question: '1', maxScore: 4, score: 4, manualScore: null },
        { id: 'q2', question: '2', maxScore: 4, score: 4, manualScore: null },
      ],
    },
  };

  const report = buildMergedScoreReport({
    files,
    scanIndex,
    firstSide: 'back',
    gradeRecords,
    templates,
    frontTemplateId: 'tpl-front',
    backTemplateId: 'tpl-back',
  });

  // Old codes cannot reorder pages or pull a deleted scan back into the queue.
  assert.deepEqual(
    report.papers.map((p) => p.paperCode),
    ['001', '002', '003'],
  );

  // Columns ordered Front first (1, 2) then Back (11(1), 11(2))
  assert.deepEqual(
    report.columns.map((c) => c.label),
    ['1', '2', '11(1)', '11(2)'],
  );

  // First pair: Front (4+0=4) + Back (5 manual + 6=11) = 15 / 20 (75.0%)
  const first = report.papers.find((p) => p.paperCode === '001');
  assert.equal(first.completeness, '正反齐全');
  assert.equal(first.gradingStatus, '已完成');
  assert.equal(first.frontScore, 4);
  assert.equal(first.backScore, 11);
  assert.equal(first.totalScore, 15);
  assert.equal(first.maxTotal, 20);
  assert.equal(first.scoreRate, 75);
  assert.equal(first.questionScores['back:11(1)'].manual, true);

  // Second pair: Front 8 + Back 6 (1 unresolved) = 14 / 20
  const second = report.papers.find((p) => p.paperCode === '002');
  assert.equal(second.completeness, '正反齐全');
  assert.equal(second.gradingStatus, '待核(1题)');
  assert.deepEqual(second.unresolvedQuestions, ['11(1)']);
  assert.equal(second.totalScore, 14);

  // Last pair: missing front
  const last = report.papers.find((p) => p.paperCode === '003');
  assert.equal(last.completeness, '仅背面(缺正)');
  assert.equal(last.gradingStatus, '未评');

  // Stats
  assert.equal(report.stats.totalPapers, 3);
  assert.equal(report.stats.completePapers, 2);
  assert.equal(report.stats.gradedPapers, 2);
  assert.equal(report.stats.unrecognizedCount, 0);
  assert.equal(report.stats.avgTotal, 14.5);
  assert.equal(report.stats.maxEarned, 15);
  assert.equal(report.stats.minEarned, 14);
});

test('exportReportToCsv and exportReportToXlsx emit valid Excel-ready files preserving leading zeros and scores', () => {
  const report = buildMergedScoreReport({
    files: [{ name: 'a.jpg' }, { name: 'b.jpg' }],
    scanIndex: {
      'a.jpg': {
        paperCode: '007',
        matchedSide: 'front',
        matchedTemplateId: 'tpl-front',
        sideSource: 'local',
      },
      'b.jpg': {
        paperCode: '007',
        matchedSide: 'back',
        matchedTemplateId: 'tpl-back',
        sideSource: 'local',
      },
    },
    gradeRecords: {
      'a.jpg': {
        fileName: 'a.jpg',
        paperCode: '007',
        pageSide: 'front',
        templateId: 'tpl-front',
        templateName: '限时作业正面',
        questions: [
          { id: 'q1', question: '1', maxScore: 4, score: 4, manualScore: null },
          { id: 'q2', question: '2', maxScore: 4, score: 4, manualScore: null },
        ],
      },
      'b.jpg': {
        fileName: 'b.jpg',
        paperCode: '007',
        pageSide: 'back',
        templateId: 'tpl-back',
        templateName: '限时作业背面',
        questions: [
          { id: 'q11', question: '11(1)', maxScore: 6, score: 5, manualScore: null },
          { id: 'q12', question: '11(2)', maxScore: 6, score: 6, manualScore: null },
        ],
      },
    },
    templates,
    frontTemplateId: 'tpl-front',
    backTemplateId: 'tpl-back',
  });

  // CSV check
  const csv = exportReportToCsv(report);
  assert.ok(csv.startsWith('\uFEFF试卷序号,'));
  assert.ok(csv.includes('001,正反齐全,已完成,19,20,95.0%,8,11,4,4,5,6,,a.jpg,b.jpg'));
  assert.ok(csv.includes('平均分,已评 1 份,,19'));

  // Native XLSX OOXML zip check
  const xlsxBuf = exportReportToXlsx(report);
  assert.equal(xlsxBuf.readUInt32LE(0), 0x04034b50, 'valid ZIP local header signature');
  const entries = unzipEntries(xlsxBuf);
  assert.ok(entries.has('[Content_Types].xml'));
  assert.ok(entries.has('xl/workbook.xml'));
  assert.ok(entries.has('xl/styles.xml'));
  assert.ok(entries.has('xl/worksheets/sheet1.xml'));
  assert.ok(entries.has('xl/worksheets/sheet2.xml'));

  const s1 = entries.get('xl/worksheets/sheet1.xml');
  // Leading zero preserved as inline string cell!
  assert.ok(s1.includes('<c r="A2" t="inlineStr" s="0"><is><t>001</t></is></c>'));
  // Merged total score stored as real numeric cell
  assert.ok(s1.includes('<c r="D2" s="0"><v>19</v></c>'));
  // Per-question scores included
  assert.ok(s1.includes('11(1) (6分)'));
  assert.ok(s1.includes('<v>5</v>'));
  assert.ok(s1.includes('班级平均分'));

  const s2 = entries.get('xl/worksheets/sheet2.xml');
  assert.ok(s2.includes('<t>a.jpg</t>'));
  assert.ok(s2.includes('<t>b.jpg</t>'));
  assert.ok(s2.includes('<t>扫描顺序</t>'));
});
