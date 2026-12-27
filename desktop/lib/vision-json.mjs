import {
  MODELS,
  DEFAULT_MODEL_IDS,
  MODELS_BASE,
  isDecisionsModel,
  supportsThinkingLevel,
  supportsThinkingBudget,
  validateGoogleModels,
} from '../engine/adapters/models/gemini/config.js';
import { postJson } from '../engine/adapters/models/gemini/transport.js';
import { apiError } from '../engine/adapters/models/gemini/errors.js';
import {
  postChatVisionCompletion,
  validateProfile,
  isDeepSeekBase,
} from '../engine/adapters/models/chat-compatible.js';
import { buildExecutionPlan } from '../public/shared/execution-plan.js';

// A configured slot may still be text-only or have failed an image probe.
export function requireVisionModel(providerConfig, requestedModel) {
  const plan = buildExecutionPlan(providerConfig);
  const model = requestedModel || plan.capabilities.primaryVisionModel;
  if (!plan.ready || !plan.capabilities.generativeVisionModels.includes(model)) {
    const reason = plan.missingCapabilities.join('；') || '未找到可用的生成式视觉模型';
    throw Object.assign(new Error(`${reason}。本次未发送图片。`), {
      code: 'CAPABILITY_MISSING',
      statusCode: 409,
    });
  }
  return model;
}

export async function requestVisionJson({
  image,
  attachments = [],
  imageLabels,
  providerConfig,
  fetcher = fetch,
  signal,
  userPrompt,
  systemPrompt,
  schema,
  maxOutputTokens = 4096,
  onGoogleResponse,
  // Set only by non-Decisions daily plans. A failed attempt is final for this page.
  singlePassModel,
}) {
  if (
    !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(image || '')
  ) {
    throw new Error('试卷图片格式无效');
  }
  const mimeMatch = /^data:(image\/(?:png|jpeg|webp));base64,(.*)$/.exec(image);
  const mimeType = mimeMatch[1];
  const base64Data = mimeMatch[2];

  const active = providerConfig?.active || 'google';

  if (active === 'google') {
    const apiKey = providerConfig?.googleApiKey?.trim() || '';
    if (!apiKey) throw new Error('请先在设置中配置 Google AI Studio API Key');
    const models = validateGoogleModels(
      singlePassModel
        ? { ...DEFAULT_MODEL_IDS, review: singlePassModel }
        : providerConfig?.googleModels,
    );
    const modelId = models.review || MODELS.review.id;
    if (isDecisionsModel(modelId)) {
      throw new Error(
        `Decisions 分类模型（${modelId}）不支持版面切题定位，请先在复核模型中配置生成式视觉模型`,
      );
    }
    requireVisionModel(providerConfig, modelId);
    const useThinking = supportsThinkingLevel(modelId);

    const images = [{ mimeType, data: base64Data }, ...attachments];
    const body = {
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [
        {
          role: 'user',
          parts: [
            { text: userPrompt },
            ...images.flatMap(({ mimeType, data }, i) => [
              ...(imageLabels ? [{ text: imageLabels[i] }] : []),
              { inlineData: { mimeType, data } },
            ]),
          ],
        },
      ],
      generationConfig: {
        ...(useThinking
          ? { thinkingConfig: { thinkingLevel: 'LOW' } }
          : singlePassModel && supportsThinkingBudget(modelId)
            ? { thinkingConfig: { thinkingBudget: 512 } }
            : {}),
        maxOutputTokens,
        responseMimeType: 'application/json',
        responseSchema: schema,
      },
    };

    const response = await postJson({
      url: MODELS_BASE + encodeURIComponent(modelId) + ':generateContent',
      body,
      apiKey,
      timeoutMs: 120000,
      signal,
      fetcher,
    });
    if (!response.ok) throw await apiError(response, '视觉模型', [apiKey]);
    const data = await response.json();
    const candidate = data?.candidates?.[0];
    if (candidate?.finishReason !== 'STOP')
      throw new Error('视觉模型未完整返回结果');
    if (onGoogleResponse) {
      const count = (n) => (Number.isSafeInteger(n) && n >= 0 ? n : null);
      const usage = data.usageMetadata;
      onGoogleResponse({
        imageCount: body.contents[0].parts.filter((p) => p.inlineData).length,
        inputTokens: count(usage?.promptTokenCount),
        outputTokens: count(usage?.candidatesTokenCount),
        totalTokens: count(usage?.totalTokenCount),
      });
    }
    const text = (candidate.content?.parts || [])
      .filter((p) => !p.thought && typeof p.text === 'string')
      .map((p) => p.text)
      .join('');
    return text;
  }

  // Custom / DeepSeek OpenAI-compatible vision provider (unified request policy)
  const profile = (providerConfig?.customProfiles || []).find(
    (p) => p.base === active,
  );
  if (!profile) throw new Error('当前自定义供应商不存在');
  const validated = validateProfile(profile);
  const apiKey = providerConfig?.customKeys?.[validated.base]?.trim() || '';
  if (!apiKey) throw new Error(`请先填写 ${validated.name} 的 API Key`);

  for (const a of attachments) {
    if (
      isDeepSeekBase(validated.base) &&
      (a?.mimeType === 'application/pdf' ||
        String(a?.dataUrl || '').startsWith('data:application/pdf'))
    ) {
      throw Object.assign(
        new Error(
          `当前接口（${validated.name}）首版暂不支持直接上传 PDF 参考答案，请改用图片参考答案或手填评分表（原 Google 功能保留 PDF）`,
        ),
        { statusCode: 400 },
      );
    }
  }

  const modelId = requireVisionModel(providerConfig, singlePassModel);

  const contentParts = [{ text: userPrompt }];
  const allImages = [{ mimeType, data: base64Data }, ...attachments];
  allImages.forEach((att, i) => {
    if (imageLabels && imageLabels[i])
      contentParts.push({ text: String(imageLabels[i]) });
    if (att.mimeType === 'application/pdf') {
      contentParts.push({
        type: 'file',
        file: { filename: att.name || 'reference.pdf', file_data: att.dataUrl },
      });
    } else {
      contentParts.push({
        mimeType: att.mimeType || 'image/png',
        dataUrl:
          att.dataUrl ||
          `data:${att.mimeType || 'image/png'};base64,${att.data}`,
      });
    }
  });

  const { text } = await postChatVisionCompletion({
    base: validated.base,
    model: modelId,
    key: apiKey,
    fetcher,
    signal,
    timeoutMs: 120000,
    label: `${validated.name} 视觉模型`,
    systemPrompt,
    contentParts,
    schema,
    maxOutputTokens,
    reasoning: 'low',
    allowParameterRetry: !singlePassModel,
    ...(singlePassModel && {
      extraBody: isDeepSeekBase(validated.base)
        ? { thinking: { type: 'enabled' } }
        : { reasoning_effort: 'low' },
    }),
  });
  return text;
}
