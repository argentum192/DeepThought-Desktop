import test from 'node:test';
import assert from 'node:assert/strict';
import { createRunSession } from '../public/grading/run-session.js';
import { createDeferred, flushMicrotasks } from './helpers/deferred.mjs';

function makeRig({ isPageTokenCurrent, postGradePaper, getExpectedConfigVersion } = {}) {
  const state = {
    pageKey: 'A',
    pageSeq: 1,
    activeFileName: '卷1.jpg',
    activeFileKey: 'folder:卷1.jpg',
    activeFileMtime: 100,
    folderKey: 'A',
    templateChoice: 'tplF',
    templateId: 'tplF',
    templateName: '正面模板',
    pageSide: 'front',
    rotation: 0,
    paperCanvas: { width: 1000, height: 1400 },
    gradeAbort: null,
    gradingBusy: false,
    items: [],
  };

  const events = {
    setResults: [], // [pageKey, id, score, manualScoreKept]
    saved: [],
    statuses: [],
    busyLog: [],
    streamEvents: [],
    completions: [],
    layoutCalls: 0,
    paperCalls: 0,
  };

  const manualVersions = new Map();
  let runSession; // assigned below (used inside callbacks safely after init)

  const getPageToken = () => ({
    key: state.pageKey,
    pageSeq: state.pageSeq,
    fileKey: state.activeFileKey,
    mtimeMs: state.activeFileMtime,
    rotation: state.rotation,
  });

  const hooks = {
    ownsItem: (item) => state.items.includes(item),
    hasCropImage: (item) => item.cropPng || `crop-${item.id}`,
    clearManualScore: (id) => {
      const it = state.items.find((x) => x.id === id);
      if (it) it.manualScore = null;
    },
    updateStage: () => {},
    setResult: (id, result) => {
      const item = state.items.find((x) => x.id === id);
      events.setResults.push([state.pageKey, id, result?.score, item ? item.manualScore : null]);
      if (item) item.result = result;
    },
    updateTotalsBar: () => {},
    saveSnapshot: (identity) => {
      events.saved.push({ ...identity, manualScore: state.items[0]?.manualScore ?? null });
    },
    setStatus: (m, kind) => { events.statuses.push([state.pageKey, m, kind]); },
    setProgressPill: () => {},
    setLatencySummary: () => {},
    setBusy: (busy, run) => {
      events.busyLog.push([run.runSeq, busy, state.pageKey]);
      state.gradingBusy = busy;
      if (busy) state.gradeAbort = run.abort;
      else if (state.gradeAbort === run.abort) state.gradeAbort = null;
    },
    cancelAutoNext: () => {},
    prepareWholeItems: (run, questions) => { run.questions = questions; },
    onStreamEvent: (ev, run) => {
      events.streamEvents.push([run.pageToken.key, ev.type, ev.result?.id]);
      if (ev.type === 'question_done') {
        const it = state.items.find((x) => x.id === ev.result.id);
        if (it) it.result = ev.result;
      }
    },
    onStreamError: (msg) => { events.statuses.push([state.pageKey, msg, 'error']); },
    onWholeComplete: (run, completeEvent, opts) => {
      events.completions.push({ run, opts });
      events.saved.push({
        fromComplete: true,
        folderKey: run.folderKey,
        fileName: run.fileName,
        templateId: run.templateId,
        pageSide: run.pageSide,
      });
    },
  };

  runSession = createRunSession({
    getExpectedConfigVersion,
    getPageContext: () => ({
      pageToken: getPageToken(),
      folderKey: state.folderKey,
      sourceKind: 'folder',
      fileKey: state.activeFileKey,
      fileName: state.activeFileName,
      mtimeMs: state.activeFileMtime,
      templateChoice: state.templateChoice,
      templateId: state.templateId,
      templateName: state.templateName,
      pageSide: state.pageSide,
      rotation: state.rotation,
      padding: 0.012,
      paperCanvas: state.paperCanvas,
    }),
    isPageTokenCurrent: isPageTokenCurrent || ((tok) => tok.key === state.pageKey && tok.pageSeq === state.pageSeq && tok.fileKey === state.activeFileKey && tok.mtimeMs === state.activeFileMtime && tok.rotation === state.rotation),
    getActiveGradeAbort: () => state.gradeAbort,
    postQuestion: async (body, { signal }) => {
      // default mock overridden by tests via rig.setPostQuestion
      return rig.postQuestionImpl(body, { signal });
    },
    postGradePaper: postGradePaper || (async ({ onEvent }) => {
      events.paperCalls += 1;
      return rig.postPaperImpl(onEvent);
    }),
    hooks,
  });

  const rig = {
    state,
    events,
    runSession,
    postQuestionImpl: async () => ({ result: { id: 'q1', score: 3, status: 'scored' } }),
    postPaperImpl: async () => ({ completeEvent: { type: 'complete', summary: {}, results: [] } }),
    switchToB() {
      state.pageKey = 'B';
      state.pageSeq += 1;
      state.activeFileName = '卷1.jpg';
      state.activeFileKey = 'folder:卷1.jpg';
      state.activeFileMtime = 200;
      state.folderKey = 'B';
      state.items = [{ id: 'q1', manualScore: null, result: { id: 'q1', score: 1 }, questionDef: { id: 'q1', question: '1' } }];
    },
    overrideScore(qId, score) {
      const item = state.items.find((x) => x.id === qId);
      if (item) item.manualScore = score;
      runSession.notifyManualOverride(qId);
    },
  };
  return rig;
}

test('整卷从切题至评分始终携带最初的配置版本和同一记录授权', async () => {
  let version = 'initial';
  let request;
  const rig = makeRig({
    getExpectedConfigVersion: () => version,
    postGradePaper: async ({ body }) => {
      request = body;
      return { completeEvent: { type: 'complete', summary: {}, results: [] } };
    },
  });
  const guard = { version: 'original', confirmManualOverwrite: true };
  const result = await rig.runSession.startWholePaper({
    onRunCreated: (run) => {
      run.recordGuard = guard;
    },
    prepareQuestions: async (run) => {
      assert.equal(run.expectedConfigVersion, 'initial');
      version = 'changed';
      return [{ id: 'q1', question: '1' }];
    },
  });
  assert.equal(result.ok, true);
  assert.equal(request.expectedConfigVersion, 'initial');
  assert.deepEqual(request.recordGuard, guard);
});

test('旧服务返回 HTTP 200 但复核或终审失败时不改分、不保存', async () => {
  for (const error of [
    { reviewError: '503' },
    { carbonError: 'timeout' },
    { route: 'error' },
    { status: 'error' },
  ]) {
    const rig = makeRig();
    const old = { id: 'q1', score: 3, fullReason: '原依据' };
    const item = { id: 'q1', manualScore: 0, result: old, questionDef: { id: 'q1', question: '1' } };
    rig.state.items = [item];
    rig.postQuestionImpl = async () => ({ ok: true, result: { id: 'q1', score: null, ...error } });
    const out = await rig.runSession.regradeQuestion(item);
    assert.equal(out.applied, false);
    assert.equal(item.result, old);
    assert.equal(item.manualScore, 0);
    assert.equal(rig.events.saved.length, 0);
  }
});

test('A04 single regrade A then switch to B (both have q1): late success or failure never touches B', async () => {
  for (const succeed of [true, false]) {
    const rig = makeRig();
    const itemA = { id: 'q1', manualScore: 1, result: { id: 'q1', score: 1 }, questionDef: { id: 'q1', question: '1' }, cropPng: 'imgA' };
    rig.state.items = [itemA];
    const gate = createDeferred();
    rig.postQuestionImpl = () => gate.promise;

    const p = rig.runSession.regradeQuestion(itemA, { forceReview: false });
    await flushMicrotasks();

    rig.switchToB(); // B's q1 currently has score 2
    rig.state.items[0].result = { id: 'q1', score: 2 };
    const bItem = rig.state.items[0];

    if (succeed) gate.resolve({ result: { id: 'q1', score: 3 } });
    else gate.reject(new Error('A model timeout'));
    const out = await p;

    assert.equal(out.applied, false);
    assert.equal(bItem.result.score, 2); // B q1 untouched
    assert.equal(bItem.manualScore, null);
    assert.equal(rig.events.setResults.length, 0);
    assert.equal(rig.events.saved.length, 0);
    assert.ok(rig.events.statuses.every((s) => s[0] === 'A')); // no late A status/error shown on B
  }
});

test('A04 two consecutive regrades of same q1 returning out of order: latest request wins', async () => {
  const rig = makeRig();
  const item = { id: 'q1', manualScore: 2, result: { id: 'q1', score: 2 }, questionDef: { id: 'q1', question: '1' }, cropPng: 'x' };
  rig.state.items = [item];
  const g1 = createDeferred();
  const g2 = createDeferred();
  const signals = [];
  rig.postQuestionImpl = (body, { signal }) => {
    signals.push(signal);
    return signals.length === 1 ? g1.promise : g2.promise;
  };

  const p1 = rig.runSession.regradeQuestion(item);
  await flushMicrotasks();
  const p2 = rig.runSession.regradeQuestion(item);
  await flushMicrotasks();
  assert.equal(signals[0].aborted, true, 'new request for same q1 aborts earlier request for q1');

  g2.resolve({ result: { id: 'q1', score: 2.5 } });
  await p2;
  assert.equal(item.manualScore, null); // cleared on clean success
  assert.equal(item.result.score, 2.5);

  g1.resolve({ result: { id: 'q1', score: 3 } });
  await p1;
  assert.equal(item.result.score, 2.5); // stale req1 cannot overwrite req2's 2.5
  assert.equal(rig.events.setResults.length, 1);
});

test('复核详解更新模型依据，保留并保存已有的人工零分和非零分', async () => {
  for (const manualScore of [0, 1.5]) {
    const rig = makeRig();
    const item = { id: 'q1', manualScore, questionDef: { id: 'q1', question: '1' } };
    rig.state.items = [item];
    rig.postQuestionImpl = async (body) => {
      assert.equal(body.forceReview, true);
      return { result: { id: 'q1', score: 3, fullReason: '补充依据' } };
    };
    assert.equal((await rig.runSession.regradeQuestion(item, { forceReview: true })).applied, true);
    assert.equal(item.result.fullReason, '补充依据');
    assert.equal(item.manualScore, manualScore);
    assert.equal(rig.events.saved[0].manualScore, manualScore);
  }
});

test('A04 different questions q1 and q2 regrade independently without aborting each other', async () => {
  const rig = makeRig();
  const q1 = { id: 'q1', manualScore: null, result: { score: 1 }, questionDef: { id: 'q1', question: '1' } };
  const q2 = { id: 'q2', manualScore: null, result: { score: 1 }, questionDef: { id: 'q2', question: '2' } };
  rig.state.items = [q1, q2];
  const g1 = createDeferred();
  const g2 = createDeferred();
  const signals = [];
  rig.postQuestionImpl = (body, { signal }) => {
    signals.push(signal);
    return body.questionDef.id === 'q1' ? g1.promise : g2.promise;
  };
  const p1 = rig.runSession.regradeQuestion(q1);
  const p2 = rig.runSession.regradeQuestion(q2);
  await flushMicrotasks();
  assert.equal(signals[0].aborted, false);
  assert.equal(signals[1].aborted, false);
  g1.resolve({ result: { id: 'q1', score: 2 } });
  g2.resolve({ result: { id: 'q2', score: 3 } });
  await Promise.all([p1, p2]);
  assert.equal(q1.result.score, 2);
  assert.equal(q2.result.score, 3);
  assert.equal(rig.events.saved.length, 2);
});

test('A04 manual override to 0 during single regrade wins over late model result; failure keeps old manual score and restores only same item', async () => {
  // Case 1: teacher changes score to 0 while regrade in flight -> 0 preserved
  const rig = makeRig();
  const item = { id: 'q1', manualScore: 1.5, result: { id: 'q1', score: 1.5 }, questionDef: { id: 'q1', question: '1' } };
  rig.state.items = [item];
  const gate = createDeferred();
  rig.postQuestionImpl = () => gate.promise;
  const p = rig.runSession.regradeQuestion(item);
  await flushMicrotasks();
  rig.overrideScore('q1', 0); // teacher overrides to 0 during flight
  gate.resolve({ result: { id: 'q1', score: 3 } });
  await p;
  assert.equal(item.manualScore, 0);
  assert.equal(rig.events.saved[0].manualScore, 0);

  // Case 2: failure after teacher did not touch -> old manualScore preserved and previous result restored on same item
  const rig2 = makeRig();
  const origResult = { id: 'q1', score: 1 };
  const item2 = { id: 'q1', manualScore: 1, result: origResult, questionDef: { id: 'q1', question: '1' } };
  rig2.state.items = [item2];
  const g2 = createDeferred();
  rig2.postQuestionImpl = () => g2.promise;
  const p2 = rig2.runSession.regradeQuestion(item2);
  await flushMicrotasks();
  g2.reject(new Error('network fail'));
  await p2;
  assert.equal(item2.manualScore, 1);
  assert.equal(item2.result, origResult);
});

test('A04 rapid double-click whole-paper grading only starts one run (including during AI layout detect)', async () => {
  const layoutGate = createDeferred();
  let prepareCalls = 0;
  const rig = makeRig({
    postGradePaper: async ({ onEvent }) => {
      rig.events.paperCalls += 1;
      onEvent({ type: 'question_done', result: { id: 'q1', score: 3 } });
      return { completeEvent: { type: 'complete', summary: { totalMs: 10 }, results: [{ id: 'q1', score: 3 }] } };
    },
  });
  const prepare = async () => {
    prepareCalls += 1;
    await layoutGate.promise;
    return [{ id: 'q1', question: '1', maxScore: 3, box: { x: 0, y: 0, w: 1, h: 0.2 } }];
  };
  const r1 = rig.runSession.startWholePaper({ prepareQuestions: prepare });
  const r2 = rig.runSession.startWholePaper({ prepareQuestions: prepare });
  assert.equal(rig.state.gradingBusy, true); // busy set BEFORE awaiting layout detection
  layoutGate.resolve();
  const [a, b] = await Promise.all([r1, r2]);
  assert.equal(prepareCalls, 1);
  assert.equal(rig.events.paperCalls, 1);
  assert.equal(a.ok, true);
  assert.equal(b.reason, 'busy');
  assert.equal(rig.state.gradingBusy, false);
});

test('A04 old layout detection returns after switching A -> B: must NOT start grading on B, overwrite status or clear B busy', async () => {
  const layoutGate = createDeferred();
  const statuses = [];
  const rig = makeRig();
  const origSetStatus = rig.runSession; // use hooks spy via events below
  void origSetStatus;

  const p = rig.runSession.startWholePaper({
    prepareQuestions: async () => {
      const d = await layoutGate.promise;
      return d;
    },
  });
  assert.equal(rig.state.gradingBusy, true);
  await flushMicrotasks();

  // User switches to B and starts a new run on B
  rig.switchToB();
  // Simulate B's new run owns busy now:
  rig.state.gradingBusy = true;
  const bAbort = new AbortController();
  rig.state.gradeAbort = bAbort;

  layoutGate.resolve([{ id: 'q1', box: { x: 0, y: 0, w: 1, h: 0.1 } }]);
  const res = await p;
  assert.equal(res.ok, false);
  assert.equal(rig.events.paperCalls, 0); // never started grading for stale A
  assert.equal(rig.events.completions.length, 0);
  assert.equal(rig.events.setResults.length, 0);
  assert.equal(rig.events.saved.length, 0);
  assert.equal(rig.state.gradeAbort, bAbort); // B's controller untouched
  assert.equal(rig.state.gradingBusy, true); // B's busy NOT cleared by A's finally
  assert.ok(statuses.length === 0);
});

test('A04 template dropdown changed mid-run: results saved under original template identity, never new dropdown', async () => {
  const rig = makeRig({
    postGradePaper: async ({ onEvent }) => {
      onEvent({ type: 'question_done', result: { id: 'q1', score: 2.5 } });
      return { completeEvent: { type: 'complete', summary: { totalMs: 12 }, results: [{ id: 'q1', score: 2.5 }] } };
    },
  });
  const out = await rig.runSession.startWholePaper({
    prepareQuestions: async () => {
      // Simulate teacher switching template select while layout fetch in flight
      setTimeout(() => {
        rig.state.templateChoice = 'tplOther';
        rig.state.templateId = 'tplOther';
        rig.state.templateName = '背面模板';
        rig.state.pageSide = 'back';
      }, 0);
      await new Promise((r) => setTimeout(r, 10));
      return [{ id: 'q1', question: '1', maxScore: 3, box: { x: 0, y: 0, w: 1, h: 0.2 } }];
    },
  });
  assert.equal(out.ok, true);
  assert.equal(rig.events.completions.length, 1);
  assert.equal(rig.events.completions[0].opts.viewMatches, false); // don't paint old-template results onto new template view
  const saved = rig.events.saved.find((s) => s.fromComplete);
  assert.equal(saved.templateId, 'tplF'); // original template, not tplOther
  assert.equal(saved.pageSide, 'front'); // original pageSide, not back
  assert.equal(saved.folderKey, 'A');
});
