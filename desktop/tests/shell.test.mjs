import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createShell,
  createBindingCollector,
  handleShellKeydown,
  resolveInitialView,
} from '../public/shell.js';
import { ScoreOverlay } from '../public/overlay.js';

function makeEventTarget(tagName = 'DIV') {
  const listeners = new Map();
  return {
    tagName,
    open: false,
    listeners,
    count(type) {
      return (listeners.get(type) || []).length;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = listeners.get(type) || [];
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    dispatch(type, ev = {}) {
      for (const fn of [...(listeners.get(type) || [])]) {
        fn({ target: this, code: '', preventDefault() {}, ...ev });
      }
    },
    close() {
      this.open = false;
    },
  };
}

test('B07 shell init -> dispose -> init sends exactly one request per click and cleans doc/win/timers/dialogs', async () => {
  const prevDoc = globalThis.document;
  const fakeDoc = makeEventTarget('BODY');
  fakeDoc.activeElement = { tagName: 'BODY' };
  globalThis.document = fakeDoc;

  try {
    const winTarget = makeEventTarget('WINDOW');
    const button = makeEventTarget('BUTTON');
    const dlg = makeEventTarget('DIALOG');
    dlg.open = true;
    const elMap = { btnClick: button, testDialog: dlg };
    const getElement = (id) => elMap[id] || null;

    // Rebindable ScoreOverlay global listeners managed by a shell group.
    const overlay = new ScoreOverlay({ layerEl: null, popoverEl: null, storage: null });
    overlay.disposeGlobalListeners();
    assert.equal(fakeDoc.count('pointerdown'), 0, 'overlay initial listener detached for shell ownership');

    let requestCount = 0;
    let viewName = 'grade';
    let bootCount = 0;
    const activeTimers = new Set();
    const timers = {
      setInterval: () => {
        const id = `i${activeTimers.size + 1}`;
        activeTimers.add(id);
        return id;
      },
      clearInterval: (id) => activeTimers.delete(id),
      setTimeout: () => {
        const id = `t${activeTimers.size + 1}`;
        activeTimers.add(id);
        return id;
      },
      clearTimeout: (id) => activeTimers.delete(id),
    };

    const shell = createShell({
      getElement,
      doc: fakeDoc,
      win: winTarget,
      timers,
      dialogIds: ['testDialog'],
      boot: async (ctx) => {
        bootCount += 1;
        if (resolveInitialView('#settings', 'grade') === 'settings') viewName = 'settings';
        assert.equal(ctx.isDisposed(), false);
      },
      groups: [
        {
          name: 'click-group',
          bind: () => {
            const c = createBindingCollector();
            c.on(button, 'click', () => {
              requestCount += 1;
            });
            return () => c.dispose();
          },
        },
        {
          name: 'global-and-timers',
          bind: (ctx) => {
            const c = createBindingCollector();
            c.on(fakeDoc, 'keydown', () => {});
            c.on(winTarget, 'resize', () => {});
            ctx.setInterval(() => {}, 1000);
            ctx.setTimeout(() => {}, 5000);
            return () => c.dispose();
          },
        },
        {
          name: 'overlay-group',
          bind: () => {
            overlay.bindGlobalListeners();
            return () => overlay.disposeGlobalListeners();
          },
        },
      ],
      onCleanup: [() => overlay.closePopover()],
    });

    await shell.init();
    assert.equal(viewName, 'settings', '#settings initial view resolved');
    button.dispatch('click');
    assert.equal(requestCount, 1);
    assert.equal(fakeDoc.count('keydown'), 1);
    assert.equal(winTarget.count('resize'), 1);
    assert.equal(activeTimers.size, 2);

    // Double init while already initialized must NOT double-bind.
    await shell.init();
    button.dispatch('click');
    assert.equal(requestCount, 2);

    shell.dispose();
    assert.equal(shell.getDebugState().initialized, false);
    assert.equal(button.count('click'), 0);
    assert.equal(fakeDoc.count('keydown'), 0);
    assert.equal(fakeDoc.count('pointerdown'), 0, 'overlay document listener removed on shell dispose');
    assert.equal(winTarget.count('resize'), 0);
    assert.equal(activeTimers.size, 0, 'all tracked interval/timeout IDs cleared');
    assert.equal(dlg.open, false, 'open dialogs closed on shell dispose');

    await shell.init();
    assert.equal(bootCount, 2, 'boot re-ran after dispose');
    button.dispatch('click');
    assert.equal(requestCount, 3, 'after init->dispose->init one click sends exactly ONE request');
    assert.equal(fakeDoc.count('keydown'), 1);
    assert.equal(fakeDoc.count('pointerdown'), 1);
    shell.dispose();
    assert.equal(fakeDoc.count('pointerdown'), 0);
  } finally {
    globalThis.document = prevDoc;
  }
});

test('B07 keyboard shortcut semantics for preview/graded Space, arrows/Page keys, Escape and guards', () => {
  function runCase(overrides = {}) {
    const calls = [];
    const e = {
      code: overrides.code || 'Space',
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    const ctx = {
      view: 'grade',
      stageMode: 'preview',
      hasPaperCanvas: true,
      queueLength: 2,
      dialogsOpen: false,
      activeElementTag: 'BODY',
      targetTag: 'BODY',
      onGradeCurrent: () => calls.push('grade'),
      onNextPaper: () => calls.push('next'),
      onNavigate: (d) => calls.push(`nav:${d}`),
      onCancelAutoNext: () => {
        calls.push('cancelAuto');
        return overrides.cancelReturnsTrue === true;
      },
      onClosePopover: () => calls.push('closePopover'),
      onExitInlineEdit: () => calls.push('exitInline'),
    };
    Object.assign(ctx, overrides);
    const handled = handleShellKeydown(e, ctx);
    return { handled, prevented: e.defaultPrevented, calls };
  }

  assert.deepEqual(runCase({ view: 'settings' }).calls, []);
  assert.deepEqual(runCase({ dialogsOpen: true }).calls, [], 'dialog open blocks Space');
  for (const tag of ['INPUT', 'SELECT', 'TEXTAREA']) {
    assert.deepEqual(runCase({ activeElementTag: tag }).calls, [], `${tag} blocks Space`);
    assert.deepEqual(runCase({ targetTag: tag }).calls, [], `target ${tag} blocks Space`);
  }

  assert.deepEqual(runCase({ stageMode: 'preview', hasPaperCanvas: true }).calls, ['grade']);
  assert.equal(runCase({ stageMode: 'preview', hasPaperCanvas: true }).prevented, true);
  assert.deepEqual(runCase({ stageMode: 'preview', hasPaperCanvas: false }).calls, []);
  assert.deepEqual(runCase({ stageMode: 'graded' }).calls, ['next']);
  assert.deepEqual(runCase({ stageMode: 'inline-edit' }).calls, []);

  assert.deepEqual(runCase({ code: 'ArrowLeft' }).calls, ['nav:-1']);
  assert.deepEqual(runCase({ code: 'PageUp' }).calls, ['nav:-1']);
  assert.deepEqual(runCase({ code: 'ArrowRight' }).calls, ['nav:1']);
  assert.deepEqual(runCase({ code: 'PageDown' }).calls, ['nav:1']);
  assert.deepEqual(runCase({ code: 'PageDown', queueLength: 1 }).calls, []);
  assert.equal(runCase({ code: 'PageDown', queueLength: 1 }).prevented, false);

  const escCountdown = runCase({ code: 'Escape', stageMode: 'inline-edit', cancelReturnsTrue: true });
  assert.deepEqual(escCountdown.calls, ['cancelAuto'], 'active countdown ESC only cancels auto-next');
  const escInline = runCase({ code: 'Escape', stageMode: 'inline-edit', cancelReturnsTrue: false });
  assert.deepEqual(escInline.calls, ['cancelAuto', 'closePopover', 'exitInline']);
});

test('B07 resolveInitialView supports settings and templates links from daily grading', () => {
  assert.equal(resolveInitialView('#templates'), 'templates');
  assert.equal(resolveInitialView('#settings', 'grade'), 'settings');
  assert.equal(resolveInitialView('#other', 'grade'), 'grade');
  assert.equal(resolveInitialView('', 'grade'), 'grade');
});
