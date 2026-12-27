import { buildExecutionPlan, modelCheckKey } from '../shared/execution-plan.js';

// A saved key, a runnable plan and a passing image probe are distinct claims.
// Native Decisions is not exercised by the synthetic image probe.
export function providerStatus(config) {
  const provider = config?.provider || {};
  const plan = buildExecutionPlan(provider);
  const { activeProvider, providerLabel, capabilities } = plan;
  const status = (kind, label, note) => ({ kind, label, detail: providerLabel + ' · ' + note });
  if (!plan.hasKey) {
    return status('missing', '模型未配置', plan.missingCapabilities.join('；'));
  }
  const checks = capabilities.generativeVisionModels.map(
    (id) => provider.modelChecks?.[modelCheckKey(activeProvider, id)],
  );
  if (!plan.ready || !plan.paper.available || !checks.length ||
      capabilities.visionFailedModels.length || capabilities.textOnlyModels.length ||
      checks.some((check) => check?.ok === false && check.code !== 'auth')) {
    return status('limited', '模型受限', plan.missingCapabilities.join('；') ||
      (checks.length ? '部分模型不支持看图或测试未通过，请查看模型连接。' : '缺少生成式视觉模型，仅可快判。'));
  }
  if (!checks.every((check) => check?.ok === true)) {
    return status('unverified', '已配置 · 未验证', '当前视觉模型尚未全部验证，请在模型连接中测试。');
  }
  const native = capabilities.nativeDecisions;
  return status('tested', native ? '读图已测 · 快判未测' : '读图已测',
    '最近一次合成图测试通过。' + (native ? '未测试 Decisions 快判。' : '') + '手写识别请另行试判。');
}
