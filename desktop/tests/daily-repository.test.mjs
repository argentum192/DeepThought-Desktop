import test from "node:test";
import assert from "node:assert/strict";
import {
  DAILY_DB_NAME,
  DAILY_DB_VERSION,
  DAILY_STORE_NAME,
  buildPageKey,
  buildPrefsKey,
  readDailyPrefs,
  writeDailyPrefs,
  createDailyRepository,
  savePageRecord,
} from "../public/daily/repository.js";

const makePage = (name = "卷1.jpg", overrides = {}) => ({
  name,
  size: 2048,
  mtimeMs: 1700000000123,
  side: "front",
  ...overrides,
});

/**
 * Controllable fake IndexedDB factory with exact legacy array-key serialization.
 * Transactions stay open until the test explicitly calls finish() or abort().
 */
function createControllableIdb({ manualOpen = false } = {}) {
  const stores = new Map();
  const meta = { name: null, version: null, upgraded: false, openCount: 0 };
  const pendingTx = [];
  const openRequests = [];

  const idb = {
    stores,
    meta,
    pendingTx,
    openRequests,
    open(name, version) {
      meta.openCount++;
      meta.name = name;
      meta.version = version;
      const req = {
        result: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        error: null,
      };
      const deliver = () => {
        const isNew = !stores.size;
        const db = {
          get objectStoreNames() {
            return { contains: (s) => stores.has(s) };
          },
          createObjectStore(s) {
            if (!stores.has(s)) stores.set(s, new Map());
          },
          transaction(storeName, mode) {
            const map = stores.get(storeName);
            const tx = {
              storeName,
              mode,
              error: null,
              oncomplete: null,
              onabort: null,
              _requests: [],
              objectStore() {
                return {
                  get(key) {
                    const r = { result: undefined };
                    tx._requests.push(r);
                    tx._op = () => {
                      r.result = map.has(JSON.stringify(key))
                        ? structuredClone(map.get(JSON.stringify(key)))
                        : undefined;
                    };
                    return r;
                  },
                  put(value, key) {
                    const r = { result: key };
                    tx._requests.push(r);
                    tx._op = () =>
                      map.set(JSON.stringify(key), structuredClone(value));
                    return r;
                  },
                };
              },
            };
            pendingTx.push(tx);
            return tx;
          },
        };
        req.result = db;
        if (isNew) {
          meta.upgraded = true;
          req.onupgradeneeded?.({ target: req });
        }
        if (isNew && !stores.has(DAILY_STORE_NAME))
          stores.set(DAILY_STORE_NAME, new Map());
        req.onsuccess?.({ target: req });
      };
      if (manualOpen) openRequests.push(deliver);
      else queueMicrotask(deliver);
      return req;
    },
  };
  return { idb, openRequests, pendingTx, meta };
}

async function flushNextTx(
  idbHarness,
  { fail = false, errorMessage = "模拟磁盘事务中止" } = {},
) {
  for (let i = 0; i < 20 && idbHarness.pendingTx.length === 0; i++) {
    await new Promise((r) => setTimeout(r, 0));
  }
  const tx = idbHarness.pendingTx.shift();
  assert.ok(tx, "expected a pending transaction");
  tx._op?.();
  if (fail) {
    tx.error = new Error(errorMessage);
    tx.onabort?.();
  } else {
    tx.oncomplete?.();
  }
}

test("D01 page primary key and prefs key preserve exact legacy format (trim rules only)", () => {
  const page = makePage(" 卷1.jpg ", { side: "back" });
  const key = buildPageKey("D:\\扫描 目录\\", page, " \n 1 | 2 | A \r\n ");
  assert.deepEqual(key, [
    "D:\\扫描 目录\\",
    " 卷1.jpg ",
    2048,
    1700000000123,
    "back",
    "1 | 2 | A",
  ]);
  assert.equal(
    buildPrefsKey("D:\\扫描 目录\\"),
    "daily:settings:D:\\扫描 目录\\",
  );
});

test("D01 repository uses database paper-grader-daily v1 and store pages, and reads legacy keys", async () => {
  const harness = createControllableIdb();
  const repo = createDailyRepository({ indexedDB: harness.idb });
  const page = makePage();
  const rules = "1(1) | 2 | A";

  // Simulate pre-refactor build persisting under exact legacy key tuple first.
  const legacyKey = [
    "C:\\旧目录",
    page.name,
    page.size,
    page.mtimeMs,
    page.side,
    rules.trim(),
  ];
  const seedP = repo.saveRecord(legacyKey, [
    { id: "1", score: 0, manual: true },
  ]);
  await flushNextTx(harness);
  await seedP;
  assert.equal(harness.meta.name, "paper-grader-daily");
  assert.equal(harness.meta.version, 1);
  assert.ok(harness.meta.upgraded);
  assert.ok(harness.idb.stores.has("pages"));

  // Fresh repository instance (new page load) on same backing store recovers that record by key.
  const reopenedRepo = createDailyRepository({ indexedDB: harness.idb });
  const found = reopenedRepo.loadRecord(
    buildPageKey("C:\\旧目录", page, rules),
  );
  await flushNextTx(harness);
  const loaded = await found;
  assert.equal(loaded[0].score, 0);
  assert.equal(loaded[0].manual, true);
});

test("D01 repository isolates side switch, rule change, and same filename across different folders", async () => {
  const harness = createControllableIdb();
  const repo = createDailyRepository({ indexedDB: harness.idb });
  const rulesA = "1 | 2 | A";
  const rulesB = "1 | 2 | B";
  const frontA = makePage("同名.jpg", { side: "front" });
  const backA = makePage("同名.jpg", { side: "back" });

  const saves = [
    [
      "F:A:oldRules",
      buildPageKey("C:\\目录A", frontA, rulesA),
      [{ id: "1", score: 2 }],
    ],
    [
      "F:A:newRules",
      buildPageKey("C:\\目录A", frontA, rulesB),
      [{ id: "1", score: 1 }],
    ],
    [
      "B:A:newRules",
      buildPageKey("C:\\目录A", backA, rulesB),
      [{ id: "1", score: 0 }],
    ],
    [
      "F:B:newRules",
      buildPageKey("C:\\目录B", frontA, rulesB),
      [{ id: "1", score: 1.5 }],
    ],
  ];
  for (const [, key, value] of saves) {
    const p = repo.saveRecord(key, value);
    await flushNextTx(harness);
    await p;
  }

  for (const [label, key, value] of saves) {
    const p = repo.loadRecord(key);
    await flushNextTx(harness);
    assert.deepEqual(await p, value, `${label} isolated`);
  }

  // Switching back to old rules restores the old key's result rather than overwriting it.
  const backToOld = repo.loadRecord(
    buildPageKey("C:\\目录A", frontA, `  ${rulesA}\n`),
  );
  await flushNextTx(harness);
  assert.deepEqual(await backToOld, saves[0][2]);
});

test("D01 key is captured before awaiting DB open (post-call array/rules mutation cannot mis-key write)", async () => {
  const harness = createControllableIdb({ manualOpen: true });
  const repo = createDailyRepository({ indexedDB: harness.idb });
  const key = buildPageKey("C:\\A", makePage("k.jpg"), "原始规则");

  const pendingWrite = repo.saveRecord(key, [{ id: "1", score: 2 }]);
  // Mutate both caller array and "current DOM rules" variable while DB open is still pending.
  key[0] = "C:\\B";
  key[5] = "改写后的规则";

  assert.equal(harness.openRequests.length, 1);
  harness.openRequests.shift()(); // deliver DB open now
  await flushNextTx(harness);
  await pendingWrite;

  const map = harness.idb.stores.get("pages");
  assert.equal(map.size, 1);
  const storedKey = JSON.parse([...map.keys()][0]);
  assert.deepEqual(storedKey, [
    "C:\\A",
    "k.jpg",
    2048,
    1700000000123,
    "front",
    "原始规则",
  ]);

  // And reload under original key succeeds.
  const readP = repo.loadRecord(
    buildPageKey("C:\\A", makePage("k.jpg"), "原始规则"),
  );
  await flushNextTx(harness);
  assert.equal((await readP)[0].score, 2);
});

test("D01 saveRecord resolves ONLY after tx.oncomplete, not when put is queued", async () => {
  const harness = createControllableIdb();
  const repo = createDailyRepository({ indexedDB: harness.idb });
  const events = [];

  // Warm DB open once so second open is memoized (no extra open promise).
  const warm = repo.loadRecord(["C:\\W", "w.jpg", 1, 1, "front", "r"]);
  await new Promise((r) => setTimeout(r, 0));
  await flushNextTx(harness);
  await warm;

  const saveP = repo
    .saveRecord(["C:\\A", "a.jpg", 1, 1, "front", "r"], [{ score: 3 }])
    .then(() => events.push("resolved"));
  await new Promise((r) => setTimeout(r, 0));
  // Let the put operation itself write to the backing map, but keep transaction open (not oncomplete yet).
  const tx = harness.pendingTx[0];
  tx._op();
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(events, [], "transaction still open: must NOT report saved");

  harness.pendingTx.shift();
  tx.oncomplete();
  await saveP;
  assert.deepEqual(events, ["resolved"]);
});

test("D01 failed transaction abort preserves old in-memory record and surfaces error reason", async () => {
  const harness = createControllableIdb();
  const repo = createDailyRepository({ indexedDB: harness.idb });
  const page = makePage();
  const records = new Map([
    [page.name, [{ id: "1", score: 2, manualScore: 0 }]],
  ]);
  const oldRef = records.get(page.name);
  const key = buildPageKey("C:\\A", page, "1 | 2 | A");

  const saveP = savePageRecord({
    repository: repo,
    key,
    pageName: page.name,
    value: [{ id: "1", score: 3 }],
    records,
  });
  await new Promise((r) => setTimeout(r, 0));
  await flushNextTx(harness, { fail: true });
  await assert.rejects(saveP, /模拟磁盘事务中止/);
  assert.equal(
    records.get(page.name),
    oldRef,
    "old in-memory result object untouched on failure",
  );

  // Next write succeeds normally (repository not poisoned).
  const okP = savePageRecord({
    repository: repo,
    key,
    pageName: page.name,
    value: [{ id: "1", score: 3 }],
    records,
  });
  await new Promise((r) => setTimeout(r, 0));
  await flushNextTx(harness);
  await okP;
  assert.equal(records.get(page.name)[0].score, 3);
});

test("D01 preferences storage helpers roundtrip under exact daily:settings:<folder> key", () => {
  const map = new Map();
  const storage = {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => map.set(k, String(v)),
  };
  const folder = "D:\\原目录\\";
  writeDailyPrefs(
    folder,
    { front: "1 | 2 | A", positions: { back: { 1: [0.5, 0.5] } } },
    storage,
  );
  assert.ok(map.has("daily:settings:" + folder));
  assert.deepEqual(
    readDailyPrefs(folder, storage).positions.back["1"],
    [0.5, 0.5],
  );
  assert.deepEqual(readDailyPrefs("D:\\另一目录", storage), {});
});
