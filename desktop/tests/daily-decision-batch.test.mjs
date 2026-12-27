import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MODE_SWITCH_NOTE,
  modeCallHint,
  decisionAvailability,
  formatConfidencePercent,
  transcriptionDisplay,
  blankAuditText,
  scoreSourceLabel,
  scoreSubtotalText,
  pairTotalText,
  buildTrialComparison,
  accumulateUsage,
} from '../public/daily/decision-view.js';
import {
  runDailyGrade,
  applyFixedPositions,
} from '../public/daily/batch.js';
import {
  mergeDecisionPrefs,
  buildPageKey,
  buildPrefsKey,
} from '../public/daily/repository.js';
import { createDailyRepository } from '../public/daily/repository.js';
import { installDailyDomEnvironment } from './helpers/fake-daily-dom.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const rulesText = '1(1) | 2 | A\n1(2) | 2 | B';
const pages = [
  { name: 'p1.png', size: 1, mtimeMs: 10, side: 'front', paperNumber: 1, pageNumber: 1 },
  { name: 'p2.png', size: 1, mtimeMs: 11, side: 'back', paperNumber: 1, pageNumber: 2 },
  { name: 'p3.png', size: 1, mtimeMs: 12, side: 'front', paperNumber: 2, pageNumber: 3 },
];
const rulesBySide = { front: rulesText, back: 'b1 | 1 | C' };

function modelBlank(id, score, extra = {}) {
  return {
    id, max: 2, answer: 'A', score, transcription: '', reason: '流程', x: null, y: null,
    audit: {
      v: 1, mode: 'smart', threshold: 0.98, decisionModel: 'gemini-decision-1',
      choice: 's1', candidateScore: score, confidence: 0.99,
      reviewModel: null, reviewScore: null, route: score === null ? 'human' : 'decision', reasonCode: score === null ? 'partial' : 'accepted',
      ...extra,
    },
  };
}

test('D-STEP3 view strings: mode hints, smart hint exact, switch note, availability gates from public config', () => {
  assert.equal(MODE_SWITCH_NOTE, '仅影响后续批阅，已评页保留');
  assert.equal(modeCallHint('smart'), '每页快判 1 次，疑难空合并复核最多 1 次');
  assert.equal(modeCallHint('detail'), '每页一次');

  const googleOk = { active: 'google', hasGoogleApiKey: true, googleModels: { decision: 'gemini-decision-1', review: 'gemini-4-hydrogen' } };
  assert.equal(decisionAvailability(googleOk, 'detail').available, true);
  assert.equal(decisionAvailability(googleOk, 'fast').available, true);
  assert.equal(decisionAvailability(googleOk, 'smart').available, true);

  const custom = { active: 'https://custom/v1', hasGoogleApiKey: true, googleModels: { decision: 'gemini-decision-1', review: 'r' } };
  const a1 = decisionAvailability(custom, 'smart');
  assert.equal(a1.available, false);
  assert.match(a1.reason, /Google|精细/);
  assert.match(a1.settingsHref, /settings/);

  assert.equal(decisionAvailability({ ...googleOk, hasGoogleApiKey: false }, 'fast').available, false);
  assert.equal(decisionAvailability({ ...googleOk, googleModels: { ...googleOk.googleModels, decision: 'gemini-4-hydrogen' } }, 'fast').available, false);
  assert.equal(decisionAvailability({ ...googleOk, googleModels: { ...googleOk.googleModels, review: 'gemini-decision-2' } }, 'smart').available, false);
  // fast does not need review slot
  assert.equal(decisionAvailability({ ...googleOk, googleModels: { ...googleOk.googleModels, review: 'gemini-decision-2' } }, 'fast').available, true);
});

test('D-STEP3 view strings: conflict format with 0 candidate, separate confidence, 未转录 vs 无法辨认, manual scoreEdited vs move', () => {
  assert.equal(formatConfidencePercent(0.61), '61%');
  assert.equal(formatConfidencePercent(0.9799), '97.99%');
  assert.equal(formatConfidencePercent(0.98), '98%');

  const conflict = {
    id: '4', max: 1, score: null, transcription: 'C', reason: '可见 C',
    audit: { route: 'human', reasonCode: 'conflict', candidateScore: 0, confidence: 0.61, reviewScore: 1, reviewModel: 'gemini-4-hydrogen' },
  };
  assert.equal(blankAuditText(conflict), '快判建议给 0 分（把握 61%），复核给 1 分，请确认');
  assert.equal(scoreSourceLabel(conflict), '待人工核分');
  const uncertain = { audit: { reasonCode: 'low_confidence', confidence: 0.72, threshold: 0.98, candidateScore: 0 } };
  assert.match(blankAuditText(uncertain), /0 分.*72%.*98%.*请确认/);
  // Only moving position must NOT mark teacher confirmed score
  const movedOnly = { ...conflict, manual: true, moved: true, scoreEdited: undefined };
  assert.equal(scoreSourceLabel(movedOnly), '待人工核分');
  const edited = { ...conflict, manual: true, scoreEdited: true, score: 0 };
  assert.equal(scoreSourceLabel(edited), '人工改分');

  assert.equal(transcriptionDisplay(modelBlank('1', 2)), '未转录');
  assert.equal(transcriptionDisplay(modelBlank('5', null, { reviewModel: 'gemini-4-hydrogen', reviewScore: null, reasonCode: 'review_unknown' })), '无法辨认');
  assert.equal(transcriptionDisplay(modelBlank('3', null, { reviewModel: 'gemini-4-hydrogen', reviewScore: 1, reasonCode: 'conflict', candidateScore: 0 })), '未转录');
  assert.equal(transcriptionDisplay({ transcription: '酸性', score: 2 }), '酸性');
  assert.equal(transcriptionDisplay({ transcription: '', score: 0 }), '（空）', 'legacy no-audit keeps legacy rendering');

  const reviewedUnknown = {
    id: '5', score: null, audit: { route: 'human', reasonCode: 'review_unknown', candidateScore: null, confidence: 0.99, reviewScore: null, reviewModel: 'r' },
  };
  assert.ok(!blankAuditText(reviewedUnknown).includes('复核置信度'), 'never fabricate review confidence');
});

test('D-STEP3 subtotal & pair totals never count pending as confirmed 0; fixture 6.5/12 after manual 0 & 1', () => {
  const pendingBs = [
    { id: '1(1)', max: 2, score: 2 }, { id: '1(2)', max: 2, score: 0 }, { id: '二-①', max: 3, score: 1.5 },
    { id: '2(2)', max: 2, score: 1 }, { id: '3', max: 1, score: 1 }, { id: '4', max: 1, score: null }, { id: '5', max: 1, score: null },
  ];
  assert.equal(scoreSubtotalText(pendingBs), '已确认小计 5.5 / 12 分（2 空待核）');
  assert.equal(pairTotalText([pendingBs, [{ id: 'b', max: 5, score: 5 }]]), '未完成');
  const fixed = pendingBs.map((b) => b.id === '4' ? { ...b, score: 0, manual: true, scoreEdited: true } : b.id === '5' ? { ...b, score: 1, manual: true, scoreEdited: true } : b);
  assert.equal(scoreSubtotalText(fixed), '6.5 / 12 分');
  assert.equal(pairTotalText([fixed, [{ id: 'b', max: 5, score: 4 }]]), '10.5 / 17 分');

  const comp = buildTrialComparison([{ id: '1(1)', max: 2, score: 0, manual: true }], pendingBs, '1(1) | 2 | A');
  assert.equal(comp[0].savedScore, 0);
  assert.equal(comp[0].savedText, '0', 'saved manual 0 never replaced by fallback');
  assert.equal(comp[0].trialScore, 2);
});

test('D-STEP3 mergeDecisionPrefs merges decisionPrefs without clobbering other keys and defaults to detail', () => {
  const merged = mergeDecisionPrefs({ front: '1 | 2 | A', positions: { front: { 1: [0.1, 0.2] } } }, { mode: 'smart', threshold: 0.95 });
  assert.equal(merged.front, '1 | 2 | A');
  assert.deepEqual(merged.positions.front['1'], [0.1, 0.2]);
  assert.deepEqual(merged.decisionPrefs, { mode: 'smart', threshold: 0.95 });
  assert.deepEqual(mergeDecisionPrefs({}, { mode: 'weird', threshold: 5 }).decisionPrefs, { mode: 'detail', threshold: 0.98 });
  assert.deepEqual(mergeDecisionPrefs(undefined, undefined).decisionPrefs, { mode: 'detail', threshold: 0.98 });
  assert.equal(buildPrefsKey('D:\\x'), 'daily:settings:D:\\x');
});

test('D-STEP3 runDailyGrade detail default keeps exact /grade payload {image,rulesText,fixedPositions} and signature', async () => {
  const payloads = [];
  const saved = [];
  const r = await runDailyGrade({
    batch: false, pages, currentIndex: 0, records: new Map(), folderKey: 'D',
    rulesBySide, positions: {},
    repository: { async saveRecord(k, v) { saved.push([k, v]); } },
    loadImage: async () => 'img',
    requestGrade: async (p) => { payloads.push(p); return { blanks: [{ id: '1(1)', max: 2, score: 1, x: null, y: null }, { id: '1(2)', max: 2, score: 0, x: null, y: null }] }; },
  });
  assert.equal(r.status, 'completed');
  assert.deepEqual(payloads, [{ image: 'img', rulesText, fixedPositions: false }]);
  assert.equal(Object.keys(payloads[0]).length, 3, 'detail payload keeps exactly 3 keys');
  assert.equal(saved.length, 1);
});

test('D-STEP3 runDailyGrade fast/smart uses /decide payload, snapshots params, validates response, applies preset own points and commits atomically', async () => {
  const prefs = { mode: 'smart', threshold: 0.95 };
  const mutableRules = { ...rulesBySide };
  const preset = { '1(1)': [0.2, 0.3], '1(2)': [1.5, 0.5] }; // 1(2) out-of-range -> must NOT apply or shift to wrong blank
  Object.setPrototypeOf(preset, { '1(2)': [0.9, 0.9] });
  const positions = { front: preset };
  const payloads = [];
  const saved = [];
  const records = new Map([['p1.png', [{ id: '1(1)', max: 2, score: 0, manual: true }]]]);

  await runDailyGrade({
    batch: false, pages, currentIndex: 0, records, folderKey: 'D',
    rulesBySide: mutableRules, positions, decisionPrefs: prefs,
    repository: {
      async saveRecord(k, v) {
        saved.push({ key: k, value: structuredClone(v) });
      },
    },
    loadImage: async () => {
      // Mutate live objects during async operation -> snapshots must win
      prefs.mode = 'detail';
      prefs.threshold = 0.5;
      mutableRules.front = '9 | 9 | 改';
      preset['1(1)'] = [0.99, 0.99];
      return 'img-snapshot';
    },
    requestDecide: async (p) => {
      payloads.push(p);
      return {
        summary: { decisionCalls: 1, reviewCalls: 1, reviewRequested: 1 },
        // Reversed order in response: batch must map to teacher rule order by id
        blanks: [modelBlank('1(2)', null, { route: 'human', reasonCode: 'partial' }), modelBlank('1(1)', 2)],
      };
    },
    requestGrade: async () => { throw new Error('detail route must not be called in smart mode'); },
  });

  assert.deepEqual(payloads, [{
    image: 'img-snapshot', side: 'front', rulesText, mode: 'smart', threshold: 0.95,
  }]);
  assert.equal(saved.length, 1);
  assert.deepEqual(saved[0].key, buildPageKey('D', pages[0], rulesText), 'page key uses pre-captured rules and folder');
  assert.deepEqual(saved[0].value.map((b) => b.id), ['1(1)', '1(2)']);
  assert.deepEqual([saved[0].value[0].x, saved[0].value[0].y], [0.2, 0.3], 'preset captured before mutation');
  assert.equal(saved[0].value[1].x, null, 'invalid/out-of-range preset point not applied');
  assert.equal(saved[0].value[1].score, null, 'human score stays null, never fallback');
  assert.equal(records.get('p1.png').length, 2);
});

test('D-STEP3 runDailyGrade rejects incomplete/mismatched/invalid new-mode responses before saveRecord; IndexedDB abort keeps old manual record', async () => {
  const oldManual = [{ id: '1(1)', max: 2, score: 0, manual: true, scoreEdited: true }];
  const records = new Map([['p1.png', oldManual]]);
  const badResponses = [
    { blanks: [modelBlank('1(1)', 2)] }, // count mismatch
    { blanks: [modelBlank('1(1)', 2), modelBlank('1(1)', 1)] }, // duplicate/wrong id
    { blanks: [modelBlank('1(1)', 2), modelBlank('1(2)', '1')] }, // string score
    { blanks: [modelBlank('1(1)', 2), modelBlank('1(2)', 5)] }, // over max
    { blanks: [modelBlank('1(1)', 2), { ...modelBlank('1(2)', 1), audit: undefined }] }, // missing audit metadata
  ];
  for (const bad of badResponses) {
    let saveCount = 0;
    const rec = new Map(records);
    await assert.rejects(
      runDailyGrade({
        batch: false, pages, currentIndex: 0, records: rec, folderKey: 'D', rulesBySide, positions: {},
        decisionPrefs: { mode: 'fast', threshold: 0.98 },
        repository: { async saveRecord() { saveCount++; } },
        loadImage: async () => 'x',
        requestDecide: async () => bad,
      }),
    );
    assert.equal(saveCount, 0, 'invalid response never reaches saveRecord');
    assert.equal(rec.get('p1.png'), oldManual, 'old manual 0 preserved in memory');
  }

  // Simulated IndexedDB abort on page 2 -> page 1 committed, page 3 untouched, memory only updated after commit
  const persisted = new Map();
  const records2 = new Map();
  let calls = 0;
  await assert.rejects(
    runDailyGrade({
      batch: true, concurrency: 1, pages, currentIndex: 0, records: records2, folderKey: 'D',
      rulesBySide: { front: '1(1) | 2 | A', back: 'b1 | 1 | C' }, positions: {},
      decisionPrefs: { mode: 'fast', threshold: 0.98 },
      repository: {
        async saveRecord(k, v) {
          if (k[1] === 'p2.png') throw new Error('IndexedDB transaction aborted');
          persisted.set(k[1], structuredClone(v));
        },
      },
      loadImage: async (p) => 'img:' + p.name,
      requestDecide: async ({ side }) => {
        calls++;
        return {
          blanks: side === 'front'
            ? [{ ...modelBlank('1(1)', 1), max: 2 }]
            : [{ ...modelBlank('b1', 1), id: 'b1', max: 1 }],
        };
      },
    }),
    /IndexedDB transaction aborted/,
  );
  assert.equal(calls, 2, 'page 3 never requested after page 2 failure');
  assert.equal(persisted.has('p1.png'), true);
  assert.equal(persisted.has('p2.png'), false);
  assert.equal(records2.has('p1.png'), true);
  assert.equal(records2.has('p2.png'), false);
});

test('D-STEP3 new modes pre-validate ALL involved sides rules and grids before onStart/loadImage/calls', async () => {
  for (const badRules of [
    { front: '1(1) | 2 | A', back: 'b1 | 3 | 【分档=0,1】末项不等于3' },
    { front: '1(1) | 2 | A', back: '   ' },
    { front: '1(1) | 2 | A', back: Array.from({ length: 151 }, (_, i) => `q${i} | 1 | A`).join('\n') },
  ]) {
    let started = 0, loaded = 0, requested = 0;
    await assert.rejects(
      runDailyGrade({
        batch: true, pages, currentIndex: 0, records: new Map(), folderKey: 'D', rulesBySide: badRules,
        positions: {}, decisionPrefs: { mode: 'fast', threshold: 0.98 },
        repository: { async saveRecord() {} },
        loadImage: async () => { loaded++; return 'x'; },
        requestDecide: async () => { requested++; return { blanks: [] }; },
        onStart: () => { started++; },
      }),
    );
    assert.equal(started, 0);
    assert.equal(loaded, 0);
    assert.equal(requested, 0);
  }
});

test('D-STEP3 repository prefs roundtrip keeps DB v1 pages store and merges decisionPrefs; abort leaves prior value', async () => {
  // Minimal in-memory IDB stub that supports abort injection
  const backing = new Map();
  const abortedKeys = new Set();
  const fakeIdb = {
    open(name) {
      const req = {};
      queueMicrotask(() => {
        const db = {
          objectStoreNames: { contains: () => true },
          transaction() {
            const tx = { error: null, oncomplete: null, onabort: null };
            tx.objectStore = () => ({
              get(key) {
                const r = { result: undefined };
                queueMicrotask(() => {
                  r.result = backing.get(JSON.stringify(key));
                  if (tx.oncomplete) tx.oncomplete();
                });
                return r;
              },
              put(value, key) {
                queueMicrotask(() => {
                  if (abortedKeys.has(key[1])) {
                    tx.error = new Error('simulated tx abort');
                    if (tx.onabort) tx.onabort();
                    return;
                  }
                  backing.set(JSON.stringify(key), structuredClone(value));
                  if (tx.oncomplete) tx.oncomplete();
                });
                return {};
              },
            });
            return tx;
          },
        };
        req.result = db;
        queueMicrotask(() => req.onsuccess && req.onsuccess());
      });
      return req;
    },
  };
  const repo = createDailyRepository({ indexedDB: fakeIdb });
  const key = buildPageKey('F', pages[0], rulesText);
  const val = [modelBlank('1(1)', 2), modelBlank('1(2)', null)];
  await repo.saveRecord(key, val);
  assert.deepEqual(await repo.loadRecord(key), val);
  abortedKeys.add(pages[0].name);
  await assert.rejects(repo.saveRecord(key, [modelBlank('1(1)', 0)]), /abort/);
  assert.deepEqual(await repo.loadRecord(key), val, 'failed transaction leaves persisted record intact');

  // localStorage prefs JSON corrupt tolerance via readDailyPrefs
  const { readDailyPrefs, writeDailyPrefs } = await import('../public/daily/repository.js');
  const storeMap = new Map();
  const storage = { getItem: (k) => storeMap.get(k) ?? null, setItem: (k, v) => storeMap.set(k, String(v)) };
  writeDailyPrefs('F', mergeDecisionPrefs({ front: 'x' }, { mode: 'fast', threshold: 0.9 }), storage);
  assert.equal(readDailyPrefs('F', storage).decisionPrefs.mode, 'fast');
  storeMap.set(buildPrefsKey('F'), '{broken json');
  assert.deepEqual(readDailyPrefs('F', storage), {}, 'corrupt prefs JSON safely returns empty object');
  void installDailyDomEnvironment;
  void fs;
});
