import { createHash } from 'node:crypto';
import { sameFolder } from '../../paths.mjs';
import { listScannedFolder } from '../../folder-service.mjs';
import {
  buildMergedScoreReport,
  exportReportToCsv,
  exportReportToXlsx,
} from '../../score-export.mjs';
import { readJsonBody, sendJson } from '../io.mjs';

export function registerExportRoutes(router, { store }) {
  const handleExport = async (req, res, url, pathname) => {
    const config = await store.loadConfig();
    const templates = await store.loadTemplates();
    const requestedKey = (url.searchParams.get('folderKey') || '').trim();
    const folderPath = config.scanner?.folderPath || '';
    const folderKey = requestedKey || folderPath || '__local__';

    let files = [];
    let folderName = '试卷成绩';
    if (folderKey !== '__local__') {
      if (!folderPath || !sameFolder(folderKey, folderPath)) {
        return sendJson(res, 409, { error: '扫描目录已切换，请刷新列表' });
      }
      const listing = await listScannedFolder(folderPath);
      files = listing.files;
      folderName = listing.folderName || '试卷成绩';
    }

    const gradeRecords = await store.loadGradeRecords(folderKey);
    if (folderKey === '__local__') {
      const body = req.method === 'POST' ? await readJsonBody(req) : {};
      files = Array.isArray(body.files) ? body.files : Object.keys(gradeRecords).map((name) => ({ name }));
    }
    const input = {
      files,
      firstSide: config.scanner?.firstSide,
      gradeRecords,
      templates,
      frontTemplateId: config.scanner?.frontTemplateId || '',
      backTemplateId: config.scanner?.backTemplateId || '',
    };
    let report;
    try {
      report = buildMergedScoreReport(input);
    } catch (err) {
      if (err.code !== 'PAIRING_CHANGED') throw err;
      // Only acknowledge the exact queue and conflicts shown to the teacher.
      const signature = createHash('sha256')
        .update(JSON.stringify([folderKey, input.firstSide, files.map(f => [f.name, f.mtimeMs]), err.changes]))
        .digest('hex');
      if (req.headers['x-confirm-pairing'] !== signature) {
        return sendJson(res, 409, {
          code: err.code,
          error: err.message,
          changes: err.changes,
          signature,
        });
      }
      report = buildMergedScoreReport({ ...input, allowPairingChange: true });
    }

    if (pathname === '/api/export/summary') {
      return sendJson(res, 200, { ok: true, folderKey, folderName, report });
    }

    const format = (url.searchParams.get('format') || 'xlsx').toLowerCase();
    const stamp = new Date().toISOString().slice(0, 10);
    const safeBase = `${folderName}-成绩单-${stamp}`.replace(/[\\/:*?"<>|]/g, '_');

    if (format === 'csv') {
      const csv = exportReportToCsv(report);
      const bytes = Buffer.from(csv, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="scores-${stamp}.csv"; filename*=UTF-8''${encodeURIComponent(safeBase + '.csv')}`,
        'Content-Length': String(bytes.length),
        'Cache-Control': 'no-store',
      });
      return res.end(bytes);
    }

    const xlsxBytes = exportReportToXlsx(report);
    res.writeHead(200, {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="scores-${stamp}.xlsx"; filename*=UTF-8''${encodeURIComponent(safeBase + '.xlsx')}`,
      'Content-Length': String(xlsxBytes.length),
      'Cache-Control': 'no-store',
    });
    return res.end(xlsxBytes);
  };

  for (const method of ['GET', 'POST']) {
    router.on(method, '/api/export/summary', (req, res, url) => handleExport(req, res, url, url.pathname));
    router.on(method, '/api/export/scores', (req, res, url) => handleExport(req, res, url, url.pathname));
  }
}
