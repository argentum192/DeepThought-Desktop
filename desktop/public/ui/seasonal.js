export const SEASONAL_KEY = 'seasonalEffectMode';

// Gregorian date windows (Chinese New Year's Eve through Lantern Festival).
const SPRING_FESTIVAL_WINDOWS = [
  ['2025-01-28', '2025-02-12'],
  ['2026-02-16', '2026-03-03'],
  ['2027-02-05', '2027-02-20'],
  ['2028-01-25', '2028-02-09'],
  ['2029-02-12', '2029-02-27'],
  ['2030-02-02', '2030-02-17'],
];

const FLAKE_COLORS = [
  'rgba(147, 197, 253, ',
  'rgba(191, 219, 254, ',
  'rgba(96, 165, 250, ',
  'rgba(219, 234, 254, ',
];

function formatYmd(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function detectFestival(date = new Date()) {
  const month = date.getMonth() + 1;
  const day = date.getDate();
  if ((month === 12 && day >= 1) || (month === 1 && day <= 15)) {
    return { id: 'winter-snow', effect: 'snow', label: '' };
  }
  const ymd = formatYmd(date);
  for (const [start, end] of SPRING_FESTIVAL_WINDOWS) {
    if (ymd >= start && ymd <= end) {
      return { id: 'spring-festival', effect: 'lantern', label: '新春快乐' };
    }
  }
  if (month === 9 && day === 10) {
    return { id: 'teachers-day', effect: 'none', label: '教师节快乐' };
  }
  return null;
}

function normalizeMode(value) {
  return value === 'snow' || value === 'off' ? value : 'auto';
}

export function createSeasonalEffects({
  document,
  window,
  storage,
  now = () => new Date(),
}) {
  const canvas = document.getElementById('seasonalCanvas');
  const toggleBtn = document.getElementById('seasonalToggle');
  const festivalNote = document.getElementById('festivalNote');
  const ctx = canvas?.getContext?.('2d') || null;
  let mode = 'auto';
  let activeEffect = null;
  let flakes = [];
  let rafId = null;
  let width = 0;
  let height = 0;
  let destroyed = false;

  const isReducedMotion = () =>
    Boolean(window?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);

  function scheduleFrame(fn) {
    const raf =
      window?.requestAnimationFrame || globalThis.requestAnimationFrame;
    if (typeof raf === 'function') rafId = raf.call(window, fn);
  }

  function cancelFrame() {
    if (rafId === null) return;
    const caf = window?.cancelAnimationFrame || globalThis.cancelAnimationFrame;
    if (typeof caf === 'function') caf.call(window, rafId);
    rafId = null;
  }

  function createFlake(randomY = false) {
    return {
      x: Math.random() * Math.max(width, 360),
      y: randomY
        ? Math.random() * Math.max(height, 640)
        : -8 - Math.random() * 24,
      r: 1.2 + Math.random() * 1.5,
      speedY: 0.28 + Math.random() * 0.44,
      driftAmp: 0.14 + Math.random() * 0.28,
      driftPhase: Math.random() * Math.PI * 2,
      driftSpeed: 0.008 + Math.random() * 0.014,
      color: FLAKE_COLORS[Math.floor(Math.random() * FLAKE_COLORS.length)],
      alpha: 0.26 + Math.random() * 0.34,
    };
  }

  function resize() {
    if (!canvas || !ctx) return;
    width = Math.max(1, window?.innerWidth || 480);
    height = Math.max(1, window?.innerHeight || 820);
    const dpr = Math.min(2, window?.devicePixelRatio || 1);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform?.(dpr, 0, 0, dpr, 0, 0);
    const targetCount = Math.max(
      22,
      Math.min(40, Math.round((width * height) / 14000)),
    );
    if (!flakes.length) {
      flakes = Array.from({ length: targetCount }, () => createFlake(true));
    } else if (flakes.length < targetCount) {
      while (flakes.length < targetCount) flakes.push(createFlake(true));
    } else if (flakes.length > targetCount) {
      flakes.length = targetCount;
    }
  }

  function tick() {
    if (
      destroyed ||
      activeEffect?.effect !== 'snow' ||
      document.hidden ||
      isReducedMotion()
    ) {
      rafId = null;
      return;
    }
    if (ctx) {
      ctx.clearRect(0, 0, width, height);
      for (let i = 0; i < flakes.length; i++) {
        const flake = flakes[i];
        flake.y += flake.speedY;
        flake.driftPhase += flake.driftSpeed;
        flake.x += Math.sin(flake.driftPhase) * flake.driftAmp;
        if (flake.y > height + 8 || flake.x < -12 || flake.x > width + 12) {
          flakes[i] = createFlake(false);
          continue;
        }
        ctx.beginPath();
        ctx.arc(flake.x, flake.y, flake.r, 0, Math.PI * 2);
        ctx.fillStyle = `${flake.color}${flake.alpha.toFixed(2)})`;
        ctx.fill();
      }
    }
    scheduleFrame(tick);
  }

  function resolveFestival() {
    const festival = detectFestival(now());
    if (mode === 'off' && festival?.effect === 'snow') return null;
    if (mode === 'snow')
      return { id: 'winter-snow', effect: 'snow', label: '' };
    return festival;
  }

  function apply() {
    activeEffect = resolveFestival();
    const root = document.documentElement;
    if (root) {
      if (activeEffect) root.setAttribute('data-festival', activeEffect.id);
      else root.removeAttribute('data-festival');
    }
    const snowOn = activeEffect?.effect === 'snow';
    if (festivalNote) {
      const text = activeEffect?.label || '';
      festivalNote.hidden = !text;
      festivalNote.textContent = text;
    }
    if (toggleBtn) {
      toggleBtn.setAttribute('data-active', String(snowOn));
      toggleBtn.setAttribute('aria-pressed', String(snowOn));
      toggleBtn.title = snowOn
        ? '雪景彩蛋已开启（点击关闭）'
        : '点击开启冬日雪景彩蛋';
    }
    cancelFrame();
    if (canvas) canvas.hidden = !snowOn;
    if (snowOn && !isReducedMotion() && !document.hidden) {
      resize();
      if (ctx) scheduleFrame(tick);
    } else if (ctx && width && height) {
      ctx.clearRect(0, 0, width, height);
    }
  }

  function onVisibilityChange() {
    if (document.hidden) cancelFrame();
    else if (
      !destroyed &&
      activeEffect?.effect === 'snow' &&
      !isReducedMotion() &&
      rafId === null
    ) {
      resize();
      if (ctx) scheduleFrame(tick);
    }
  }

  function onResize() {
    if (!destroyed && activeEffect?.effect === 'snow') resize();
  }

  async function init() {
    try {
      const stored = await storage?.get?.(SEASONAL_KEY);
      mode = normalizeMode(stored?.[SEASONAL_KEY]);
    } catch {
      mode = 'auto';
    }
    if (toggleBtn) toggleBtn.onclick = () => toggle();
    document.addEventListener?.('visibilitychange', onVisibilityChange);
    window?.addEventListener?.('resize', onResize);
    apply();
    return activeEffect;
  }

  async function toggle() {
    const snowOn = activeEffect?.effect === 'snow';
    const winter = detectFestival(now())?.effect === 'snow';
    mode = snowOn ? (winter ? 'off' : 'auto') : winter ? 'auto' : 'snow';
    await storage?.set?.({ [SEASONAL_KEY]: mode }).catch(() => {});
    apply();
    return mode;
  }

  function destroy() {
    destroyed = true;
    cancelFrame();
    document.removeEventListener?.('visibilitychange', onVisibilityChange);
    window?.removeEventListener?.('resize', onResize);
    if (ctx && width && height) ctx.clearRect(0, 0, width, height);
  }

  return {
    init,
    toggle,
    destroy,
    getState: () => ({ mode, activeEffect }),
  };
}

export function createBrandEasterEgg({
  document,
  triggerCount = 5,
  resetWindowMs = 3000,
  displayMs = 4500,
}) {
  const trigger = document.getElementById('brandEasterEgg');
  const bubble = document.getElementById('brandEggBubble');
  let clicks = 0;
  let resetTimer = null;
  let hideTimer = null;
  let slip = null;
  let btn42 = null;
  let slipOpen = false;

  function clearReset() {
    if (resetTimer === null) return;
    clearTimeout(resetTimer);
    resetTimer = null;
  }

  function clearHide() {
    if (hideTimer === null) return;
    clearTimeout(hideTimer);
    hideTimer = null;
  }

  function closeSlip() {
    slipOpen = false;
    if (slip) slip.hidden = true;
    if (btn42) btn42.setAttribute?.('aria-expanded', 'false');
  }

  function hide() {
    clearHide();
    closeSlip();
    if (bubble) bubble.hidden = true;
  }

  function scheduleHide() {
    clearHide();
    hideTimer = setTimeout(() => {
      hideTimer = null;
      if (!slipOpen) hide();
    }, displayMs);
    hideTimer?.unref?.();
  }

  function toggleSlip() {
    if (!slip) return;
    slipOpen = !slipOpen;
    slip.hidden = !slipOpen;
    btn42?.setAttribute?.('aria-expanded', String(slipOpen));
    if (slipOpen) clearHide();
    else scheduleHide();
  }

  function buildBubbleContent() {
    if (!bubble) return;
    // Always keep literal textContent with 42 (works in DOM and test doubles alike).
    bubble.textContent = '生命、宇宙以及一切的终极答案是 42。';
    if (
      typeof document.createElement !== 'function' ||
      typeof bubble.append !== 'function'
    ) {
      return;
    }
    // Rebuild with interactive "42" chip (clicking 42 opens mini slip; elsewhere closes).
    if (typeof bubble.replaceChildren === 'function') bubble.replaceChildren();
    else bubble.textContent = '';

    const pre = document.createElement('span');
    pre.textContent = '生命、宇宙以及一切的终极答案是 ';

    btn42 = document.createElement('button');
    btn42.type = 'button';
    btn42.className = 'egg42-number-btn';
    btn42.textContent = '42';
    btn42.title = '展开这张 42 迷你批阅单';
    btn42.setAttribute?.('aria-expanded', 'false');
    btn42.setAttribute?.('aria-label', '查看 42 迷你批阅单');
    btn42.dataset.egg42 = '1';
    btn42.onclick = (ev) => {
      ev?.stopPropagation?.();
      toggleSlip();
    };
    btn42.onkeydown = (ev) => {
      if (ev?.key === 'Escape') {
        ev.stopPropagation?.();
        closeSlip();
        if (bubble && !bubble.hidden) scheduleHide();
      }
    };

    const post = document.createElement('span');
    post.textContent = '。';

    slip = document.createElement('div');
    slip.className = 'egg42-slip';
    slip.hidden = true;
    slip.setAttribute?.('role', 'note');
    const line1 = document.createElement('div');
    line1.textContent = '作答 42　｜　得分 待核';
    const line2 = document.createElement('div');
    line2.textContent = '理由　｜　请补充题干。';
    slip.append(line1, line2);

    bubble.append(pre, btn42, post, slip);
  }

  function show() {
    if (!bubble) return;
    slipOpen = false;
    buildBubbleContent();
    bubble.hidden = false;
    scheduleHide();
  }

  if (trigger) {
    trigger.onclick = () => {
      clicks += 1;
      clearReset();
      if (clicks >= triggerCount) {
        clicks = 0;
        show();
        return;
      }
      resetTimer = setTimeout(() => {
        clicks = 0;
        resetTimer = null;
      }, resetWindowMs);
      resetTimer?.unref?.();
    };
  }

  if (bubble) {
    bubble.onclick = (ev) => {
      const t = ev?.target;
      if (t?.dataset?.egg42 || t?.closest?.('.egg42-slip, .egg42-number-btn'))
        return;
      hide();
    };
  }

  return {
    hide,
    toggleSlip,
    isSlipOpen: () => slipOpen,
    destroy() {
      clicks = 0;
      clearReset();
      clearHide();
      closeSlip();
    },
  };
}
