import test from 'node:test';
import assert from 'node:assert/strict';
import { createAutoSwitchController } from '../public/auto-switch.js';
import { createAutoNextManager } from '../public/grading/auto-next.js';
import { createRecordWriter } from '../public/grading/record-writer.js';
import { createFakeClock, flushMicrotasks } from './helpers/deferred.mjs';

function makeRig({ configOverrides = {}, writeFails = false } = {}) {
  const clock = createFakeClock(10000);
  const snap = {
    folderKey: 'DIR_A',
    queueSig: 'a.jpg:1|b.jpg:2',
    activeFileKey: 'folder:a.jpg',
    view: 'grade',
    stageMode: 'graded',
    suppressed: false,
    gradingBusy: false,
    queueLength: 2,
    remainingUngraded: 1,
    folderConfigured: true,
    folderMissing: false,
    dialogsOpen: false,
    unresolved: 0,
    earned: 3,
    max: 3,
    rate: 100,
  };
  const cfg = {
    autoNextAfterGrade: true,
    autoNextDelaySec: 1.5,
    autoNextPauseOnUnresolved: false,
    autoGradeOnOpen: false,
    ...configOverrides,
  };
  let manualRev = 0;
  const pageToken = { tokenId: 1 };
  let pageTokenValid = true;
  const events = { statuses: [], navigations: 0, refreshes: 0, syncs: 0 };
  let addFileOnRefresh = null;

  const writer = createRecordWriter({
    clock,
    post: async () => {
      if (writeFails && rig.writeFailsFlag) throw new Error('disk full');
      return { ok: true };
    },
  });
  void writer; // recreate below with per-body confirmation response

  const realWriter = createRecordWriter({
    clock,
    post: async (url, body) => {
      if (rig.writeFailsFlag) throw new Error('disk full');
      return body.records ? { ok: true, count: body.records.length } : { ok: true, record: body.record };
    },
  });

  let controller = null;
  controller = createAutoSwitchController({
    setTimer: clock.setTimeout,
    clearTimer: clock.clearTimeout,
    now: clock.now,
    onTick: () => events.syncs++,
    onTrigger: (meta) => {
      void manager.handleTrigger(meta);
    },
  });

  const manager = createAutoNextManager({
    controller,
    writer: realWriter,
    getScannerConfig: () => ({ ...cfg }),
    getSnapshot: () => ({ ...snap }),
    getManualRevision: () => manualRev,
    isPageTokenCurrent: (tok) => (tok ? pageTokenValid && tok.tokenId === pageToken.tokenId : true),
    refreshListingOnce: async () => {
      events.refreshes += 1;
      if (addFileOnRefresh) addFileOnRefresh();
      return true;
    },
    onNavigate: async (meta) => {
      events.navigations += 1;
      events.lastNavMeta = meta;
    },
    hooks: {
      onStatus: (m, kind) => events.statuses.push([m, kind]),
      onSyncUi: () => { events.syncs += 1; },
    },
  });

  const rig = {
    clock,
    snap,
    cfg,
    pageToken,
    events,
    controller,
    writer: realWriter,
    writeFailsFlag: writeFails,
    manager,
    addFile(fn) { addFileOnRefresh = fn; },
    bumpManual() { manualRev += 1; controller.cancel('已手动改分'); },
    esc(reason = '用户按 ESC 取消') { controller.cancel(reason); },
    setPageTokenValid(v) { pageTokenValid = v; },
    async runFor(ms) {
      await clock.advance(ms);
      await flushMicrotasks(6);
    },
  };
  return rig;
}

test('A08 1.5s delay waits 1500ms then navigates exactly once after passing identity checks', async () => {
  const rig = makeRig();
  const res = await rig.manager.maybeSchedule({
    completeEvent: { results: [{ id: 'q1', status: 'scored' }] },
    expectedFileKey: 'folder:a.jpg',
    pageToken: rig.pageToken,
    completionId: 'run-1',
  });
  assert.equal(res.scheduled, true);
  assert.equal(res.delayMs, 1500);
  await rig.runFor(1400);
  assert.equal(rig.events.navigations, 0);
  await rig.runFor(200);
  assert.equal(rig.events.navigations, 1);
  await rig.runFor(5000);
  assert.equal(rig.events.navigations, 1);
});

test('A08 0s delay goes through identical trigger checks (passes when valid, blocked when page switched)', async () => {
  const okRig = makeRig({ configOverrides: { autoNextDelaySec: 0 } });
  const r1 = await okRig.manager.maybeSchedule({ completeEvent: { results: [] }, expectedFileKey: 'folder:a.jpg', pageToken: okRig.pageToken, completionId: 'r0' });
  assert.equal(r1.scheduled, true);
  await okRig.runFor(0);
  assert.equal(okRig.events.navigations, 1);

  const switchedRig = makeRig({ configOverrides: { autoNextDelaySec: 0 } });
  await switchedRig.manager.maybeSchedule({ completeEvent: { results: [] }, expectedFileKey: 'folder:a.jpg', pageToken: switchedRig.pageToken, completionId: 'r0b' });
  switchedRig.snap.activeFileKey = 'folder:b.jpg'; // switched before 0ms timer callback runs
  await switchedRig.runFor(0);
  assert.equal(switchedRig.events.navigations, 0);

  const manualRig = makeRig({ configOverrides: { autoNextDelaySec: 0 } });
  await manualRig.manager.maybeSchedule({ completeEvent: { results: [] }, expectedFileKey: 'folder:a.jpg', pageToken: manualRig.pageToken, completionId: 'r0c' });
  manualRig.snap.manualTouched = true;
  // Simulate manual revision without cancelling timer directly (verify handleTrigger's own guard)
  manualRig.bumpManual();
  manualRig.controller.schedule(0, { sourceFileKey: 'folder:a.jpg', manualRevision: -1 });
  await manualRig.runFor(0);
  assert.equal(manualRig.events.navigations, 0);
});

test('A08 ESC cancels countdown so timer never navigates', async () => {
  const rig = makeRig();
  await rig.manager.maybeSchedule({ completeEvent: { results: [] }, expectedFileKey: 'folder:a.jpg', pageToken: rig.pageToken, completionId: 'esc1' });
  assert.equal(rig.controller.isActive(), true);
  rig.esc('已取消本张自动切换');
  assert.equal(rig.controller.isActive(), false);
  await rig.runFor(10000);
  assert.equal(rig.events.navigations, 0);
});

test('A08 manual override, opening another paper, leaving grade view, or reopening invalidates countdown', async () => {
  // Manual override cancels + revision guard
  const r1 = makeRig();
  await r1.manager.maybeSchedule({ completeEvent: { results: [] }, expectedFileKey: 'folder:a.jpg', pageToken: r1.pageToken, completionId: 'm1' });
  r1.bumpManual();
  await r1.runFor(5000);
  assert.equal(r1.events.navigations, 0);

  // Open another paper without explicit cancel (hard race) -> sourceFileKey + pageToken guard blocks
  const r2 = makeRig();
  await r2.manager.maybeSchedule({ completeEvent: { results: [] }, expectedFileKey: 'folder:a.jpg', pageToken: r2.pageToken, completionId: 'm2' });
  r2.snap.activeFileKey = 'folder:other.jpg';
  r2.setPageTokenValid(false);
  await r2.runFor(5000);
  assert.equal(r2.events.navigations, 0);

  // Leave grade view -> cancels timer or trigger guard blocks
  const r3 = makeRig();
  await r3.manager.maybeSchedule({ completeEvent: { results: [] }, expectedFileKey: 'folder:a.jpg', pageToken: r3.pageToken, completionId: 'm3' });
  r3.snap.view = 'settings';
  await r3.runFor(5000);
  assert.equal(r3.events.navigations, 0);
});

test('A08 error questions always pause auto-next even with 0s delay; unresolved pause honors switch', async () => {
  const errRig = makeRig({ configOverrides: { autoNextDelaySec: 0 } });
  const er = await errRig.manager.maybeSchedule({
    completeEvent: { results: [{ id: 'q1', status: 'error', route: 'error' }] },
    expectedFileKey: 'folder:a.jpg',
    pageToken: errRig.pageToken,
    completionId: 'e1',
  });
  assert.equal(er.scheduled, false);
  assert.equal(er.reason, 'error');
  await errRig.runFor(5000);
  assert.equal(errRig.events.navigations, 0);
  assert.equal(errRig.events.refreshes, 0);

  // Unresolved pause ON -> pauses
  const uOn = makeRig({ configOverrides: { autoNextPauseOnUnresolved: true, autoNextDelaySec: 0 } });
  uOn.snap.unresolved = 1;
  const urOn = await uOn.manager.maybeSchedule({ completeEvent: { results: [{ id: 'q1', status: 'review' }] }, expectedFileKey: 'folder:a.jpg', pageToken: uOn.pageToken, completionId: 'u1' });
  assert.equal(urOn.scheduled, false);
  assert.equal(urOn.reason, 'unresolved');

  // Unresolved pause OFF -> schedules (and unresolvedCount>0 so all_graded not triggered even if remaining 0? remainingUngraded 1 here)
  const uOff = makeRig({ configOverrides: { autoNextPauseOnUnresolved: false, autoNextDelaySec: 0 } });
  uOff.snap.unresolved = 1;
  const urOff = await uOff.manager.maybeSchedule({ completeEvent: { results: [{ id: 'q1', status: 'review' }] }, expectedFileKey: 'folder:a.jpg', pageToken: uOff.pageToken, completionId: 'u2' });
  assert.equal(urOff.scheduled, true);
});

test('A08 last-page refresh runs exactly once, picks up newly scanned paper, and duplicate completion never re-enters', async () => {
  const rig = makeRig({ configOverrides: { autoNextDelaySec: 0 } });
  rig.snap.queueLength = 2;
  rig.snap.remainingUngraded = 0;
  rig.addFile(() => {
    rig.snap.queueLength = 3;
    rig.snap.queueSig = 'a.jpg:1|b.jpg:2|c.jpg:3';
    rig.snap.remainingUngraded = 1; // newly scanned ungraded paper arrived
  });

  const res = await rig.manager.maybeSchedule({ completeEvent: { results: [] }, expectedFileKey: 'folder:a.jpg', pageToken: rig.pageToken, completionId: 'last-1' });
  assert.equal(res.scheduled, true);
  assert.equal(rig.events.refreshes, 1);

  // Duplicate completion callback for same run -> no second refresh, no re-schedule
  const dup = await rig.manager.maybeSchedule({ completeEvent: { results: [] }, expectedFileKey: 'folder:a.jpg', pageToken: rig.pageToken, completionId: 'last-1' });
  assert.equal(dup.scheduled, false);
  assert.equal(dup.reason, 'duplicate_completion');
  assert.equal(rig.events.refreshes, 1);

  await rig.runFor(10);
  assert.equal(rig.events.navigations, 1);

  // Also test context change DURING last-page refresh -> no schedule
  const rig2 = makeRig();
  rig2.snap.remainingUngraded = 0;
  rig2.addFile(() => { rig2.snap.activeFileKey = 'folder:switched.jpg'; });
  const res2 = await rig2.manager.maybeSchedule({ completeEvent: { results: [] }, expectedFileKey: 'folder:a.jpg', pageToken: rig2.pageToken, completionId: 'last-2' });
  assert.equal(res2.scheduled, false);
  assert.equal(rig2.events.navigations, 0);
});

test('A08 save failure blocks scheduling and navigation, keeps paper in place, recovery allows next run', async () => {
  const rig = makeRig({ writeFails: true });
  // Put an unwritten record in writer so flush actually attempts and fails
  rig.writer.enqueue('DIR_A', { fileName: 'a.jpg', questions: [{ id: 'q1', score: 3, manualScore: 0 }] });
  const resPromise = rig.manager.maybeSchedule({ completeEvent: { results: [] }, expectedFileKey: 'folder:a.jpg', pageToken: rig.pageToken, completionId: 'sf1' });
  for (let i = 0; i < 30; i += 1) {
    await rig.clock.advance(500);
    await flushMicrotasks(6);
  }
  const res = await resPromise;
  assert.equal(res.scheduled, false);
  assert.equal(res.reason, 'save_failed');
  assert.equal(rig.controller.isActive(), false);
  await rig.runFor(5000);
  assert.equal(rig.events.navigations, 0);
  assert.ok(rig.events.statuses.some(([m]) => String(m).includes('成绩尚未保存')));
  assert.equal(rig.events.refreshes, 0);

  // Recovery: clear failure and flush -> manual retry of auto-next works (new completion id)
  rig.writeFailsFlag = false;
  const res2 = await rig.manager.maybeSchedule({ completeEvent: { results: [] }, expectedFileKey: 'folder:a.jpg', pageToken: rig.pageToken, completionId: 'sf2' });
  assert.equal(res2.scheduled, true);
  await rig.runFor(2000);
  assert.equal(rig.events.navigations, 1);
});

test('A08 auto-next and autoGradeOnOpen switches stay independent; trigger reentrancy guarded', async () => {
  for (const autoGradeOnOpen of [true, false]) {
    const rig = makeRig({ configOverrides: { autoNextAfterGrade: true, autoGradeOnOpen, autoNextDelaySec: 0 } });
    const res = await rig.manager.maybeSchedule({ completeEvent: { results: [] }, expectedFileKey: 'folder:a.jpg', pageToken: rig.pageToken, completionId: 'sw-' + autoGradeOnOpen });
    assert.equal(res.scheduled, true, 'autoGradeOnOpen=' + autoGradeOnOpen + ' must not disable autoNext');
    await rig.runFor(0);
    assert.equal(rig.events.navigations, 1);
  }
  const offRig = makeRig({ configOverrides: { autoNextAfterGrade: false, autoGradeOnOpen: true } });
  const resOff = await offRig.manager.maybeSchedule({ completeEvent: { results: [] }, expectedFileKey: 'folder:a.jpg', pageToken: offRig.pageToken, completionId: 'off1' });
  assert.equal(resOff.scheduled, false);
  assert.equal(resOff.reason, 'disabled');
  assert.equal(offRig.events.refreshes, 0);
});

test('A08 unsaved pending write appearing during countdown prevents timer-trigger navigation', async () => {
  const rig = makeRig();
  await rig.manager.maybeSchedule({ completeEvent: { results: [] }, expectedFileKey: 'folder:a.jpg', pageToken: rig.pageToken, completionId: 'late-w' });
  // A new unsaved edit enqueued during countdown (and timer not cancelled)
  rig.writer.enqueue('DIR_A', { fileName: 'a.jpg', questions: [{ id: 'q1', manualScore: 0 }] });
  await rig.clock.advance(1490); // right before countdown, debounce still 250ms? advance to fire flush
  await rig.runFor(30); // debounce 250ms timer at +250 fires drain -> post fails? post succeeds here so flushes cleanly!
  // Force writer to still have pending by failing post:
  const rig2 = makeRig({ writeFails: true });
  await rig2.manager.maybeSchedule({ completeEvent: { results: [] }, expectedFileKey: 'folder:a.jpg', pageToken: rig2.pageToken, completionId: 'late-w2' });
  // Use manual flush check via handleTrigger directly while writer has pending
  rig2.writer.enqueue('DIR_A', { fileName: 'a.jpg', questions: [{ id: 'q1', manualScore: 0 }] });
  const triggered = await rig2.manager.handleTrigger({ sourceFileKey: 'folder:a.jpg', manualRevision: 0 });
  assert.equal(triggered, false);
  assert.equal(rig2.events.navigations, 0);
});
