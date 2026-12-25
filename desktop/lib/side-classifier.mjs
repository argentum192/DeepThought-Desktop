// Optional low-confidence AI Decision-model fallback for Front/Back template classification.
// Only invoked when the user explicitly enables `scanner.sideFallbackToAi` AND local visual
// layout fingerprint matching reports an ambiguous margin (< 0.06). Reuses src/ transport & config.

import {
  DECISIONS_URL,
  DEFAULT_MODEL_IDS,
  MODELS_BASE,
  isDecisionsModel,
  validateGoogleModels,
} from '../engine/adapters/models/gemini/config.js';
import { postJson } from '../engine/adapters/models/gemini/transport.js';
import { apiError } from '../engine/adapters/models/gemini/errors.js';
import {
  postChatVisionCompletion,
  validateProfile,
} from '../engine/adapters/models/chat-compatible.js';
import { buildExecutionPlan } from '../public/shared/execution-plan.js';
import { normalizePageSide } from './score-export.mjs';

function parseDataUrl(dataUrl) {
  const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(
    String(dataUrl || ''),
  );
  if (!m) throw new Error('试卷缩略图格式无效（仅支持 PNG/JPEG/WebP）');
  return { mimeType: m[1], base64: m[2] };
}

function summarizeCandidate(tpl, idx) {
  const sideText =
    tpl.side === 'front' || tpl.pageSide === 'front'
      ? '正面'
      : tpl.side === 'back' || tpl.pageSide === 'back'
        ? '背面'
        : tpl.side === 'single' || tpl.pageSide === 'single'
          ? '单面'
          : '未标注面次';
  const qList = (tpl.questions || [])
    .slice(0, 12)
    .map((q) => q.question)
    .filter(Boolean)
    .join('、');
  const desc = tpl.description ? `；说明：${tpl.description}` : '';
  return `选项 ${idx + 1}：模板「${tpl.name}」（${sideText}，题号：${qList || '无'}${desc}）`;
}

export async function classifyPaperSideWithModel({
  image,
  candidates = [],
  providerConfig,
  fetcher = fetch,
  signal,
}) {
  if (!Array.isArray(candidates) || candidates.length < 2) {
    throw new Error('至少需要 2 个候选模板才能进行正反面决策分类');
  }
  const { mimeType, base64 } = parseDataUrl(image);
  const started = performance.now();

  const choiceMap = new Map();
  const criteria = {};
  candidates.forEach((tpl, idx) => {
    const key = `tpl_${idx}`;
    choiceMap.set(key, tpl);
    criteria[key] = summarizeCandidate(tpl, idx);
  });
  criteria.unknown = '试卷模糊、空白或与所有候选模板均明显不符，无法确定';

  const active = providerConfig?.active || 'google';
  let chosenKey = 'unknown';
  let confidence = 0;
  let modelId = '';

  if (active === 'google') {
    const apiKey = providerConfig?.googleApiKey?.trim() || '';
    if (!apiKey) throw new Error('请先在设置中配置 Google AI Studio API Key');
    const models = validateGoogleModels(
      providerConfig?.googleModels || DEFAULT_MODEL_IDS,
    );
    modelId = models.decision;

    if (isDecisionsModel(modelId)) {
      // Native Gemini Decisions API (ultra-fast low-res classification)
      const res = await postJson({
        url: DECISIONS_URL,
        apiKey,
        timeoutMs: 25000,
        signal,
        fetcher,
        body: {
          model: modelId,
          input: [
            {
              type: 'text',
              text:
                '请判断这张扫描试卷图片属于以下哪一个试卷模板（正面或背面），主要依据印制标题、大题号、题干版式与页码判断，忽略学生手写笔迹。\n' +
                candidates.map((t, i) => summarizeCandidate(t, i)).join('\n'),
            },
            {
              type: 'image',
              data: base64,
              mime_type: mimeType,
              resolution: 'low',
            },
          ],
          questions: {
            template: {
              type: 'choice',
              instructions: '选择最匹配当前扫描页版面与题号的候选模板。',
              criteria,
            },
          },
        },
      });
      if (!res.ok) throw new Error(`决策模型分类失败 (HTTP ${res.status})`);
      const data = await res.json();
      const ans = data?.answers?.template;
      if (ans?.type === 'choice' && typeof ans.choice === 'string') {
        chosenKey = ans.choice;
        confidence = Number.isFinite(ans.confidence) ? ans.confidence : 0;
      }
    } else {
      // Generative Google Vision model fallback
      const allowedKeys = [...choiceMap.keys(), 'unknown'];
      const res = await postJson({
        url: `${MODELS_BASE}${encodeURIComponent(modelId)}:generateContent`,
        apiKey,
        timeoutMs: 30000,
        signal,
        fetcher,
        body: {
          contents: [
            {
              role: 'user',
              parts: [
                {
                  text:
                    '请根据试卷印制标题、题号与版面布局判断该扫描页对应的模板，仅返回 JSON：{"choice":"<key>","confidence":0.0-1.0}。\n可选 key：\n' +
                    Object.entries(criteria)
                      .map(([k, v]) => `- ${k}: ${v}`)
                      .join('\n'),
                },
                { inline_data: { mime_type: mimeType, data: base64 } },
              ],
            },
          ],
          generationConfig: {
            temperature: 0,
            responseMimeType: 'application/json',
            responseSchema: {
              type: 'OBJECT',
              properties: {
                choice: { type: 'STRING', enum: allowedKeys },
                confidence: { type: 'NUMBER' },
              },
              required: ['choice', 'confidence'],
            },
          },
        },
      });
      if (!res.ok)
        throw new Error(apiError(res.status, await res.text().catch(() => '')));
      const data = await res.json();
      const txt =
        data?.candidates?.[0]?.content?.parts
          ?.map((p) => p.text || '')
          .join('') || '';
      const parsed = JSON.parse(txt.replace(/^```json\s*|\s*```$/g, '').trim());
      if (allowedKeys.includes(parsed?.choice)) {
        chosenKey = parsed.choice;
        confidence = Math.max(0, Math.min(1, Number(parsed.confidence) || 0));
      }
    }
  } else {
    const profile = (providerConfig?.customProfiles || []).find(
      (p) => p.base === active,
    );
    if (!profile) throw new Error('当前自定义供应商配置不存在');
    const validated = validateProfile(profile);
    const apiKey = providerConfig?.customKeys?.[validated.base]?.trim() || '';
    if (!apiKey) throw new Error(`请先填写 ${validated.name} 的 API Key`);
    const plan = buildExecutionPlan(providerConfig);
    modelId = plan.capabilities.primaryVisionModel || validated.models.decision;
    const allowedKeys = [...choiceMap.keys(), 'unknown'];
    const { text } = await postChatVisionCompletion({
      base: validated.base,
      model: modelId,
      key: apiKey,
      fetcher,
      signal,
      timeoutMs: 60000,
      label: '选面视觉模型',
      systemPrompt:
        '请根据试卷印制标题、大题号与版面布局判断所属模板，只输出指定 JSON。',
      userPrompt:
        '请判断这张扫描试卷对应哪个模板。可选 key 及含义：\n' +
        Object.entries(criteria)
          .map(([k, v]) => `- ${k}: ${v}`)
          .join('\n'),
      images: [{ mimeType, data: base64, label: '' }],
      schema: {
        type: 'OBJECT',
        properties: {
          choice: { type: 'STRING', enum: allowedKeys },
          confidence: { type: 'NUMBER' },
        },
        required: ['choice', 'confidence'],
      },
      maxOutputTokens: 1024,
      reasoning: 'low',
      extraBody: { temperature: 0 },
    });
    const parsed = JSON.parse(
      String(text)
        .replace(/^```json\s*|\s*```$/g, '')
        .trim(),
    );
    if (allowedKeys.includes(parsed?.choice)) {
      chosenKey = parsed.choice;
      confidence = Math.max(0, Math.min(1, Number(parsed.confidence) || 0));
    }
  }

  const matched = choiceMap.get(chosenKey) || null;
  return {
    matched: Boolean(matched),
    templateId: matched?.id || '',
    templateName: matched?.name || '',
    side: matched ? normalizePageSide(matched.side || matched.pageSide) : '',
    confidence: Math.round(confidence * 1000) / 1000,
    modelId,
    elapsedMs: Math.round(performance.now() - started),
  };
}
