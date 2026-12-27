function escapeCsvCell(val) {
  let s = val === null || val === undefined ? '' : String(val);
  if (typeof val === 'string' && /^\s*[=+@-]/.test(s)) s = "'" + s;
  if (/[",\r\n]/.test(s)) {
    return `"${s.replaceAll('"', '""')}"`;
  }
  return s;
}

export function exportReportToCsv(report) {
  const headers = [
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

  const rows = [headers];

  for (const p of report.papers) {
    const row = [
      p.paperCode || p.displayCode,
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
    ];
    rows.push(row);
  }

  // Summary statistics footer rows
  if (report.stats.fullGradedPapers > 0) {
    rows.push([]);
    rows.push([
      '平均分',
      `已完成 ${report.stats.fullGradedPapers} 份`,
      '',
      report.stats.avgTotal ?? '',
      '',
      Number.isFinite(report.stats.avgRate) ? `${report.stats.avgRate.toFixed(1)}%` : '',
      ...(report.hasFrontBackSplit ? ['', ''] : []),
      ...report.columns.map((c) => report.stats.questionAverages[c.key]?.avg ?? ''),
      '',
      ...(report.hasFrontBackSplit ? ['', ''] : ['']),
    ]);
    rows.push([
      '最高分 / 最低分',
      '',
      '',
      report.stats.maxEarned ?? '',
      report.stats.minEarned ?? '',
      '',
    ]);
  }

  const csvBody = rows.map((r) => r.map(escapeCsvCell).join(',')).join('\r\n') + '\r\n';
  return '\uFEFF' + csvBody;
}
