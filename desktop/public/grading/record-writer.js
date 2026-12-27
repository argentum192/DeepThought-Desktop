// Coalescing, version-aware pending grade-record writer.
// Pure ES module: no DOM dependencies; post, clock and onError are injected.

export function entryKey(folderKey, fileName) {
  return `${folderKey}\0${fileName}`;
}

function deepFreezeClone(value) {
  const clone = structuredClone(value);
  const freeze = (obj) => {
    if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
      Object.freeze(obj);
      for (const v of Object.values(obj)) freeze(v);
    }
  };
  freeze(clone);
  return clone;
}

function defaultClock() {
  return {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    now: () => Date.now(),
  };
}

/**
 * @param {{post: (url: string, body: object) => Promise<object>, clock?: object, onError?: (err: Error, info: {folderKey: string, records: object[]}) => void, debounceMs?: number, retryDelayMs?: number}} options
 */
export function createRecordWriter({
  post,
  clock = defaultClock(),
  onError = () => {},
  debounceMs = 250,
  retryDelayMs = 350,
} = {}) {
  if (typeof post !== 'function') throw new Error('createRecordWriter requires a post function');
  const pending = new Map(); // key -> { key, folderKey, record, seq }
  const versions = new Map();
  const conflicts = new Map();

  function bindSavedVersion(folderKey, fileName, version) {
    const key = entryKey(folderKey, fileName);
    if (version && !pending.has(key)) versions.set(key, version);
  }
  let seqCounter = 0;
  let versionCounter = 0;
  let timerId = null;
  let inFlight = null;

  function clearDebounceTimer() {
    if (timerId !== null) {
      clock.clearTimeout(timerId);
      timerId = null;
    }
  }

  function scheduleDebounce() {
    clearDebounceTimer();
    timerId = clock.setTimeout(() => {
      timerId = null;
      drain().catch((err) => onError(err, { folderKey: '', records: [] }));
    }, debounceMs);
  }

  function groupSnapshot() {
    const groups = new Map(); // folderKey -> [{ key, folderKey, record, seq }]
    for (const item of pending.values()) {
      if (conflicts.has(item.key)) continue; // Never retry stale drafts, including via sendBeacon.
      if (!groups.has(item.folderKey)) groups.set(item.folderKey, []);
      groups.get(item.folderKey).push(item);
    }
    return [...groups.entries()].map(([folderKey, items]) => ({ folderKey, items }));
  }

  function isConfirmed(body, res) {
    if (!res || res.ok !== true) return false;
    if (body.records) {
      return res.count === body.records.length;
    }
    return Boolean(res.record && res.record.fileName === body.record.fileName);
  }

  function delay(ms) {
    return new Promise((resolve) => clock.setTimeout(resolve, ms));
  }

  async function sendGroup(folderKey, records) {
    const body =
      records.length === 1
        ? { folderKey, record: records[0] }
        : { folderKey, records };
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const res = await post('/api/folder/records', body);
        if (isConfirmed(body, res)) return { ok: true, res };
        lastErr = new Error(
          body.records
            ? `批量写入确认数量不符（期望 ${body.records.length}，实收 ${res?.count ?? '无'}）`
            : `写入确认无效或文件名不匹配（${body.record.fileName}）`,
        );
      } catch (err) {
        if ((err.data?.code || err.code) === 'GRADE_RECORD_CHANGED') {
          return { ok: false, conflict: true, error: err };
        }
        lastErr = err;
      }
      if (attempt === 0) await delay(retryDelayMs);
    }
    return { ok: false, error: lastErr || new Error('评分记录保存失败') };
  }

  async function runDrain() {
    let round = 0;
    while (true) {
      const groups = groupSnapshot();
      if (groups.length === 0) return pending.size === 0;
      round += 1;
      let allOk = true;

      for (const group of groups) {
        // Skip groups whose entries were entirely superseded? Keep snapshot contract:
        // send snapshot records; only identical entry references get removed on confirm.
        const records = group.items.map((it) => it.record);
        const outcome = await sendGroup(group.folderKey, records);
        if (outcome.conflict && group.items.length > 1) {
          // The store rejects a conflicting batch atomically. Isolate that page
          // so unrelated manual edits in the same folder can still be saved.
          for (const item of group.items) groups.push({ folderKey: group.folderKey, items: [item] });
        } else if (outcome.ok) {
          for (const item of group.items) {
            const next = pending.get(item.key);
            const version = outcome.res.version || outcome.res.versions?.[item.record.fileName];
            if (version) versions.set(item.key, version);
            if (next === item) pending.delete(item.key);
            else if (version && next && next.record.recordGuard?.version === item.record.recordGuard?.version) {
              // Edits made during our own successful save build on that new revision.
              next.record = deepFreezeClone({ ...next.record, recordGuard: { version, confirmManualOverwrite: true } });
            }
          }
        } else {
          allOk = false;
          if (outcome.conflict) conflicts.set(group.items[0].key, outcome.error);
          try {
            onError(outcome.error, { folderKey: group.folderKey, records });
          } catch {
            // Ignore observer errors
          }
        }
      }

      if (!allOk) return false;
      if (pending.size === 0) return true;
      // All snapshot groups succeeded, but newer versions arrived during flushing: continue draining.
      // Safety valve against unbounded live editing loops.
      if (round >= 50) return pending.size === 0;
    }
  }

  function drain() {
    clearDebounceTimer();
    if (inFlight) return inFlight;
    inFlight = runDrain()
      .catch((err) => {
        onError(err, { folderKey: '', records: [] });
        return false;
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  }

  function enqueue(folderKey, record) {
    if (!record || !record.fileName) throw new Error('record.fileName is required');
    const key = entryKey(folderKey, record.fileName);
    const version = versions.get(key);
    const guard = record.recordGuard || pending.get(key)?.record.recordGuard ||
      (version ? { version, confirmManualOverwrite: true } : null);
    const frozen = deepFreezeClone(guard ? { ...record, recordGuard: guard } : record);
    pending.set(key, { key, folderKey, record: frozen, seq: ++seqCounter });
    versionCounter += 1;
    if (conflicts.has(key)) {
      onError(conflicts.get(key), { folderKey, records: [frozen] });
      return;
    }
    scheduleDebounce();
  }

  async function flush() {
    clearDebounceTimer();
    return drain();
  }

  function pendingGroups() {
    return groupSnapshot().map((g) => ({
      folderKey: g.folderKey,
      records: g.items.map((it) => it.record),
    }));
  }

  function pendingForFolder(folderKey) {
    const out = {};
    for (const item of pending.values()) {
      if (item.folderKey === folderKey) out[item.record.fileName] = item.record;
    }
    return out;
  }

  return {
    enqueue,
    bindSavedVersion,
    savedVersion: (folderKey, fileName) => versions.get(entryKey(folderKey, fileName)),
    hasConflict: (folderKey, fileName) => conflicts.has(entryKey(folderKey, fileName)),
    flush,
    pendingGroups,
    pendingForFolder,
    hasPending() {
      return pending.size > 0;
    },
    version() {
      return versionCounter;
    },
  };
}
