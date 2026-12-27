import { readJsonBody, sendJson } from '../io.mjs';
import { gradeRecordVersion } from '../../store/grade-records.mjs';

function recordVersions(records) {
  return Object.fromEntries(Object.entries(records).map(([name, record]) => [name, gradeRecordVersion(record)]));
}

export function registerRecordsRoutes(router, { store }) {
  router.on('GET', '/api/folder/index', async (req, res, url) => {
    const config = await store.loadConfig();
    const folderKey = (
      url.searchParams.get('folderKey') ||
      config.scanner?.folderPath ||
      '__local__'
    ).trim();
    const entries = await store.loadScanIndex(folderKey);
    return sendJson(res, 200, { ok: true, folderKey, entries });
  });

  router.on('POST', '/api/folder/index', async (req, res) => {
    const body = await readJsonBody(req);
    const config = await store.loadConfig();
    const folderKey = String(body.folderKey || config.scanner?.folderPath || '__local__').trim();
    const entriesList = Array.isArray(body.entries)
      ? body.entries
      : body.entry
        ? [body.entry]
        : [];
    const entries = await store.upsertScanIndexEntries(folderKey, entriesList, {
      preserveManual: body.preserveManual !== false,
    });
    // Keep persisted grade records in sync when paperCode / side / template is corrected
    for (const item of entriesList) {
      const fn = String(item?.fileName || item?.name || '').trim();
      if (!fn) continue;
      if (item.codeManual || item.sideManual || item.syncRecord === true) {
        await store
          .patchGradeRecordMeta(folderKey, fn, {
            ...(item.paperCode !== undefined ? { paperCode: item.paperCode } : {}),
            ...(item.matchedSide !== undefined ? { pageSide: item.matchedSide } : {}),
            ...(item.matchedTemplateId !== undefined
              ? { templateId: item.matchedTemplateId }
              : {}),
            ...(item.matchedTemplateName !== undefined
              ? { templateName: item.matchedTemplateName }
              : {}),
          })
          .catch(() => {});
      }
    }
    return sendJson(res, 200, { ok: true, folderKey, entries });
  });

  router.on('GET', '/api/folder/records', async (req, res, url) => {
    const config = await store.loadConfig();
    const folderKey = (
      url.searchParams.get('folderKey') ||
      config.scanner?.folderPath ||
      '__local__'
    ).trim();
    const records = await store.loadGradeRecords(folderKey);
    const fileName = url.searchParams.get('fileName')?.trim();
    if (fileName) {
      const record = Object.hasOwn(records, fileName) ? records[fileName] : null;
      return sendJson(res, 200, { ok: true, folderKey, record, version: gradeRecordVersion(record) });
    }
    return sendJson(res, 200, { ok: true, folderKey, records, versions: recordVersions(records) });
  });

  router.on('POST', '/api/folder/records', async (req, res) => {
    const body = await readJsonBody(req);
    const config = await store.loadConfig();
    const folderKey = String(body.folderKey || config.scanner?.folderPath || '__local__').trim();
    if (body.records !== undefined) {
      const saved = await store.upsertGradeRecordsBatch(folderKey, body.records);
      return sendJson(res, 200, {
        ok: true,
        folderKey,
        count: saved.count,
        records: saved.records,
        versions: recordVersions(saved.records),
      });
    }
    const record = await store.upsertGradeRecord(folderKey, body.record || body);
    return sendJson(res, 200, { ok: true, folderKey, record, version: gradeRecordVersion(record) });
  });

  router.on('DELETE', '/api/folder/records', async (req, res, url) => {
    const config = await store.loadConfig();
    const folderKey = (
      url.searchParams.get('folderKey') ||
      config.scanner?.folderPath ||
      '__local__'
    ).trim();
    const fileName = (url.searchParams.get('fileName') || '').trim();
    const deleted = await store.deleteGradeRecord(folderKey, fileName);
    return sendJson(res, 200, { ok: true, deleted });
  });
}
