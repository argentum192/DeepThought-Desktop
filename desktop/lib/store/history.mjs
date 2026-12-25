export const HISTORY_LIMIT = 500;

export function createHistoryStore({ historyFile, readJson, writeJson, withFileLock }) {
  return {
    async appendHistory(entry) {
      return withFileLock(historyFile, async () => {
        const list = await readJson(historyFile, []);
        const safeList = Array.isArray(list) ? list : [];
        safeList.unshift(entry);
        await writeJson(historyFile, safeList.slice(0, HISTORY_LIMIT));
        return entry;
      });
    },

    async loadHistory(limit = 50) {
      return withFileLock(historyFile, async () => {
        const list = await readJson(historyFile, []);
        return Array.isArray(list) ? list.slice(0, limit) : [];
      });
    },
  };
}
