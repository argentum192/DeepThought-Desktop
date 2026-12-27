// Daily per-blank persistence repository (IndexedDB paper-grader-daily v1, store 'pages').
// Pure data in / out; no DOM element lookups. Keys are captured before any await.

import { normalizeDecisionPrefs } from "./decision-rules.js";

export { normalizeDecisionPrefs };

export const DAILY_DB_NAME = "paper-grader-daily";
export const DAILY_DB_VERSION = 1;
export const DAILY_STORE_NAME = "pages";
export const DAILY_PREFS_PREFIX = "daily:settings:";

/**
 * Exact legacy primary key tuple:
 * [folder, page.name, page.size, page.mtimeMs, page.side, rulesText.trim()]
 */
export function buildPageKey(folder, page, rulesText) {
  return [
    String(folder ?? ""),
    page?.name,
    page?.size,
    page?.mtimeMs,
    page?.side,
    String(rulesText ?? "").trim(),
  ];
}

export function buildPrefsKey(folder) {
  return DAILY_PREFS_PREFIX + String(folder ?? "");
}

export function readDailyPrefs(folder, storage = globalThis.localStorage) {
  const key = buildPrefsKey(folder);
  try {
    const value = JSON.parse(storage.getItem(key) || "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

/** Merge decisionPrefs into an existing preference object without clobbering other keys. */
export function mergeDecisionPrefs(prefs, decisionPrefs) {
  const base = prefs && typeof prefs === "object" && !Array.isArray(prefs) ? prefs : {};
  return { ...base, decisionPrefs: normalizeDecisionPrefs(decisionPrefs) };
}

export function writeDailyPrefs(
  folder,
  prefs,
  storage = globalThis.localStorage,
) {
  const key = buildPrefsKey(folder);
  storage.setItem(key, JSON.stringify(prefs));
}

function snapshotKey(key) {
  if (!Array.isArray(key)) throw new TypeError("逐空记录主键必须为数组");
  return key.map((v) => v);
}

// Daily records are plain JSON arrays, including pre-versioned legacy rows.
// Compare exactly what the teacher saw, including manual positions and review state.
export function assertRecordUnchanged(current, expected) {
  if (JSON.stringify(current ?? null) !== expected) {
    throw Object.assign(
      new Error("本页成绩已在其他窗口变更。本次未覆盖，已刷新本页，请核对后再决定是否重评。"),
      { code: "DAILY_RECORD_CHANGED", current },
    );
  }
}

export function createDailyRepository({
  indexedDB: injectedIdb = null,
  dbName = DAILY_DB_NAME,
  version = DAILY_DB_VERSION,
  storeName = DAILY_STORE_NAME,
} = {}) {
  let dbPromise = null;

  function openDatabase() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        try {
          const factory = injectedIdb || globalThis.indexedDB;
          const req = factory.open(dbName, version);
          req.onupgradeneeded = () => {
            const db = req.result;
            if (
              !db.objectStoreNames ||
              !db.objectStoreNames.contains(storeName)
            ) {
              db.createObjectStore(storeName);
            }
          };
          req.onsuccess = () => resolve(req.result);
          req.onerror = () =>
            reject(req.error || new Error("打开逐空数据库失败"));
        } catch (err) {
          reject(err);
        }
      });
    }
    return dbPromise;
  }

  return {
    async loadRecord(key) {
      const capturedKey = snapshotKey(key);
      const db = await openDatabase();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, "readonly");
        const req = tx.objectStore(storeName).get(capturedKey);
        tx.oncomplete = () => resolve(req.result);
        tx.onabort = () =>
          reject(tx.error || new Error("读取日常批阅记录失败"));
      });
    },

    // A batch either commits all eligible pages or none. Read the latest values
    // in the same transaction, including any manual edits made in another tab.
    async updateRecords(changes) {
      const jobs = changes.map(({ key, update }) => ({ key: snapshotKey(key), update }));
      const db = await openDatabase();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, "readwrite");
        const store = tx.objectStore(storeName);
        const values = [];
        let error;
        tx.oncomplete = () => resolve(values);
        tx.onabort = () => reject(error || tx.error || new Error("复核结果保存失败"));
        jobs.forEach(({ key, update }, i) => {
          const req = store.get(key);
          req.onsuccess = () => {
            try {
              values[i] = update(req.result);
              store.put(values[i], key);
            } catch (e) {
              error = e;
              tx.abort();
            }
          };
        });
      });
    },

    async saveRecord(key, value, { onlyIfMissing = false, expectedRecord } = {}) {
      if (onlyIfMissing || expectedRecord !== undefined) {
        // Another tab may have saved a manual correction after batch selection.
        // Resolve the conflict in the same read/write transaction as the put.
        const [saved] = await this.updateRecords([
          {
            key,
            update(current) {
              if (onlyIfMissing) return current ?? value;
              assertRecordUnchanged(current, expectedRecord);
              return value;
            },
          },
        ]);
        return saved;
      }
      // Capture primary key synchronously before awaiting DB open so later DOM edits cannot mis-key this write.
      const capturedKey = snapshotKey(key);
      const db = await openDatabase();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, "readwrite");
        tx.objectStore(storeName).put(value, capturedKey);
        // Only report success after the whole transaction has completed on disk.
        tx.oncomplete = () => resolve(value);
        tx.onabort = () =>
          reject(tx.error || new Error("保存日常批阅记录失败"));
      });
    },
  };
}

/**
 * Persist a page's blanks and only update the in-memory records Map after commit succeeds.
 * On failure the previous in-memory value is preserved and the error is rethrown for the UI to display.
 */
export async function savePageRecord({
  repository,
  key,
  pageName,
  value,
  records,
}) {
  const capturedKey = snapshotKey(key);
  await repository.saveRecord(capturedKey, value);
  records.set(pageName, value);
  return value;
}
