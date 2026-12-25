import { classIds, criteriaFor, pointsFor } from '../../../domain/task-spec.js';
import { validateInput } from './input.js';
import { assessmentTask, evaluatePointMarks } from '../../../domain/point-comparison.js';
import { DECISIONS_URL, MODELS, normalizeGoogleModelId } from './config.js';
import { postJson } from './transport.js';
import { apiError } from './errors.js';

export function makeRequest(task, image, settings, modelId = MODELS.decision.id) {
  validateInput(image, settings);
  return {
    model: modelId,
    input: [
      {
        type: 'text',
        text: `教师提供的题号：${settings.question}\n教师评分细则：${settings.rubric}\n`,
      },
      { type: 'image', data: image.split(',')[1], mime_type: 'image/png', resolution: 'high' },
    ],
    questions: {
      grade: { type: 'choice', instructions: task.prompts.decision, criteria: criteriaFor(task) },
      ...Object.fromEntries(
        assessmentTask(task, settings).scoringPoints.map(({ id, instruction }) => [
          id,
          {
            type: 'choice',
            instructions: instruction,
            criteria: {
              earned: '有明确证据得分',
              missed: '按细则确定不得分',
              unknown: '证据不足，无法确定',
            },
          },
        ]),
      ),
    },
  };
}

export function interpretResponse(task, data, threshold) {
  if (!Number.isFinite(threshold) || threshold < 0.5 || threshold > 0.99)
    throw new Error('阈值须在0.50至0.99之间');
  const g = data?.answers?.grade;
  const keys = classIds(task);
  const probability = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1;
  if (g?.type !== 'choice' || !keys.includes(g.choice) || !probability(g.confidence))
    throw new Error('API返回缺少有效分档结果，请人工复核');
  const ps = g.probabilities;
  if (
    !ps ||
    Object.keys(ps).length !== keys.length ||
    keys.some((k) => !probability(ps[k])) ||
    Math.abs(keys.reduce((s, k) => s + ps[k], 0) - 1) > 0.02 ||
    ps[g.choice] < Math.max(...Object.values(ps)) - 0.001 ||
    Math.abs(g.confidence - ps[g.choice]) > 0.02
  )
    throw new Error('API概率结构异常，请人工复核');
  const score = pointsFor(task, g.choice);
  const evaluated = evaluatePointMarks(
    task.scoringPoints,
    Object.fromEntries(
      task.scoringPoints.map(({ id }) => [
        id,
        data.answers[id]?.type === 'choice' ? data.answers[id].choice : 'unknown',
      ]),
    ),
    score,
  );
  const eligible = score !== null && g.confidence >= threshold && !evaluated.conflict;
  return {
    score,
    pointMarks: evaluated.marks,
    ...(evaluated.conflict && {
      pointMarksConflict: true,
      pointMarksConflictReason: evaluated.reason,
    }),
    eligible,
    confidence: g.confidence,
    probabilities: ps,
    reason:
      score === null
        ? 'Decisions 无法确定分数'
        : !eligible
          ? '转 Hydrogen 独立复核'
          : '达到自动判分阈值',
    usage: data.usage || null,
  };
}

export async function callDecision(
  task,
  image,
  settings,
  apiKey,
  fetcher = fetch,
  signal,
  modelId = MODELS.decision.id,
) {
  if (!apiKey?.trim()) throw new Error('请先上传 .env 配置');
  const normalizedId = normalizeGoogleModelId(modelId) || MODELS.decision.id;
  const label = normalizedId === MODELS.decision.id ? MODELS.decision.label : normalizedId;
  const started = performance.now();
  const response = await postJson({
    url: DECISIONS_URL,
    body: makeRequest(task, image, settings, normalizedId),
    apiKey,
    timeoutMs: MODELS.decision.timeoutMs,
    signal,
    fetcher,
  });
  if (!response.ok) {
    const err = await apiError(response, label, [apiKey]);
    throw new Error(`${err.message}。未改动网页分数。`);
  }
  const result = interpretResponse(
    assessmentTask(task, settings),
    await response.json(),
    Number(settings.threshold),
  );
  return { ...result, elapsedMs: Math.round(performance.now() - started) };
}
