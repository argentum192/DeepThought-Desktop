import zlib from 'node:zlib';

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const rawBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8');
    const compressed = zlib.deflateRawSync(rawBuf, { level: 6 });
    const crc = crc32(rawBuf);

    // Local file header (30 bytes + name)
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    local.writeUInt16LE(8, 8); // Deflate
    local.writeUInt16LE(0, 10); // mod time
    local.writeUInt16LE(0x5421, 12); // mod date
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    localParts.push(local, compressed);

    // Central directory header (46 bytes + name)
    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8); // UTF-8
    central.writeUInt16LE(8, 10); // Deflate
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x5421, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(rawBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centralParts.push(central);

    offset += local.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function xmlEscape(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function colIndexToLetters(idx) {
  let n = idx + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function buildWorksheetXml(rows, { colWidths = [], freezeTopRow = true } = {}) {
  const colsXml = colWidths.length
    ? `<cols>${colWidths
        .map(
          (w, i) =>
            `<col min="${i + 1}" max="${i + 1}" width="${Math.max(8, Math.min(48, w))}" customWidth="1"/>`,
        )
        .join('')}</cols>`
    : '';

  const rowXmls = rows.map((row, rIdx) => {
    const rNum = rIdx + 1;
    const cellsXml = row.cells
      .map((cell, cIdx) => {
        if (cell === null || cell === undefined || cell === '') return '';
        const ref = `${colIndexToLetters(cIdx)}${rNum}`;
        const styleAttr = Number.isInteger(row.style) ? ` s="${row.style}"` : '';
        if (typeof cell === 'number' && Number.isFinite(cell)) {
          return `<c r="${ref}"${styleAttr}><v>${cell}</v></c>`;
        }
        return `<c r="${ref}" t="inlineStr"${styleAttr}><is><t>${xmlEscape(cell)}</t></is></c>`;
      })
      .filter(Boolean)
      .join('');
    return `<row r="${rNum}">${cellsXml}</row>`;
  });

  const sheetViews = freezeTopRow
    ? `<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>`
    : `<sheetViews><sheetView workbookViewId="0"/></sheetViews>`;

  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    sheetViews +
    colsXml +
    `<sheetData>${rowXmls.join('')}</sheetData>` +
    `</worksheet>`
  );
}

/**
 * Generate a native Excel (.xlsx) Buffer containing:
 *   Sheet 1: 成绩汇总 (Merged by 3-digit Exam ID 001-999 with Total + Per-Question Scores + Class Averages)
 *   Sheet 2: 逐页明细 (Per-scanned-image traceability with code, side, matched template & score)
 */
export function exportReportToXlsx(report) {
  // ---- Sheet 1: Merged by Paper Code ----
  const s1Headers = [
    '试卷序号',
    '页面完整性',
    '评阅状态',
    '总分',
    '满分',
    '得分率',
    ...(report.hasFrontBackSplit ? ['正面得分', '背面得分'] : []),
    ...report.columns.map((c) => c.header),
    '待核题号',
    ...(report.hasFrontBackSplit ? ['正面文件', '背面文件'] : ['扫描文件']),
  ];

  const s1Rows = [{ style: 1, cells: s1Headers }];
  for (const p of report.papers) {
    s1Rows.push({
      style: 0,
      cells: [
        p.paperCode || p.displayCode, // Stored as inlineStr so leading zeros ("001") are preserved natively!
        p.completeness,
        p.gradingStatus,
        Number.isFinite(p.totalScore) ? p.totalScore : '',
        p.maxTotal > 0 ? p.maxTotal : '',
        Number.isFinite(p.scoreRate) ? `${p.scoreRate.toFixed(1)}%` : '',
        ...(report.hasFrontBackSplit
          ? [
              Number.isFinite(p.frontScore) ? p.frontScore : '',
              Number.isFinite(p.backScore) ? p.backScore : '',
            ]
          : []),
        ...report.columns.map((c) => {
          const cell = p.questionScores[c.key];
          if (!cell) return '';
          return Number.isFinite(cell.score) ? cell.score : '待核';
        }),
        p.unresolvedQuestions.join('、'),
        ...(report.hasFrontBackSplit
          ? [p.frontFile, p.backFile]
          : [p.frontFile || p.backFile || p.otherFiles.join('; ')]),
      ],
    });
  }

  if (report.stats.fullGradedPapers > 0) {
    s1Rows.push({ style: 0, cells: [] });
    s1Rows.push({
      style: 2,
      cells: [
        '班级平均分',
        `已完成 ${report.stats.fullGradedPapers} 份`,
        '',
        report.stats.avgTotal ?? '',
        '',
        Number.isFinite(report.stats.avgRate) ? `${report.stats.avgRate.toFixed(1)}%` : '',
        ...(report.hasFrontBackSplit ? ['', ''] : []),
        ...report.columns.map((c) => report.stats.questionAverages[c.key]?.avg ?? ''),
        '',
        ...(report.hasFrontBackSplit ? ['', ''] : ['']),
      ],
    });
    s1Rows.push({
      style: 2,
      cells: [
        '最高分 / 最低分',
        '',
        '',
        report.stats.maxEarned ?? '',
        report.stats.minEarned ?? '',
      ],
    });
  }

  const s1Widths = [
    14,
    14,
    12,
    10,
    10,
    11,
    ...(report.hasFrontBackSplit ? [11, 11] : []),
    ...report.columns.map((c) => Math.max(10, c.header.length + 3)),
    18,
    ...(report.hasFrontBackSplit ? [22, 22] : [24]),
  ];

  // ---- Sheet 2: Per-Page Details ----
  const s2Headers = [
    '文件名',
    '试卷序号',
    '扫描页序',
    '正反面',
    '套用模板',
    '本页得分',
    '本页满分',
    '待核题数',
    '人工改分题数',
    '配对依据',
  ];
  const s2Rows = [{ style: 1, cells: s2Headers }];
  for (const p of report.pages) {
    s2Rows.push({
      style: 0,
      cells: [
        p.fileName,
        p.paperCode || '',
        s2Rows.length,
        p.sideLabel,
        p.templateName || '',
        Number.isFinite(p.earned) ? p.earned : '',
        p.maxTotal > 0 ? p.maxTotal : '',
        p.graded ? p.unresolved : '',
        p.graded ? p.manualCount : '',
        '扫描顺序',
      ],
    });
  }
  const s2Widths = [24, 13, 14, 10, 22, 11, 11, 10, 13, 15];

  const stylesXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<fonts count="2">` +
    `<font><sz val="11"/><name val="Microsoft YaHei"/></font>` +
    `<font><b/><sz val="11"/><name val="Microsoft YaHei"/></font>` +
    `</fonts>` +
    `<fills count="4">` +
    `<fill><patternFill patternType="none"/></fill>` +
    `<fill><patternFill patternType="gray125"/></fill>` +
    `<fill><patternFill patternType="solid"><fgColor rgb="FFE9F2EC"/></patternFill></fill>` +
    `<fill><patternFill patternType="solid"><fgColor rgb="FFF7F9F6"/></patternFill></fill>` +
    `</fills>` +
    `<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>` +
    `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
    `<cellXfs count="3">` +
    `<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>` +
    `<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>` +
    `<xf numFmtId="0" fontId="1" fillId="3" borderId="0" xfId="0" applyFont="1" applyFill="1"/>` +
    `</cellXfs>` +
    `</styleSheet>`;

  const contentTypesXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
    `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
    `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>` +
    `<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>` +
    `</Types>`;

  const rootRelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
    `</Relationships>`;

  const workbookXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<sheets>` +
    `<sheet name="成绩汇总" sheetId="1" r:id="rId1"/>` +
    `<sheet name="逐页明细" sheetId="2" r:id="rId2"/>` +
    `</sheets>` +
    `</workbook>`;

  const workbookRelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>` +
    `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>` +
    `<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
    `</Relationships>`;

  return buildZipBuffer([
    { name: '[Content_Types].xml', data: contentTypesXml },
    { name: '_rels/.rels', data: rootRelsXml },
    { name: 'xl/workbook.xml', data: workbookXml },
    { name: 'xl/_rels/workbook.xml.rels', data: workbookRelsXml },
    { name: 'xl/styles.xml', data: stylesXml },
    { name: 'xl/worksheets/sheet1.xml', data: buildWorksheetXml(s1Rows, { colWidths: s1Widths }) },
    { name: 'xl/worksheets/sheet2.xml', data: buildWorksheetXml(s2Rows, { colWidths: s2Widths }) },
  ]);
}
