// Vision-model automatic exam question layout segmentation.
// Uses Gemini standard [ymin, xmin, ymax, xmax] 0..1000 bounding boxes for high spatial precision,
// supporting both Google AI Studio (generateContent) and custom OpenAI-compatible vision endpoints.

import crypto from 'node:crypto';
import { requestVisionJson } from './vision-json.mjs';

const SYSTEM_PROMPT = [
  '你是试卷版面分析与切题专家。任务：在给定的一张试卷图片中，定位每一道需要独立批改的题目（含小题，如 18(3)、18(4)、18(5) 或 1、2、3）的完整作答区域。',
  '要求：',
  '1. box_2d 使用 [ymin, xmin, ymax, xmax]，坐标系为 0 到 1000 的整数（0 为左上角，1000 为右下角）。',
  '2. 每个框必须完整包住该题题号与学生手写作答的全部笔迹，不要裁切文字边缘，也尽量避免包含无关的相邻题目。',
  '3. 若卷面上印有分值（如“（3分）”、“3分”），提取到 maxScore；未标明则按合理默认填写（如 2 或 3）。',
  '4. 按阅读顺序（从上到下、先左栏后右栏）输出所有检测到的题目。只返回严格 JSON。',
].join('\n');

const RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    paperTitle: { type: 'STRING' },
    questions: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          question: { type: 'STRING' },
          title: { type: 'STRING' },
          maxScore: { type: 'NUMBER' },
          box_2d: {
            type: 'ARRAY',
            items: { type: 'NUMBER' },
          },
        },
        required: ['question', 'box_2d'],
      },
    },
  },
  required: ['questions'],
};

/**
 * Parse, validate, pad, clamp, and sort detected question regions.
 */
export function parseLayoutResult(rawText, { pad = 0.01 } = {}) {
  let cleaned = String(rawText || '').trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(cleaned);
  if (fence) cleaned = fence[1];

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    throw new Error('AI 切题返回的 JSON 格式无效');
  }

  const list = Array.isArray(parsed?.questions) ? parsed.questions : [];
  const regions = [];

  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (!item || !Array.isArray(item.box_2d) || item.box_2d.length !== 4) continue;
    let [ymin, xmin, ymax, xmax] = item.box_2d.map(Number);
    if (![ymin, xmin, ymax, xmax].every(Number.isFinite)) continue;

    // Auto-handle 0..1 vs 0..1000 scale gracefully
    const maxCoord = Math.max(ymin, xmin, ymax, xmax);
    const scale = maxCoord <= 1.05 ? 1 : 1000;
    ymin /= scale;
    xmin /= scale;
    ymax /= scale;
    xmax /= scale;

    if (ymax <= ymin || xmax <= xmin) continue;

    const x1 = Math.max(0, xmin - pad);
    const y1 = Math.max(0, ymin - pad);
    const x2 = Math.min(1, xmax + pad);
    const y2 = Math.min(1, ymax + pad);
    const w = x2 - x1;
    const h = y2 - y1;
    if (w < 0.03 || h < 0.025) continue;

    const rawScore = Number(item.maxScore);
    const maxScore =
      Number.isFinite(rawScore) && rawScore > 0 && rawScore <= 50
        ? Math.round(rawScore * 2) / 2
        : 3;

    regions.push({
      id: `auto-${crypto.randomUUID().slice(0, 8)}`,
      question: String(item.question || `第${i + 1}题`)
        .trim()
        .slice(0, 40),
      title: String(item.title || '')
        .trim()
        .slice(0, 80),
      maxScore,
      scoreStep: Number.isInteger(maxScore) ? 1 : 0.5,
      taskPackId: '',
      rubric: '',
      scoringPoints: [],
      box: {
        x: Math.round(x1 * 10000) / 10000,
        y: Math.round(y1 * 10000) / 10000,
        w: Math.round(w * 10000) / 10000,
        h: Math.round(h * 10000) / 10000,
      },
    });
  }

  // Sort in natural reading order (top-to-bottom, with row tolerance of 4% height)
  regions.sort((a, b) => {
    if (Math.abs(a.box.y - b.box.y) > 0.04) return a.box.y - b.box.y;
    return a.box.x - b.box.x;
  });

  return {
    paperTitle: String(parsed?.paperTitle || '')
      .trim()
      .slice(0, 80),
    questions: regions,
  };
}

export async function detectPaperQuestions({
  image,
  providerConfig,
  hintQuestions = [],
  fetcher = fetch,
  signal,
}) {
  const userPrompt = hintQuestions.length
    ? `请在这张试卷上定位以下题目的作答区域：${hintQuestions.map((q) => `${q.question}（满分${q.maxScore}分）`).join('、')}。保持题号一致。`
    : '请识别这张试卷中所有需要批改的题目及其手写作答区域，输出每个题目的题号、简短名称、分值与 box_2d。';

  const text = await requestVisionJson({ image, providerConfig, fetcher, signal,
    userPrompt, systemPrompt: SYSTEM_PROMPT, schema: RESPONSE_SCHEMA });
  return parseLayoutResult(text);
}
