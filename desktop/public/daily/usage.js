import { shortStrategyLabel } from './vision-strategy.js';

const stages = {
  decision: '快判',
  review: '整页复核',
  crops: '跨卷复核',
  grade: '精细',
  prepare: '制表',
};
const purposes = {
  page: '单页',
  regrade: '重评',
  trial: '试判',
  batch: '连批',
  prepare: '制表',
};
const nf = new Intl.NumberFormat('zh-CN');
const fmt = (n) => (n == null ? '—' : nf.format(n));
const usd = (n) => (n == null ? '未计价' : '$' + n.toFixed(6));

// Standard paid-tier USD per million tokens. Do not infer charges for other models
// (DeepSeek RMB time-of-day pricing is separate; first version shows 未计价).
export function estimateUsd(r) {
  if (!r.google || r.input == null || (r.cached ?? 0) > r.input) return null;
  if (/^gemini-decision-[12]$/.test(r.model)) return (r.input * 0.1) / 1e6;
  if (r.model !== 'gemini-4-hydrogen' || r.billedOutput == null) return null;
  return (
    ((r.input - (r.cached ?? 0)) * 1.5 +
      (r.cached ?? 0) * 0.075 +
      r.billedOutput * 7.5) /
    1e6
  );
}

export function summarizeUsage(rows) {
  const groups = new Map();
  const total = {
    calls: 0,
    failed: 0,
    businessPassed: 0,
    businessFailed: 0,
    missing: 0,
    unpriced: 0,
  };
  for (const r of rows) {
    const key = [
      r.stage,
      r.visionStrategy,
      r.provider || (r.google ? 'google' : 'custom'),
      r.model,
    ].join('|');
    if (!groups.has(key))
      groups.set(key, {
        stage: r.stage,
        ...(r.visionStrategy && { visionStrategy: r.visionStrategy }),
        provider: r.provider || (r.google ? 'google' : 'custom'),
        model: r.model,
        calls: 0,
        failed: 0,
        businessPassed: 0,
        businessFailed: 0,
        missing: 0,
        unpriced: 0,
      });
    const cost = estimateUsd(r);
    for (const g of [groups.get(key), total]) {
      g.calls++;
      if (!(r.status >= 200 && r.status < 300)) g.failed++;
      if (r.businessOk === true) g.businessPassed++;
      if (r.businessOk === false) g.businessFailed++;
      if (r.total == null) g.missing++;
      if (cost == null) g.unpriced++;
      else g.cost = (g.cost ?? 0) + cost;
      for (const field of [
        'input',
        'cached',
        'output',
        'thinking',
        'billedOutput',
        'total',
        'images',
        'ms',
      ])
        if (r[field] != null) g[field] = (g[field] ?? 0) + r[field];
    }
  }
  return { groups: [...groups.values()], total };
}

export function savedUsage(records) {
  let decision = 0,
    review = 0,
    detail = 0,
    requested = 0;
  const batches = new Set();
  for (const blanks of records.values()) {
    if (!blanks?.length) continue;
    if (blanks.some((b) => b.audit?.decisionModel)) decision++;
    else if (blanks.every((b) => !b.audit)) detail++;
    if (blanks.some((b) => b.audit?.reviewModel && !b.audit.crossPaper))
      review++;
    for (const { audit: a } of blanks) {
      if (a?.reviewModel) requested++;
      if (a?.crossPaper && a.receipt?.batchId) batches.add(a.receipt.batchId);
    }
  }
  return `当前范围已保存 ${records.size} 页 · 按结果推算快判 ${decision} 次、整页复核 ${review} 次、精细 ${detail} 次，跨卷有回执 ${batches.size} 批，共送复核 ${requested} 空。此推算不累加到下表。`;
}

export function setupUsage({ $, bind, request, download, getRecords }) {
  let rows = [],
    selected = [],
    summary,
    warnings = '';
  function display() {
    const run = $('usageRange').value;
    selected = rows.filter((r) => !run || r.run === run);
    summary = summarizeUsage(selected);
    const { groups, total: t } = summary;
    $('usageHeadline').textContent = t.calls
      ? `${fmt(t.calls)} 次请求 · 已知总量 ${fmt(t.total)} Token · 业务通过 ${fmt(t.businessPassed)} 次 · ${t.cost == null ? '费用未计价' : '已估算 ' + usd(t.cost)}`
      : '暂无调用回执';
    $('usageCoverage').textContent =
      warnings +
      (t.calls
        ? `HTTP 或网络失败 ${t.failed} 次；业务校验未通过 ${t.businessFailed} 次（HTTP 200 但版面/结构被拒也计入此项，不算有效判分）；缺总量 ${t.missing} 次，未计价 ${t.unpriced} 次。各列只合计有记录的值，— 表示未提供，DeepSeek 费用显示「未计价」（人民币时段费率另计）。`
        : '升级前的调用无法补回 Token 用量。新批阅和试判会自动记录。');
    $('usageRows').replaceChildren();
    for (const g of groups.length ? [...groups, t] : []) {
      const tr = document.createElement('tr');
      const modelLabel = g.model
        ? g.provider && g.provider !== 'google'
          ? g.provider + ' · ' + g.model
          : g.model
        : '';
      for (const value of [
        g.visionStrategy
          ? shortStrategyLabel(g.visionStrategy)
          : (stages[g.stage] ?? '合计'),
        modelLabel,
        fmt(g.calls),
        fmt(g.failed),
        fmt(g.input),
        fmt(g.cached),
        fmt(g.output),
        fmt(g.thinking),
        fmt(g.total),
        usd(g.cost),
      ]) {
        const td = document.createElement('td');
        td.textContent = value;
        tr.append(td);
      }
      $('usageRows').append(tr);
    }
    $('exportUsage').disabled = !selected.length;
  }
  bind('showUsage', 'click', async () => {
    $('usageSnapshot').textContent = savedUsage(getRecords());
    $('usageRange').replaceChildren(new Option('本目录全部调用', ''));
    $('usageDialog').showModal();
    rows = [];
    warnings = '';
    display();
    $('usageCoverage').textContent = '正在读取本目录记录…';
    try {
      const data = await request('/api/daily/usage');
      if (!Array.isArray(data.rows)) throw new Error();
      rows = data.rows.sort((a, b) => b.started - a.started);
      if (data.skipped || data.unsaved)
        warnings = `有 ${data.skipped} 条损坏记录，${data.unsaved} 条写入失败。 `;
      const runs = new Map();
      for (const r of rows) runs.set(r.run, r);
      for (const r of runs.values()) {
        $('usageRange').add(
          new Option(
            new Date(r.started).toLocaleString('zh-CN', { hour12: false }) +
              ' · ' +
              purposes[r.purpose] +
              (r.visionStrategy
                ? ' · ' + shortStrategyLabel(r.visionStrategy)
                : ''),
            r.run,
          ),
        );
      }
      display();
    } catch {
      $('usageCoverage').textContent =
        '读取失败。请确认已重启新版阅卷服务，再重新打开统计。';
    }
  });
  bind('usageRange', 'change', display);
  bind('exportUsage', 'click', () => {
    const log = {
      currency: 'USD',
      ...summary,
      requests: selected.map((r) => ({ ...r, estimatedUsd: estimateUsd(r) })),
    };
    download(
      new Blob([JSON.stringify(log, null, 2)], { type: 'application/json' }),
      '逐空模型消耗.json',
    );
  });
}
