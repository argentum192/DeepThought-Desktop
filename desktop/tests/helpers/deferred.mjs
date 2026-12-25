// Deterministic async primitives for desktop refactor tests.
// No real timers or network are used unless explicitly requested.

export function createDeferred() {
  let resolve;
  let reject;
  let settled = false;
  const promise = new Promise((res, rej) => {
    resolve = (value) => {
      settled = true;
      res(value);
    };
    reject = (err) => {
      settled = true;
      rej(err);
    };
  });
  return {
    promise,
    resolve,
    reject,
    get settled() {
      return settled;
    },
  };
}

/**
 * Manually advanceable timer + clock implementation.
 * Compatible with setTimeout/clearTimeout/setInterval/clearInterval and Date.now injection.
 */
export function createFakeClock(startMs = 0) {
  let currentMs = startMs;
  let nextId = 1;
  const timers = new Map();

  function schedule(fn, delayMs, interval, args) {
    const id = nextId++;
    const delay = Math.max(0, Number(delayMs) || 0);
    timers.set(id, {
      id,
      fn,
      args,
      interval,
      at: currentMs + delay,
    });
    return id;
  }

  const setTimeoutFn = (fn, ms, ...args) => schedule(fn, ms, 0, args);
  const setIntervalFn = (fn, ms, ...args) => schedule(fn, ms, Math.max(1, Number(ms) || 1), args);
  const clearTimer = (id) => {
    timers.delete(id);
  };

  async function flushMicrotasks(turns = 4) {
    for (let i = 0; i < turns; i += 1) {
      await Promise.resolve();
    }
  }

  async function runDue() {
    // Fire all timers whose deadline has been reached, in chronological order.
    while (true) {
      let earliest = null;
      for (const timer of timers.values()) {
        if (timer.at <= currentMs && (!earliest || timer.at < earliest.at || (timer.at === earliest.at && timer.id < earliest.id))) {
          earliest = timer;
        }
      }
      if (!earliest) break;
      if (earliest.interval > 0) {
        earliest.at = currentMs + earliest.interval;
      } else {
        timers.delete(earliest.id);
      }
      earliest.fn(...earliest.args);
      await flushMicrotasks();
    }
  }

  return {
    now: () => currentMs,
    DateNow: () => currentMs,
    setTimeout: setTimeoutFn,
    clearTimeout: clearTimer,
    setInterval: setIntervalFn,
    clearInterval: clearTimer,
    flushMicrotasks,
    async advance(deltaMs) {
      await flushMicrotasks();
      const target = currentMs + Math.max(0, Number(deltaMs) || 0);
      while (true) {
        await flushMicrotasks();
        let nextAt = Infinity;
        for (const t of timers.values()) {
          if (t.at <= target && t.at < nextAt) nextAt = t.at;
        }
        if (nextAt === Infinity) break;
        currentMs = nextAt;
        await runDue();
      }
      currentMs = target;
      await runDue();
    },
    async runAll(maxSteps = 1000) {
      let steps = 0;
      await flushMicrotasks();
      while (timers.size > 0) {
        if (steps++ >= maxSteps) throw new Error('Fake clock runAll exceeded maxSteps (possible infinite loop)');
        let nextAt = Infinity;
        for (const t of timers.values()) {
          if (t.at < nextAt) nextAt = t.at;
        }
        currentMs = Math.max(currentMs, nextAt);
        await runDue();
        await flushMicrotasks();
      }
    },
    pendingCount: () => timers.size,
  };
}

export const flushMicrotasks = (turns = 4) =>
  new Promise((resolve) => {
    let count = turns;
    const step = () => {
      count -= 1;
      if (count <= 0) resolve();
      else queueMicrotask(step);
    };
    queueMicrotask(step);
  });
