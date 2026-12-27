// Budgets measure model stages, not tokens or a provider's bill. Reserve the
// largest possible route synchronously, before yielding to another worker.
export function questionRange({ paper }, grading = {}) {
  const review = Boolean(paper.allowReviewStage);
  return {
    min: 1 + Number(review && Boolean(grading.compareAll)),
    max: 1 + Number(review) + Number(Boolean(paper.allowCarbonStage) && grading.mode !== 'MANUAL'),
  };
}

export function estimatePaperJobs(jobs, range) {
  let questions = 0;
  let layouts = 0;
  for (const job of jobs) {
    if (job.template?.questions?.length) questions += job.template.questions.length;
    else layouts++;
  }
  return {
    pages: jobs.length, questions, layouts,
    min: questions * range.min + layouts,
    max: layouts ? null : questions * range.max,
  };
}

export function estimateDailyJobs(targets, mode, plans = {}, queued = 0) {
  const count = targets.length;
  if (mode !== 'smart') return { pages: count, min: count, max: count };
  // A smart page either uses one optional whole-page review, or queues
  // individual crops. Multiple queued blanks may later share a request.
  let max = count + queued;
  for (const page of targets) {
    const boxes = plans[page.side]?.boxes;
    max += boxes ? boxes.size : 1;
  }
  return { pages: count, min: count + Number(queued > 0), max };
}

export function dailyReservation(url, body) {
  return url === '/api/daily/decide' && body.mode === 'smart' && !body.deferReview ? 2 : 1;
}

function decimal(raw, label, integer = false) {
  const value = String(raw ?? '').trim();
  if (!value) return null;
  if (!(integer ? /^\d+$/ : /^(?:\d+(?:\.\d{0,6})?|\.\d{1,6})$/).test(value))
    throw new Error(label + (integer ? '请填正整数。' : '请填正数，最多 6 位小数。'));
  const n = Math.round(Number(value) * (integer ? 1 : 1e6));
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(label + '须大于 0 且在有效范围内。');
  return n;
}

export function readBudget({ calls, rate, amount } = {}) {
  const cap = decimal(calls, '调用上限', true);
  const price = decimal(rate, '每次预留金额', false);
  const money = decimal(amount, '费用预算', false);
  if (money && !price) throw new Error('设置费用预算时，请填写每次调用的预留金额。');
  const limit = Math.min(cap ?? Infinity, money ? Math.floor(money / price) : Infinity);
  return { limit, price, money };
}

const yuan = micros => '¥' + (micros / 1e6).toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
const span = (min, max, fmt) => max === null ? '至少 ' + fmt(min)
  : min === max ? fmt(max) : fmt(min) + '–' + fmt(max);

export function describeEstimate(estimate, budget) {
  const { min, max, pages, layouts } = estimate;
  const parts = [pages + ' 页', '预计 ' + span(min, max, String) + ' 次模型调用'];
  if (budget.price) parts.push('预留 ' + span(min, max, n => yuan(n * budget.price)));
  else parts.push('未计价');
  if (layouts) parts.push(layouts + ' 页尚需切题，识别后按题数追加预留');
  return parts.join(' · ');
}

export function createBudgetLedger() {
  let used = 0;
  return {
    get used() { return used; },
    reset() { used = 0; },
    reserve(cost, { limit }) {
      if (!Number.isSafeInteger(cost) || cost < 1) throw new Error('算不出这一步需要多少次，已暂停，未发送试卷。');
      if (cost > limit - used) {
        throw Object.assign(new Error(
          '预算不足，连批已暂停。还剩 ' + Math.max(0, limit - used) +
          ' 次，这一步需要 ' + cost + ' 次。请调整次数上限或预算后继续。',
        ), { code: 'BUDGET_LIMIT' });
      }
      used += cost;
    },
  };
}

// The same controls are used in the paper queue and daily workspace. No
// credentials, scan identifiers or financial preferences are stored remotely.
export function createBudgetControls($, prefix) {
  const ledger = createBudgetLedger();
  const el = suffix => $(prefix + suffix);
  const fields = ['Calls', 'Rate', 'Amount'];
  const listeners = new AbortController();
  let estimate;
  let busy = false;
  let waiting = false;
  const read = () => {
    if (fields.some(name => el(name)?.validity?.badInput)) throw new Error('请检查预算栏中的数字。');
    return readBudget({ calls: el('Calls')?.value, rate: el('Rate')?.value, amount: el('Amount')?.value });
  };
  function draw() {
    const label = el('Estimate');
    const info = el('Remaining');
    if (!label || !info) return true;
    try {
      const budget = read();
      const remaining = budget.limit - ledger.used;
      label.textContent = estimate ? describeEstimate(estimate, budget) : '';
      const warn = estimate && !busy && (estimate.max ?? estimate.min) > remaining;
      const reserved = ledger.used + ' 次' + (budget.price ? '（' + yuan(ledger.used * budget.price) + '）' : '');
      info.textContent = [
        '已预留 ' + reserved,
        Number.isFinite(remaining) ? '剩余 ' + Math.max(0, remaining) + ' 次' : '未设上限',
        warn && '剩余次数不够时会暂停',
        waiting && '新扫描页共用本次额度',
      ].filter(Boolean).join(' · ');
      info.classList?.toggle('budget-alert', Boolean(warn));
      return true;
    } catch (error) {
      label.textContent = '预算设置需要调整';
      info.textContent = error.message;
      info.classList?.add('budget-alert');
      return false;
    }
  }
  function setBusy(value) {
    busy = value;
    for (const name of fields) {
      const input = el(name);
      if (input) input.disabled = busy || (name === 'Rate' && ledger.used > 0);
    }
  }
  for (const name of fields) el(name)?.addEventListener?.('input', draw, { signal: listeners.signal });
  return {
    preview(next, options = {}) {
      estimate = next;
      waiting = Boolean(options.continuous);
      return draw();
    },
    reset() {
      ledger.reset();
      estimate = null;
      waiting = false;
      setBusy(false);
      draw();
    },
    reserve(n) {
      ledger.reserve(n, read());
      setBusy(busy);
      draw();
    },
    setBusy,
    refresh: draw,
    get used() { return ledger.used; },
    validate() {
      if (!draw()) {
        if (el('Fields')) el('Fields').open = true;
        return false;
      }
      return true;
    },
    dispose: () => listeners.abort(),
  };
}
