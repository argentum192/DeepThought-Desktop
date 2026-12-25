import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_AUTO_NEXT_DELAY_SEC,
  createAutoSwitchController,
  evaluateAutoNext,
  formatDelaySecLabel,
  normalizeAutoNextDelaySec,
} from '../public/auto-switch.js';

test('normalizeAutoNextDelaySec clamps, rounds, and falls back safely', () => {
  assert.equal(normalizeAutoNextDelaySec(0), 0);
  assert.equal(normalizeAutoNextDelaySec('0'), 0);
  assert.equal(normalizeAutoNextDelaySec(1.56), 1.6);
  assert.equal(normalizeAutoNextDelaySec(-3), 0);
  assert.equal(normalizeAutoNextDelaySec(99), 30);
  assert.equal(normalizeAutoNextDelaySec(undefined), DEFAULT_AUTO_NEXT_DELAY_SEC);
  assert.equal(normalizeAutoNextDelaySec(''), DEFAULT_AUTO_NEXT_DELAY_SEC);
  assert.equal(normalizeAutoNextDelaySec('abc', 3), 3);

  assert.equal(formatDelaySecLabel(0), '立即');
  assert.equal(formatDelaySecLabel(2), '2秒');
  assert.equal(formatDelaySecLabel(1.5), '1.5秒');
});

test('evaluateAutoNext handles enabled, suppressed, error, unresolved, empty queue, completion, and ready states', () => {
  const base = {
    enabled: true,
    suppressed: false,
    view: 'grade',
    stageMode: 'graded',
    queueLength: 5,
    remainingUngraded: 3,
    completedNormally: true,
    errorCount: 0,
    unresolvedCount: 0,
    pauseOnUnresolved: false,
    delaySec: 2,
  };

  assert.equal(evaluateAutoNext({ ...base, enabled: false }).action, 'skip');
  assert.equal(evaluateAutoNext({ ...base, enabled: false }).reason, 'disabled');

  const suppressed = evaluateAutoNext({ ...base, suppressed: true });
  assert.equal(suppressed.action, 'skip');
  assert.equal(suppressed.reason, 'suppressed');
  assert.ok(suppressed.message.includes('取消'));

  assert.equal(evaluateAutoNext({ ...base, view: 'settings' }).reason, 'wrong_context');
  assert.equal(evaluateAutoNext({ ...base, stageMode: 'inline-edit' }).reason, 'wrong_context');
  assert.equal(evaluateAutoNext({ ...base, completedNormally: false }).reason, 'not_completed');

  // API errors always pause auto-switch
  const errRes = evaluateAutoNext({ ...base, errorCount: 2 });
  assert.equal(errRes.action, 'pause');
  assert.equal(errRes.reason, 'error');
  assert.ok(errRes.message.includes('2'));

  // Unresolved pauses only when pauseOnUnresolved is enabled
  const unresSkip = evaluateAutoNext({ ...base, unresolvedCount: 1, pauseOnUnresolved: false });
  assert.equal(unresSkip.action, 'schedule');
  assert.equal(unresSkip.delayMs, 2000);

  const unresPause = evaluateAutoNext({ ...base, unresolvedCount: 1, pauseOnUnresolved: true });
  assert.equal(unresPause.action, 'pause');
  assert.equal(unresPause.reason, 'unresolved');
  assert.ok(unresPause.message.includes('待核'));

  // Single standalone paper (no queue)
  assert.equal(
    evaluateAutoNext({ ...base, queueLength: 0, remainingUngraded: 0 }).reason,
    'no_queue',
  );

  // All papers graded
  const doneRes = evaluateAutoNext({ ...base, remainingUngraded: 0 });
  assert.equal(doneRes.action, 'done');
  assert.equal(doneRes.reason, 'all_graded');
  assert.ok(doneRes.message.includes('5'));

  // Immediate switch (delaySec = 0)
  const immediate = evaluateAutoNext({ ...base, delaySec: 0 });
  assert.equal(immediate.action, 'schedule');
  assert.equal(immediate.delaySec, 0);
  assert.equal(immediate.delayMs, 0);
});

function createFakeScheduler() {
  let currentMs = 1000;
  let nextId = 1;
  const timers = new Map();

  return {
    now: () => currentMs,
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fn, at: currentMs + Math.max(0, ms) });
      return id;
    },
    clearTimer: (id) => {
      timers.delete(id);
    },
    advance(deltaMs) {
      const target = currentMs + deltaMs;
      while (true) {
        let earliestId = null;
        let earliestAt = Infinity;
        for (const [id, t] of timers.entries()) {
          if (t.at <= target && t.at < earliestAt) {
            earliestAt = t.at;
            earliestId = id;
          }
        }
        if (earliestId === null) break;
        const job = timers.get(earliestId);
        timers.delete(earliestId);
        currentMs = job.at;
        job.fn();
      }
      currentMs = target;
    },
    pendingCount: () => timers.size,
  };
}

test('createAutoSwitchController ticks down and fires onTrigger exactly once', () => {
  const sched = createFakeScheduler();
  const ticks = [];
  const triggers = [];
  const cancels = [];

  const ctrl = createAutoSwitchController({
    setTimer: sched.setTimer,
    clearTimer: sched.clearTimer,
    now: sched.now,
    tickIntervalMs: 500,
    onTick: (info) => ticks.push(info.remainingSec),
    onTrigger: (meta) => triggers.push(meta),
    onCancel: (reason, meta) => cancels.push({ reason, meta }),
  });

  ctrl.schedule(2, { sourceFileKey: 'folder:a.png' });
  assert.equal(ctrl.isActive(), true);
  assert.equal(ctrl.getRemainingMs(), 2000);
  assert.deepEqual(ticks, [2]);

  sched.advance(1100);
  assert.equal(ctrl.isActive(), true);
  assert.equal(triggers.length, 0);
  assert.ok(ticks.includes(1));

  sched.advance(1000);
  assert.equal(ctrl.isActive(), false);
  assert.equal(ctrl.getRemainingMs(), 0);
  assert.equal(triggers.length, 1);
  assert.equal(triggers[0].sourceFileKey, 'folder:a.png');
  assert.equal(cancels.length, 0);
  assert.equal(sched.pendingCount(), 0);
});

test('createAutoSwitchController supports immediate switch (0s) and clean cancellation', () => {
  const sched = createFakeScheduler();
  const triggers = [];
  const cancels = [];

  const ctrl = createAutoSwitchController({
    setTimer: sched.setTimer,
    clearTimer: sched.clearTimer,
    now: sched.now,
    onTrigger: (meta) => triggers.push(meta),
    onCancel: (reason, meta) => cancels.push({ reason, meta }),
  });

  // Cancel prevents trigger
  ctrl.schedule(3, { sourceFileKey: 'folder:p1.png' });
  sched.advance(1000);
  assert.equal(ctrl.cancel('用户手动取消'), true);
  assert.equal(ctrl.cancel('重复取消'), false);
  assert.equal(ctrl.isActive(), false);
  sched.advance(5000);
  assert.equal(triggers.length, 0);
  assert.equal(cancels.length, 1);
  assert.equal(cancels[0].reason, '用户手动取消');
  assert.equal(cancels[0].meta.sourceFileKey, 'folder:p1.png');

  // Re-scheduling replaces earlier timer silently
  ctrl.schedule(3, { sourceFileKey: 'folder:old.png' });
  ctrl.schedule(0, { sourceFileKey: 'folder:instant.png' });
  assert.equal(cancels.length, 1);
  sched.advance(0);
  assert.equal(triggers.length, 1);
  assert.equal(triggers[0].sourceFileKey, 'folder:instant.png');
  assert.equal(ctrl.isActive(), false);
});
