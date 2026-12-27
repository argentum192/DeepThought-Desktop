import { normalizeConcurrency } from './concurrency.js';

// Bind each page to the effective grading settings seen at batch start.
// Only the provider has a configVersion. UI and scanner preferences are unrelated.
export function gradingPolicySnapshot({ grading = {} }) {
  return JSON.stringify({
    mode: grading.mode || 'AUTO',
    threshold: Number(grading.threshold ?? 0.8),
    reviewThreshold: Number(grading.reviewThreshold ?? 0.8),
    pointComparisonEnabled: grading.pointComparisonEnabled !== false,
    compareAll: grading.compareAll === true,
    defaultRubricForAuto: grading.defaultRubricForAuto || '',
    concurrency: normalizeConcurrency(grading.concurrency),
  });
}

export function checkGradingPolicy({ expectedGradingPolicy }, config) {
  if (expectedGradingPolicy !== undefined && expectedGradingPolicy !== gradingPolicySnapshot(config)) {
    throw Object.assign(new Error('评分策略已变更，已暂停连批。请核对模式、阈值和对照配置后重新开始。'), {
      statusCode: 409, code: 'CONFIG_CHANGED',
    });
  }
}
