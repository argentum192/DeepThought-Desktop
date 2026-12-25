import {
  DECISIONS_URL,
  MODELS_BASE,
  MODELS,
  isDecisionsModel,
  normalizeGoogleModelId,
  validateGoogleModels,
} from './config.js';
import { postJson } from './transport.js';
import { apiError } from './errors.js';

function buildGoogleDiagnosticJob(stage, rawId) {
  const id = normalizeGoogleModelId(rawId);
  if (!id || !/^[\w.-]{1,200}$/.test(id)) throw new Error('请填写有效的 Google 模型 ID');
  if (stage === 'decision' && isDecisionsModel(id)) {
    return {
      label: id === MODELS.decision.id ? MODELS.decision.label : id,
      url: DECISIONS_URL,
      body: {
        model: id,
        input: 'The mug arrived broken.',
        questions: {
          damaged: {
            type: 'choice',
            instructions: 'Did the item arrive damaged?',
            criteria: { yes: 'The item was damaged.', no: 'The item was undamaged.' },
          },
        },
      },
    };
  }
  if (stage !== 'decision' && isDecisionsModel(id)) {
    return {
      label: id,
      unsupportedMessage: `${id}：Decisions 分类模型仅支持快判阶段，不能用于独立复核或终审`,
    };
  }
  return {
    label: id,
    url: MODELS_BASE + encodeURIComponent(id) + ':generateContent',
    body: {
      contents: [{ role: 'user', parts: [{ text: 'Reply only OK.' }] }],
      generationConfig: { maxOutputTokens: 512 },
    },
  };
}

export async function checkSingleGoogleModel({
  stage,
  id,
  apiKey,
  extraSecrets = [],
  fetcher = fetch,
}) {
  const job = buildGoogleDiagnosticJob(stage, id);
  if (job.unsupportedMessage) return job.unsupportedMessage;
  if (!apiKey) return `${job.label}：缺少 DECISIONS_API_KEY，请粘贴或导入密钥`;
  try {
    const response = await postJson({
      url: job.url,
      body: job.body,
      apiKey,
      timeoutMs: 45000,
      fetcher,
    });
    if (!response.ok) {
      throw await apiError(response, job.label, [apiKey, ...extraSecrets].filter(Boolean));
    }
    return `${job.label}：HTTP ${response.status}，连接成功`;
  } catch (e) {
    return `${job.label}：${e.name === 'TimeoutError' ? '连接超时' : e.message}`;
  }
}

// Runs in the same extension context, with the same stored keys as grading.
// Only synthetic text is sent. No answer image, score, or page operation.
export async function checkConnections(keys, fetcher = fetch, models) {
  const ids = validateGoogleModels(models);
  const secrets = Object.values(keys || {});
  return Promise.all(
    Object.entries(ids).map(([stage, id]) =>
      checkSingleGoogleModel({
        stage,
        id,
        apiKey: keys?.DECISIONS_API_KEY,
        extraSecrets: secrets,
        fetcher,
      }),
    ),
  );
}

export async function keyFingerprints(keys) {
  return Promise.all(
    ['DECISIONS_API_KEY'].map(async (name) => {
      if (!keys?.[name]) return `${name}：未导入`;
      const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(keys[name]));
      return `${name} 指纹：${Array.from(new Uint8Array(hash), (b) =>
        b.toString(16).padStart(2, '0'),
      )
        .join('')
        .slice(0, 12)}`;
    }),
  );
}
