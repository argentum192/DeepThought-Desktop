// Compatibility forwarding entry point for merged score reports and encoders.
export {
  normalizePageSide,
  formatSideLabel,
  buildMergedScoreReport,
} from './export/report.mjs';
export { exportReportToCsv } from './export/csv.mjs';
export { exportReportToXlsx } from './export/xlsx.mjs';
