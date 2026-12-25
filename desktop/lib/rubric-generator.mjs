// Automatically generates standard answers, teacher-ready grading rubrics, and scoring points
// for exam template questions using the configured Stage-2 Independent Review model (e.g. gemini-4-hydrogen).

import {
  MODELS,
  MODELS_BASE,
  isDecisionsModel,
  supportsThinkingLevel,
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
import { normalizeReferenceFiles } from './reference-files.mjs';

const SYSTEM_PROMPT = [
  '你是资深学科命题与阅卷组长。任务：根据试卷图像（以及教师可选提供的生成要求与参考文件），为指定题目撰写严谨、可直接用于自动化辅助阅卷的“标准答案与评分细则”。',
  '核心要求：',
  '1. 仔细阅读整页上下文（如有大题题干、实验装置图、已知条件或背景材料）以及目标题目的局部特写。',
  '2. 独立依据学科规范给出准确的标准答案。若图中已有学生手写作答，严禁盲从学生内容，必须独立求解并给出真正正确的标准答案；若图片本身就是官方参考答案或评分标准，则忠实整理。',
  '3. 若教师提供了“生成要求”，必须优先严格遵守教师指定的评分口径、给分/扣分规则、格式要求或教材规范。',
  '4. 若教师上传了“参考文件”（如官方参考答案、评分标准、讲义、教材或补充图片/PDF/文档），请主动在参考文件中定位与目标题号及题干对应的内容，以此作为权威依据整理标准答案与评分细则，避免偏离参考口径。',
  '5. rubric（评分细则）需写清：标准答案、总分及各得分点的分值拆解（各点分值之和等于题目满分）、常见等价写法与容错规定（如符号/顺序/同义表述）、明确扣分或直接判 0 分的条件，以及白卷判 0 分、字迹模糊或裁切影响得分时选 review 的原则。语言精炼直接。',
  '6. scoringPoints 列出 1 至 5 个核心得分点（如“化学式”“配平”“双线桥”“列式”“最终结果”等），每个含简短 label（<=12字）与清晰判据 instruction。',
  '7. 若卷面上或参考文件中有明确分值，填入 inferredMaxScore；未印明则与教师设定满分一致。只返回严格 JSON。',
].join('\n');

const RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    title: { type: 'STRING' },
    inferredMaxScore: { type: 'NUMBER' },
    standardAnswer: { type: 'STRING' },
    rubric: { type: 'STRING' },
    scoringPoints: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          label: { type: 'STRING' },
          instruction: { type: 'STRING' },
        },
        required: ['label', 'instruction'],
      },
    },
  },
  required: ['title', 'standardAnswer', 'rubric', 'scoringPoints'],
};

function parseDataUrl(image, label) {
  const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(
    image || '',
  );
  if (!m) throw new Error(`${label}格式无效，请先载入样例试卷图像`);
  return { mimeType: m[1], data: m[2] };
}

export function parseGeneratedRubric(rawText, fallbackMaxScore = 3) {
  let cleaned = String(rawText || '').trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(cleaned);
  if (fence) cleaned = fence[1];

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    throw new Error('二轮复核模型返回的细则 JSON 格式无效');
  }

  const rubric = String(parsed?.rubric || '').trim();
  const standardAnswer = String(parsed?.standardAnswer || '').trim();
  if (!rubric && !standardAnswer) {
    throw new Error('模型未生成有效的标准答案或评分细则');
  }

  const combinedRubric =
    rubric ||
    `标准答案：${standardAnswer}。按标准答案与步骤评分，清楚白卷判 0 分，关键字迹模糊或裁切影响得分选择 review。`;

  const rawScore = Number(parsed?.inferredMaxScore);
  const inferredMaxScore =
    Number.isFinite(rawScore) && rawScore > 0 && rawScore <= 50
      ? Math.round(rawScore * 2) / 2
      : Number(fallbackMaxScore) || 3;

  const rawPoints = Array.isArray(parsed?.scoringPoints)
    ? parsed.scoringPoints
    : [];
  const scoringPoints = rawPoints
    .filter((p) => p && typeof p.label === 'string' && p.label.trim())
    .slice(0, 6)
    .map((p, idx) => ({
      id: `pt_${idx + 1}`,
      label: p.label.trim().slice(0, 24),
      instruction:
        typeof p.instruction === 'string' && p.instruction.trim()
          ? p.instruction.trim().slice(0, 160)
          : `按评分细则，“${p.label.trim()}”这一得分点是否得分？`,
    }));

  return {
    title: String(parsed?.title || '')
      .trim()
      .slice(0, 60),
    inferredMaxScore,
    standardAnswer: standardAnswer.slice(0, 1200),
    rubric: combinedRubric.slice(0, 3000),
    scoringPoints,
  };
}

function appendReferencePartsGoogle(parts, refs) {
  refs.forEach((ref, idx) => {
    const num = idx + 1;
    if (ref.kind === 'image') {
      parts.push({ text: `【教师参考文件 ${num}：${ref.name}（图片）】` });
      parts.push({ inlineData: { mimeType: ref.mimeType, data: ref.data } });
    } else if (ref.kind === 'pdf') {
      parts.push({ text: `【教师参考文件 ${num}：${ref.name}（PDF 文档）】` });
      parts.push({
        inlineData: { mimeType: 'application/pdf', data: ref.data },
      });
    } else {
      if (ref.text) {
        parts.push({
          text: `【教师参考文件 ${num}：${ref.name}（文档正文）】\n${ref.text}`,
        });
      }
      if (Array.isArray(ref.images)) {
        ref.images.forEach((img, imgIdx) => {
          parts.push({
            text: `【教师参考文件 ${num} 附图 ${imgIdx + 1}：${ref.name} / ${img.name}】`,
          });
          parts.push({
            inlineData: { mimeType: img.mimeType, data: img.data },
          });
        });
      }
    }
  });
}

/**
 * Generate standard answer, scoring rubric, and scoring points for a question using
 * the Stage-2 Independent Review model (`review`).
 */
export async function generateQuestionRubric({
  question,
  title = '',
  maxScore = 3,
  scoreStep = 1,
  cropImage,
  fullPaperImage = '',
  requirements = '',
  teacherHint = '',
  referenceFiles = [],
  providerConfig,
  fetcher = fetch,
  signal,
}) {
  const started = performance.now();
  const qNum = String(question || '').trim() || '当前题';
  const crop = parseDataUrl(cropImage, '题目区域图像');
  const full = fullPaperImage
    ? parseDataUrl(fullPaperImage, '整卷参考图像')
    : null;
  const refs = normalizeReferenceFiles(referenceFiles);

  const reqText = String(requirements || '').trim();
  const hintText = String(teacherHint || '').trim();
  const effectiveRequirements = [
    reqText,
    hintText && hintText !== reqText ? hintText : '',
  ]
    .filter(Boolean)
    .join('\n')
    .slice(0, 4000);

  const promptLines = [
    `目标题号：第 ${qNum} 题`,
    title ? `参考标题：${title}` : '',
    `教师当前设定满分：${maxScore} 分（分值步长 ${scoreStep} 分）`,
    effectiveRequirements
      ? `教师生成要求（请严格遵守）：\n${effectiveRequirements}`
      : '',
    refs.length
      ? `教师已上传 ${refs.length} 份参考文件（${refs.map((r) => r.name).join('、')}），请结合参考文件中的对应题号、标准答案、评分标准或背景资料综合整理。`
      : '',
    full
      ? '下面先提供“整张试卷全图”作为大题题干与上下文参考，紧接着提供“目标题目局部特写”' +
        (refs.length ? '以及教师上传的参考文件' : '') +
        '。请重点为局部特写对应的这一题生成标准答案、评分细则和得分点。'
      : '下面提供目标题目区域图像' +
        (refs.length ? '以及教师上传的参考文件' : '') +
        '，请为该题生成标准答案、评分细则和得分点。',
  ].filter(Boolean);
  const userText = promptLines.join('\n');
  const timeoutMs = refs.length
    ? Math.max(MODELS.review.timeoutMs, 90000)
    : MODELS.review.timeoutMs;

  const active = providerConfig?.active || 'google';

  if (active === 'google') {
    const apiKey = providerConfig?.googleApiKey?.trim() || '';
    if (!apiKey) throw new Error('请先在设置中配置 Google AI Studio API Key');
    const models = validateGoogleModels(providerConfig?.googleModels);
    // Explicitly invoke the Stage-2 Independent Review model
    const modelId = models.review || MODELS.review.id;
    if (isDecisionsModel(modelId)) {
      throw new Error(
        `Decisions 分类模型（${modelId}）不支持生成评分细则，请先在复核模型中配置生成式视觉模型`,
      );
    }
    const useThinking = supportsThinkingLevel(modelId);

    const parts = [{ text: userText }];
    if (full) {
      parts.push({ text: '【整张试卷全图（题干与上下文参考）】' });
      parts.push({ inlineData: { mimeType: full.mimeType, data: full.data } });
    }
    parts.push({ text: `【目标题目局部区域：第 ${qNum} 题】` });
    parts.push({ inlineData: { mimeType: crop.mimeType, data: crop.data } });
    appendReferencePartsGoogle(parts, refs);

    const body = {
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents: [{ role: 'user', parts }],
      generationConfig: {
        ...(useThinking ? { thinkingConfig: { thinkingLevel: 'LOW' } } : {}),
        maxOutputTokens: 8192,
        responseMimeType: 'application/json',
        responseSchema: RESPONSE_SCHEMA,
      },
    };

    const response = await postJson({
      url: MODELS_BASE + encodeURIComponent(modelId) + ':generateContent',
      body,
      apiKey,
      timeoutMs,
      signal,
      fetcher,
    });
    if (!response.ok)
      throw await apiError(response, `二轮复核模型 (${modelId})`, [apiKey]);
    const data = await response.json();
    const candidate = data?.candidates?.[0];
    if (candidate?.finishReason !== 'STOP') {
      throw new Error(`二轮复核模型 (${modelId}) 未完整返回细则内容`);
    }
    const text = (candidate.content?.parts || [])
      .filter((p) => !p.thought && typeof p.text === 'string')
      .map((p) => p.text)
      .join('');

    return {
      ...parseGeneratedRubric(text, maxScore),
      modelId,
      referenceFileCount: refs.length,
      elapsedMs: Math.round(performance.now() - started),
    };
  }

  // Custom OpenAI-compatible vision provider -> also explicitly use Stage-2 review model
  const profile = (providerConfig?.customProfiles || []).find(
    (p) => p.base === active,
  );
  if (!profile) throw new Error('当前自定义供应商配置不存在');
  const validated = validateProfile(profile);
  const apiKey = providerConfig?.customKeys?.[validated.base]?.trim() || '';
  if (!apiKey) throw new Error(`请先填写 ${validated.name} 的 API Key`);
  const plan = buildExecutionPlan(providerConfig);
  const modelId =
    plan.capabilities.primaryVisionModel || validated.models.review;

  // DeepSeek official endpoint supports image/text rubric references first; PDF blocked pre-request.
  if (isDeepSeekBase(validated.base) && refs.some((r) => r.kind === 'pdf')) {
    throw Object.assign(
      new Error(
        `当前接口（${validated.name}）首版生成细则暂不支持 PDF 参考文件，请将 PDF 转成图片后再上传（或使用纯文字/手填要求；Google 入口仍支持 PDF）`,
      ),
      { statusCode: 400 },
    );
  }

  const contentParts = [{ text: userText }];
  if (full) {
    contentParts.push({ text: '【整张试卷全图（题干与上下文参考）】' });
    contentParts.push({ dataUrl: fullPaperImage });
  }
  contentParts.push({ text: `【目标题目局部区域：第 ${qNum} 题】` });
  contentParts.push({ dataUrl: cropImage });
  for (const ref of refs) {
    if (ref.kind === 'image') {
      contentParts.push({ text: `【教师参考文件：${ref.name}（图片）】` });
      contentParts.push({ dataUrl: ref.dataUrl });
    } else if (ref.kind === 'pdf') {
      contentParts.push({ text: `【教师参考文件：${ref.name}（PDF 文档）】` });
      contentParts.push({
        type: 'file',
        file: { filename: ref.name, file_data: ref.dataUrl },
      });
    } else {
      if (ref.text) {
        contentParts.push({
          text: `【教师参考文件：${ref.name}（文字内容）】\n${ref.text}`,
        });
      }
      for (const img of ref.images || []) {
        contentParts.push({ text: `【参考附图：${ref.name} / ${img.name}】` });
        contentParts.push({ dataUrl: img.dataUrl });
      }
    }
  }

  const { text } = await postChatVisionCompletion({
    base: validated.base,
    model: modelId,
    key: apiKey,
    fetcher,
    signal,
    timeoutMs,
    label: '细则生成视觉模型',
    systemPrompt: SYSTEM_PROMPT,
    contentParts,
    schema: RESPONSE_SCHEMA,
    maxOutputTokens: 8192,
    reasoning: 'low',
  });

  return {
    ...parseGeneratedRubric(text, maxScore),
    modelId,
    referenceFileCount: refs.length,
    elapsedMs: Math.round(performance.now() - started),
  };
}
