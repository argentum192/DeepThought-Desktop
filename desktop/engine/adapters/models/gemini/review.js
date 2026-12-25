import { classIds, criteriaFor, pointsFor } from '../../../domain/task-spec.js';
import { validateInput } from './input.js';
import { assessmentTask, evaluatePointMarks } from '../../../domain/point-comparison.js';

// 独立复核不传 Decisions 的分数、概率或结论，避免锚定效应。
export function makeReviewRequest(
  task,
  image,
  settings,
  { problemReview = false, precedents = [], primary = false } = {},
) {
  validateInput(image, settings);
  const request = {
    systemInstruction: { parts: [{ text: task.prompts.review }] },
    contents: [
      {
        role: 'user',
        parts: [
          { text: `题号：${settings.question}\n评分细则：${settings.rubric}` },
          { inlineData: { mimeType: 'image/png', data: image.split(',')[1] } },
        ],
      },
    ],
    generationConfig: {
      thinkingConfig: { thinkingLevel: 'LOW' },
      maxOutputTokens: 2048,
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: {
          grade: { type: 'STRING', enum: classIds(task) },
          legible: { type: 'BOOLEAN' },
          answerAreaComplete: { type: 'BOOLEAN' },
          cropAffectsScore: { type: 'BOOLEAN' },
          cropReason: { type: 'STRING' },
          zeroBasis: { type: 'STRING', enum: [...task.zeroBases] },
          confidence: { type: 'NUMBER' },
          transcription: { type: 'STRING' },
          reason: { type: 'STRING' },
        },
        required: [
          'grade',
          'legible',
          'answerAreaComplete',
          'cropAffectsScore',
          'cropReason',
          'zeroBasis',
          'confidence',
          'transcription',
          'reason',
        ],
      },
    },
  };
  if (problemReview) {
    request.systemInstruction.parts[0].text += task.prompts.problemReview;
    Object.assign(request.generationConfig.responseSchema.properties, {
      problemType: { type: 'STRING', enum: ['none', 'card_crop', 'uncertain'] },
      problemConfidence: { type: 'NUMBER' },
      problemEvidence: { type: 'STRING' },
    });
    request.generationConfig.responseSchema.required.push(
      'problemType',
      'problemConfidence',
      'problemEvidence',
    );
  }
  if (precedents.length) {
    request.systemInstruction.parts[0].text +=
      ' 第一张图是本次待评答卷。后面带编号的材料都是本轮教师判例，图片紧跟所属判例。教师说明是以往个案依据。比较当前卷的具体写法和评分细则，自行决定是否沿用某个判例的给分理由。仅得分相同不能证明写法相同。其余得分点仍须按当前原图独立判断，不能照抄判例总分。字迹不可辨或依据不适用时选 none。在 precedentReason 说明对应笔迹或不沿用的原因。';
    const schema = request.generationConfig.responseSchema;
    schema.properties.precedentId = {
      type: 'STRING',
      enum: ['none', ...precedents.map((p) => p.id)],
    };
    schema.properties.precedentReason = { type: 'STRING' };
    schema.required.push('precedentId', 'precedentReason');
    const parts = request.contents[0].parts;
    for (const p of precedents) {
      parts.push({
        text:
          '本题判例 ' + JSON.stringify({ id: p.id, teacherScore: p.score, teacherReason: p.note }),
      });
      if (p.image)
        parts.push({ inlineData: { mimeType: 'image/png', data: p.image.split(',')[1] } });
    }
  }
  const points = assessmentTask(task, settings).scoringPoints;
  if (points.length) {
    const schema = request.generationConfig.responseSchema;
    schema.properties.pointMarks = {
      type: 'OBJECT',
      properties: Object.fromEntries(
        points.map(({ id, instruction }) => [
          id,
          {
            type: 'STRING',
            enum: ['earned', 'missed', 'unknown'],
            description: instruction,
          },
        ]),
      ),
      required: points.map((point) => point.id),
    };
    schema.properties.pointNotes = {
      type: 'OBJECT',
      properties: Object.fromEntries(
        points.map(({ id, label }) => [
          id,
          {
            type: 'STRING',
            description: label + '的可见依据。用短句指明笔迹位置和写法，无法辨认则说明原因。',
          },
        ]),
      ),
      required: points.map(({ id }) => id),
    };
    schema.required.push('pointMarks', 'pointNotes');
    request.systemInstruction.parts[0].text +=
      ' 逐项返回 pointMarks，得分用 earned，确定未得分用 missed，无法看清用 unknown。pointNotes 的每一项用短句说明该处笔迹的位置和可见写法。';
  }
  if (primary) {
    const gradeRules = Object.entries(criteriaFor(task))
      .map(([id, desc]) => `${id}：${desc}`)
      .join('；');
    request.systemInstruction.parts[0].text +=
      ` 各分数档定义：${gradeRules}。` +
      ' 作为快判初筛，请保守评估 confidence：若对关键笔迹、得分点或裁切存在任何疑虑，请如实给出低于 0.80 的自评或直接选择 review，切勿虚高打分。';
  }
  return request;
}

export function interpretReview(
  task,
  data,
  model = 'Hydrogen',
  problemReview = model === 'Carbon',
  precedents = [],
) {
  const candidate = data?.candidates?.[0];
  if (candidate?.finishReason !== 'STOP') throw new Error(`${model} 未完整返回判分结果`);
  const text = (candidate.content?.parts || [])
    .filter((p) => !p.thought && typeof p.text === 'string')
    .map((p) => p.text)
    .join('');
  return parseReviewText(task, text, model, problemReview, data.usageMetadata, precedents);
}

export function parseReviewText(task, text, model, problemReview, usage = null, precedents = []) {
  let r;
  try {
    r = JSON.parse(text);
  } catch {
    throw new Error(`${model} 返回的 JSON 无效`);
  }
  if (
    !r ||
    !classIds(task).includes(r.grade) ||
    typeof r.legible !== 'boolean' ||
    typeof r.confidence !== 'number' ||
    !Number.isFinite(r.confidence) ||
    r.confidence < 0 ||
    r.confidence > 1 ||
    typeof r.transcription !== 'string' ||
    typeof r.reason !== 'string' ||
    r.reason.length > 1500 ||
    r.transcription.length > 2000
  )
    throw new Error(`${model} 判分结构异常`);
  if (typeof r.answerAreaComplete !== 'boolean' || !task.zeroBases.includes(r.zeroBasis))
    throw new Error(`${model} 缺少答题区完整性或零分依据`);
  if (
    typeof r.cropAffectsScore !== 'boolean' ||
    typeof r.cropReason !== 'string' ||
    r.cropReason.length > 1500
  )
    throw new Error(`${model} 缺少有效的裁切影响说明`);
  if (
    problemReview &&
    (!['none', 'card_crop', 'uncertain'].includes(r.problemType) ||
      typeof r.problemConfidence !== 'number' ||
      !Number.isFinite(r.problemConfidence) ||
      r.problemConfidence < 0 ||
      r.problemConfidence > 1 ||
      typeof r.problemEvidence !== 'string' ||
      r.problemEvidence.length > 1500)
  )
    throw new Error(`${model} 缺少有效的问题卷终审依据`);
  let precedent;
  if (precedents.length) {
    const source = precedents.find((p) => p.id === r.precedentId);
    if (
      (!source && r.precedentId !== 'none') ||
      typeof r.precedentReason !== 'string' ||
      !r.precedentReason.trim() ||
      r.precedentReason.length > 1500
    )
      throw new Error(`${model} 缺少有效的判例编号或比对理由`);
    precedent = {
      id: source?.id || null,
      recordId: source?.recordId || null,
      reason: r.precedentReason.trim(),
    };
  }
  const score = pointsFor(task, r.grade);
  const evaluated = evaluatePointMarks(task.scoringPoints, r.pointMarks, score);
  return {
    ...(precedent && { precedent }),
    pointMarks: evaluated.marks,
    ...(evaluated.conflict && {
      pointMarksConflict: true,
      pointMarksConflictReason: evaluated.reason,
    }),
    pointNotes: Object.fromEntries(
      task.scoringPoints.flatMap(({ id }) => {
        const note = r.pointNotes?.[id];
        return typeof note === 'string' && note.trim() ? [[id, note.trim().slice(0, 220)]] : [];
      }),
    ),
    problemType: r.problemType,
    problemConfidence: r.problemConfidence,
    problemEvidence: r.problemEvidence,
    score,
    legible: r.legible,
    answerAreaComplete: r.answerAreaComplete,
    cropAffectsScore: r.cropAffectsScore,
    cropReason: r.cropReason,
    zeroBasis: r.zeroBasis,
    confidence: r.confidence,
    transcription: r.transcription,
    reason: r.reason,
    usage,
  };
}
