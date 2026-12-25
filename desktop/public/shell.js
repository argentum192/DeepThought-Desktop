// Application shell lifecycle: binds event groups with disposers, tracks intervals/timeouts,
// closes dialogs and cleans window/document listeners on dispose; supports init -> dispose -> init.

export function createBindingCollector() {
  const removers = [];
  let disposed = false;
  return {
    on(el, ev, fn, opts) {
      if (!el || disposed) return fn;
      el.addEventListener(ev, fn, opts);
      removers.push(() => el.removeEventListener?.(ev, fn, opts));
      return fn;
    },
    add(disposeFn) {
      if (typeof disposeFn === 'function') removers.push(disposeFn);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const r of removers.splice(0).reverse()) {
        try {
          r();
        } catch {}
      }
    },
  };
}

export function resolveInitialView(hash = '', fallback = 'grade') {
  if (hash === '#daily') return 'daily';
  if (hash === '#grade') return 'grade';
  if (/^#settings(?:\/|$)/.test(hash)) return 'settings';
  if (hash === '#templates') return 'templates';
  return fallback;
}

export function handleShellKeydown(e, ctx = {}) {
  if (ctx.view !== 'grade') return false;
  if (ctx.dialogsOpen) return false;
  const ignoreTags = ['INPUT', 'TEXTAREA', 'SELECT'];
  if (e.code === 'Space' && ['BUTTON', 'SUMMARY'].includes(ctx.targetTag)) return false;
  if (ignoreTags.includes(ctx.activeElementTag) || ignoreTags.includes(ctx.targetTag)) return false;

  if (e.code === 'Space') {
    e.preventDefault();
    if (ctx.stageMode === 'preview' && ctx.hasPaperCanvas) {
      ctx.onGradeCurrent?.();
    } else if (ctx.stageMode === 'graded') {
      ctx.onNextPaper?.();
    }
    return true;
  }
  if (e.code === 'ArrowLeft' || e.code === 'PageUp') {
    if (ctx.queueLength > 1) {
      e.preventDefault();
      ctx.onNavigate?.(-1);
      return true;
    }
    return false;
  }
  if (e.code === 'ArrowRight' || e.code === 'PageDown') {
    if (ctx.queueLength > 1) {
      e.preventDefault();
      ctx.onNavigate?.(1);
      return true;
    }
    return false;
  }
  if (e.code === 'Escape') {
    if (ctx.onCancelAutoNext?.({ reason: '已取消本张自动切换，可继续核分（按 Space 进入下一份）。' })) {
      return true;
    }
    ctx.onClosePopover?.();
    if (ctx.stageMode === 'inline-edit') ctx.onExitInlineEdit?.();
    return true;
  }
  return false;
}

export function createShell({
  getElement = () => null,
  doc = globalThis.document,
  win = globalThis.window,
  boot = null,
  groups = [],
  onCleanup = [],
  dialogIds = ['cropPreviewDialog', 'exportScoreDialog'],
  timers = null,
} = {}) {
  const t = timers || {
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (id) => clearInterval(id),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
  };

  const groupMap = new Map();
  for (const g of groups) {
    if (g && typeof g.bind === 'function') groupMap.set(g.name || `group-${groupMap.size}`, g.bind);
    else if (typeof g === 'function') groupMap.set(`group-${groupMap.size}`, g);
  }

  let initialized = false;
  let generation = 0;
  let bootPromise = null;
  let groupDisposers = [];
  const intervalIds = new Set();
  const timeoutIds = new Set();

  function setIntervalTracked(fn, ms) {
    const id = t.setInterval(fn, ms);
    intervalIds.add(id);
    return id;
  }

  function setTimeoutTracked(fn, ms) {
    const id = t.setTimeout(fn, ms);
    timeoutIds.add(id);
    return id;
  }

  function normalizeDisposer(result) {
    if (typeof result === 'function') return result;
    if (result && typeof result.dispose === 'function') return () => result.dispose();
    if (Array.isArray(result)) return () => result.forEach((fn) => { try { fn(); } catch {} });
    return null;
  }

  function bindRegisteredGroups() {
    const gen = generation;
    const ctx = {
      getElement,
      doc,
      win,
      setInterval: setIntervalTracked,
      setTimeout: setTimeoutTracked,
      isDisposed: () => !initialized || gen !== generation,
    };
    for (const [name, binder] of groupMap.entries()) {
      try {
        const d = normalizeDisposer(binder(ctx));
        if (d) groupDisposers.push(d);
      } catch (err) {
        console.error(`[shell] group ${name} bind failed:`, err?.message || err);
      }
    }
    return ctx;
  }

  function init() {
    if (initialized) return bootPromise || Promise.resolve(false);
    initialized = true;
    generation += 1;
    groupDisposers = [];
    intervalIds.clear();
    timeoutIds.clear();
    const ctx = bindRegisteredGroups();
    const gen = generation;
    bootPromise = (async () => {
      if (!initialized || gen !== generation) return false;
      if (typeof boot === 'function') await boot(ctx);
      return initialized && gen === generation;
    })();
    return bootPromise;
  }

  function dispose() {
    if (!initialized) return false;
    initialized = false;
    generation += 1;

    for (const id of intervalIds) {
      try { t.clearInterval(id); } catch {}
    }
    intervalIds.clear();
    for (const id of timeoutIds) {
      try { t.clearTimeout(id); } catch {}
    }
    timeoutIds.clear();

    for (const d of groupDisposers.splice(0).reverse()) {
      try { d(); } catch {}
    }

    for (const fn of onCleanup) {
      try { fn(); } catch {}
    }

    for (const id of dialogIds) {
      const dlg = getElement(id);
      if (dlg?.open && typeof dlg.close === 'function') {
        try { dlg.close(); } catch {}
      }
    }
    bootPromise = null;
    return true;
  }

  return {
    init,
    dispose,
    isInitialized: () => initialized,
    registerGroup(name, binder) {
      groupMap.set(name, binder);
      if (initialized) {
        const gen = generation;
        const ctx = {
          getElement, doc, win,
          setInterval: setIntervalTracked,
          setTimeout: setTimeoutTracked,
          isDisposed: () => !initialized || gen !== generation,
        };
        const d = normalizeDisposer(binder(ctx));
        if (d) groupDisposers.push(d);
      }
    },
    setInterval: setIntervalTracked,
    setTimeout: setTimeoutTracked,
    getDebugState: () => ({
      initialized,
      generation,
      groupCount: groupDisposers.length,
      intervals: intervalIds.size,
      timeouts: timeoutIds.size,
    }),
  };
}
