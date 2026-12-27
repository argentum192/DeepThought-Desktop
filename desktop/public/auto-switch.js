// Pure, isomorphic auto-switch decision engine & countdown controller
// shared between desktop backend config validation (Node.js) and frontend workbench (Browser).

export const AUTO_NEXT_DELAY_MIN = 0;
export const AUTO_NEXT_DELAY_MAX = 30;
export const DEFAULT_AUTO_NEXT_DELAY_SEC = 2;

export function normalizeAutoNextDelaySec(val, fallback = DEFAULT_AUTO_NEXT_DELAY_SEC) {
  if (val === undefined || val === null || val === '') return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.max(AUTO_NEXT_DELAY_MIN, Math.min(AUTO_NEXT_DELAY_MAX, n));
  return Math.round(clamped * 10) / 10;
}

export function formatDelaySecLabel(sec) {
  const n = normalizeAutoNextDelaySec(sec);
  if (n <= 0) return '立即';
  return Number.isInteger(n) ? `${n}秒` : `${n.toFixed(1)}秒`;
}

/**
 * Decide whether finishing a paper grading run should automatically switch to the next paper.
 */
export function evaluateAutoNext({
  enabled = false,
  suppressed = false,
  view = 'grade',
  stageMode = 'graded',
  queueLength = 0,
  remainingUngraded = 0,
  pendingPages = 0,
  completedNormally = false,
  errorCount = 0,
  unresolvedCount = 0,
  pauseOnUnresolved = false,
  delaySec = DEFAULT_AUTO_NEXT_DELAY_SEC,
} = {}) {
  if (!enabled) {
    return { action: 'skip', reason: 'disabled', message: '' };
  }
  if (suppressed) {
    return {
      action: 'skip',
      reason: 'suppressed',
      message: '已取消本张自动切换，停留在当前试卷（按 Space 进入下一份）。',
    };
  }
  if (view !== 'grade' || stageMode !== 'graded') {
    return { action: 'skip', reason: 'wrong_context', message: '' };
  }
  if (!completedNormally) {
    return { action: 'skip', reason: 'not_completed', message: '' };
  }
  if (errorCount > 0) {
    return {
      action: 'pause',
      reason: 'error',
      message: `存在 ${errorCount} 道题接口评分异常，已暂停自动切换，请核对或重试。`,
    };
  }
  if (pauseOnUnresolved && unresolvedCount > 0) {
    return {
      action: 'pause',
      reason: 'unresolved',
      message: `检测到 ${unresolvedCount} 道“待核”题目，已暂停自动切换，请确认定分后按 Space 进入下一份。`,
    };
  }
  if (queueLength <= 0) {
    return { action: 'skip', reason: 'no_queue', message: '' };
  }
  if (remainingUngraded <= 0) {
    return {
      action: 'done',
      reason: 'all_graded',
      message: `已评 ${queueLength} 页${pendingPages ? `，其中 ${pendingPages} 页待核` : '，定分完成'}，自动切换已结束。`,
    };
  }

  const normalizedDelay = normalizeAutoNextDelaySec(delaySec);
  return {
    action: 'schedule',
    reason: 'ready',
    delaySec: normalizedDelay,
    delayMs: Math.round(normalizedDelay * 1000),
    message: '',
  };
}

/**
 * Manage a single cancellable countdown timer before triggering the next-paper switch.
 * Injectable timer primitives keep unit tests fast and deterministic.
 */
export function createAutoSwitchController({
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
  now = () => Date.now(),
  tickIntervalMs = 200,
  onTick = () => {},
  onTrigger = () => {},
  onCancel = () => {},
} = {}) {
  let active = false;
  let deadline = 0;
  let totalMs = 0;
  let currentMeta = null;
  let triggerTimerId = null;
  let tickTimerId = null;
  let seq = 0;

  function clearInternalTimers() {
    if (triggerTimerId !== null) {
      clearTimer(triggerTimerId);
      triggerTimerId = null;
    }
    if (tickTimerId !== null) {
      clearTimer(tickTimerId);
      tickTimerId = null;
    }
  }

  function schedule(delaySec, meta = {}) {
    clearInternalTimers();
    const runSeq = ++seq;
    const sec = normalizeAutoNextDelaySec(delaySec);
    const delayMs = Math.round(sec * 1000);
    active = true;
    totalMs = delayMs;
    deadline = now() + delayMs;
    currentMeta = meta;

    if (delayMs <= 0) {
      onTick({ remainingMs: 0, remainingSec: 0, totalMs: 0, meta });
      triggerTimerId = setTimer(() => {
        if (!active || runSeq !== seq) return;
        clearInternalTimers();
        active = false;
        const firedMeta = currentMeta;
        currentMeta = null;
        onTrigger(firedMeta);
      }, 0);
      return;
    }

    const emitTick = () => {
      if (!active || runSeq !== seq) return;
      const remainingMs = Math.max(0, deadline - now());
      const remainingSec = Math.ceil(remainingMs / 1000);
      onTick({ remainingMs, remainingSec, totalMs, meta });
      if (remainingMs > 0) {
        const nextWait = Math.min(tickIntervalMs, remainingMs);
        tickTimerId = setTimer(emitTick, nextWait);
      }
    };

    emitTick();

    triggerTimerId = setTimer(() => {
      if (!active || runSeq !== seq) return;
      clearInternalTimers();
      active = false;
      const firedMeta = currentMeta;
      currentMeta = null;
      onTrigger(firedMeta);
    }, delayMs);
  }

  function cancel(reason = '') {
    if (!active) return false;
    clearInternalTimers();
    active = false;
    const prevMeta = currentMeta;
    currentMeta = null;
    deadline = 0;
    totalMs = 0;
    onCancel(reason, prevMeta);
    return true;
  }

  return {
    schedule,
    cancel,
    isActive() {
      return active;
    },
    getRemainingMs() {
      if (!active) return 0;
      return Math.max(0, deadline - now());
    },
    getMeta() {
      return currentMeta;
    },
  };
}
