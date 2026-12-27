import { createBudgetControls, dailyReservation, estimateDailyJobs } from '../shared/batch-budget.js';

export function createDailyBudget({ $, bind }) {
  const controls = createBudgetControls($, 'dailyBudget');
  const opener = $('dailyBudgetOpen');
  const dialog = $('dailyBudgetDialog');
  let currentFolder = '';
  let inputs;

  function update({ folder, pages, records, mode, crops, queued, busy }) {
    if (folder !== currentFolder) {
      currentFolder = folder;
      controls.reset();
    }
    controls.setBusy(busy);
    if (!opener) return;
    inputs = { folder, pages, records, mode, crops, queued, busy };
    opener.disabled = busy;
    opener.hidden = !folder;
    const targets = pages.filter(page => !records.has(page.name));
    let plans;
    try {
      if (mode === 'smart') plans = crops.plans(targets);
    } catch (error) {
      opener.textContent = '预算 · 请核对跨卷模板';
      $('dailyBudgetEstimate').textContent = error.message;
      return;
    }
    const estimate = estimateDailyJobs(targets, mode, plans, queued);
    const valid = controls.preview(estimate);
    const calls = estimate.min === estimate.max ? estimate.max : estimate.min + '–' + estimate.max;
    opener.textContent = valid ? '连批预算 · 预计 ' + calls + ' 次' : '请检查连批预算';
    opener.title = $('dailyBudgetEstimate').textContent + ' · ' + $('dailyBudgetRemaining').textContent;
  }

  if (opener && dialog) {
    bind('dailyBudgetOpen', 'click', () => {
      if (inputs) update(inputs);
      dialog.showModal();
    });
    bind('dailyBudgetDone', 'click', () => {
      if (!controls.validate()) return;
      dialog.close();
    });
    bind('dailyBudgetDialog', 'close', () => { if (inputs) update(inputs); });
    bind('dailyBudgetReset', 'click', () => {
      if (!inputs || inputs.busy) return;
      if (controls.used && !globalThis.confirm('将本目录本窗口内的连批预留次数清零？已产生的费用不会退回。')) return;
      controls.reset();
      update(inputs);
    });
  }
  return {
    update,
    guard(submit) {
      if (!controls.validate()) throw new Error('请检查逐空连批预算设置，尚未发出请求。');
      return (url, body) => {
        controls.reserve(dailyReservation(url, body));
        return submit(url, body);
      };
    },
    dispose: controls.dispose,
  };
}
