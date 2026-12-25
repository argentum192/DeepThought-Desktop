import path from 'node:path';
import { DATA_DIR } from './paths.mjs';
import {
  FS_RETRY_DELAYS_MS,
  readJsonSafe,
  writeJsonAtomic,
} from './store/json-file.mjs';
import { createConfigStore } from './store/config.mjs';
import { createTemplatesStore } from './store/templates.mjs';
import { createHistoryStore } from './store/history.mjs';
import { createScanIndexStore } from './store/scan-index.mjs';
import { createGradeRecordsStore } from './store/grade-records.mjs';

export { readJsonSafe, writeJsonAtomic } from './store/json-file.mjs';
export {
  VALID_DETAIL_FILTERS,
  VALID_ROTATIONS,
  VALID_PAGE_SIDES,
  VALID_AUTO_MATCH_MODES,
  VALID_QUEUE_VIEWS,
  sanitizeTemplate,
} from './store/normalize.mjs';
export { createDefaultConfig, mergeConfig, publicConfig } from './store/config.mjs';
export { createDefaultTemplates } from './store/templates.mjs';

export const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
export const TEMPLATES_FILE = path.join(DATA_DIR, 'templates.json');
export const HISTORY_FILE = path.join(DATA_DIR, 'history.json');
export const SCAN_INDEX_FILE = path.join(DATA_DIR, 'scan-index.json');
export const GRADE_RECORDS_FILE = path.join(DATA_DIR, 'grade-records.json');

/**
 * Assemble the five storage domains over ONE shared per-instance lock table and one read/write pair.
 * Domain modules receive only unlocked readJson/writeJson plus withFileLock; none imports store.mjs.
 */
export function createStore({
  dataDir = DATA_DIR,
  fsOps = null,
  retryDelaysMs = FS_RETRY_DELAYS_MS,
} = {}) {
  const configFile = path.join(dataDir, 'config.json');
  const templatesFile = path.join(dataDir, 'templates.json');
  const historyFile = path.join(dataDir, 'history.json');
  const scanIndexFile = path.join(dataDir, 'scan-index.json');
  const gradeRecordsFile = path.join(dataDir, 'grade-records.json');
  const ioOpts = { fsOps, retryDelaysMs };
  const readJson = (file, fallback) => readJsonSafe(file, fallback, ioOpts);
  const writeJson = (file, value) => writeJsonAtomic(file, value, ioOpts);

  const fileLocks = new Map();
  function withFileLock(file, fn) {
    const prev = fileLocks.get(file) || Promise.resolve();
    const next = prev.then(fn);
    const tail = next.then(
      () => {
        if (fileLocks.get(file) === tail) fileLocks.delete(file);
      },
      () => {
        if (fileLocks.get(file) === tail) fileLocks.delete(file);
      },
    );
    fileLocks.set(file, tail);
    return next;
  }

  const sharedCtx = {
    configFile,
    templatesFile,
    historyFile,
    scanIndexFile,
    gradeRecordsFile,
    readJson,
    writeJson,
    withFileLock,
  };

  return {
    ...createConfigStore(sharedCtx),
    ...createTemplatesStore(sharedCtx),
    ...createHistoryStore(sharedCtx),
    ...createScanIndexStore(sharedCtx),
    ...createGradeRecordsStore(sharedCtx),
  };
}
