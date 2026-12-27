import { makeReviewRequest, parseReviewText } from './gemini/review.js';
import { MODELS } from './gemini/config.js';
import { primaryAssessment } from './gemini/providers.js';
import { assessmentTask } from '../../domain/point-comparison.js';

export const STAGES = ['decision', 'review', 'carbon'];
export const STAGE_NAMES = {
  decision: '快判',
  review: '独立复核',
  carbon: '终审',
};
export const OPENROUTER_BASE = 'https://openrouter.ai/api/v1';
export const OPENROUTER_PRESET = Object.freeze({
  name: 'OpenRouter',
  base: OPENROUTER_BASE,
  models: Object.freeze({
    decision: 'google/gemini-3.5-flash-lite',
    review: 'google/gemini-4-hydrogen',
    carbon: 'google/gemini-4-carbon',
  }),
});
// Verified against OpenRouter /api/v1/models catalog (image input + response_format + max_tokens).
export const OPENROUTER_SUGGESTED_MODELS = Object.freeze([
  'google/gemini-3.5-flash-lite',
  'google/gemini-3.8-flash',
  'google/gemini-4-hydrogen',
  'google/gemini-4-carbon',
  'openai/gpt-4.1-mini',
  'openai/gpt-4.1',
  'qwen/qwen3-vl-30b-a3b-instruct',
]);
export const DEEPSEEK_BASE = 'https://api.deepseek.com';
export const DEEPSEEK_LEGACY_BASE = 'https://api.deepseek.com/v1';
export const DEEPSEEK_PRESET = Object.freeze({
  name: 'DeepSeek 官方',
  base: DEEPSEEK_BASE,
  singleModel: true,
  settingsMode: 'simple',
  models: Object.freeze({
    decision: 'deepseek-flash',
    review: 'deepseek-flash',
    carbon: 'deepseek-flash',
  }),
});
export const DEEPSEEK_SUGGESTED_MODELS = Object.freeze(['deepseek-flash']);
export const DEEPSEEK_TEXT_MODELS = Object.freeze([
  'deepseek-v4-pro',
  'deepseek-chat',
  'deepseek-reasoner',
]);

// Image limits (official DeepSeek vision docs): stricter of local and service limits.
export const CHAT_IMAGE_LIMITS = Object.freeze({
  maxSingleImageBytes: 32 * 1024 * 1024,
  maxBodyBytes: 48 * 1024 * 1024,
  maxSidePixels: 8192,
  maxSidePixelsManyImages: 4096,
  manyImagesThreshold: 15,
});

export function normalizeBase(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('请填写完整的 HTTPS API 基础地址');
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.hostname.includes('*')
  )
    throw new Error('API 基础地址须为 HTTPS，且只能包含主机、端口和路径');
  const base = url.href.replace(/\/+$/, '');
  if (base.endsWith('/chat/completions'))
    throw new Error('请填写基础地址，去掉末尾的 /chat/completions');
  return base;
}

export function isOpenRouterBase(base) {
  try {
    return new URL(normalizeBase(base)).hostname === 'openrouter.ai';
  } catch {
    return false;
  }
}

export function isDeepSeekBase(base) {
  try {
    return new URL(normalizeBase(base)).hostname === 'api.deepseek.com';
  } catch {
    return false;
  }
}

export function isDeepSeekVisionModel(model) {
  return /^deepseek-(?:flash|v4-flash|v4-flash-vision)(?:-[\w.-]+)?$/i.test(
    String(model || '').trim(),
  );
}

export function isDeepSeekTextOnlyModel(model) {
  return /^deepseek-(?:v4-pro|chat|reasoner)(?:-[\w.-]+)?$/i.test(
    String(model || '').trim(),
  );
}

export {
  canonicalModelId,
  modelCheckKey,
} from '../../../public/shared/execution-plan.js';

export function stripUnsupportedChatParams(body, errorMessage) {
  const next = { ...body };
  let changed = false;
  if (
    Object.hasOwn(next, 'response_format') &&
    /response_format|json_object|structured\s+output/i.test(errorMessage)
  ) {
    delete next.response_format;
    changed = true;
  }
  if (
    (Object.hasOwn(next, 'reasoning_effort') ||
      Object.hasOwn(next, 'thinking')) &&
    /reasoning_effort|thinking/i.test(errorMessage)
  ) {
    delete next.reasoning_effort;
    delete next.thinking;
    changed = true;
  }
  return changed ? next : null;
}

function cleanModelId(id, stage) {
  const value = String(id || '').trim();
  if (!value) return '';
  if (value.length > 200 || /\s/.test(value))
    throw new Error('请填写有效的' + STAGE_NAMES[stage] + '模型 ID');
  return value;
}

export function validateProfile({
  name,
  base,
  models,
  singleModel,
  settingsMode,
  primaryModel,
}) {
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 100)
    throw new Error('请填写供应商名称（最多 100 字）');
  const normalizedBase = normalizeBase(base);
  const rawSlots = {
    decision: cleanModelId(models?.decision, 'decision'),
    review: cleanModelId(models?.review, 'review'),
    carbon: cleanModelId(models?.carbon, 'carbon'),
  };
  const nonEmpty = STAGES.map((s) => rawSlots[s]).filter(Boolean);
  if (!nonEmpty.length) throw new Error('请至少填写一个模型 ID');

  const distinctCanonical = new Set(
    nonEmpty.map((id) => {
      // Canonical identity without importing backend code into public modules.
      let key = id;
      if (isDeepSeekBase(normalizedBase)) {
        const lower = id.toLowerCase();
        key =
          lower === 'deepseek-flash' ||
          lower === 'deepseek-v4-flash' ||
          lower === 'deepseek-v4-flash-vision-exp'
            ? 'deepseek-flash'
            : lower;
      }
      return `${normalizedBase.toLowerCase()}|${key}`;
    }),
  );
  const isSingle = singleModel === true || distinctCanonical.size === 1;
  const cleanPrimary = String(primaryModel || '').trim();
  if (cleanPrimary && (cleanPrimary.length > 200 || /\s/.test(cleanPrimary)))
    throw new Error('请填写有效的视觉模型 ID');

  const selected = {};
  if (isSingle) {
    const primary =
      cleanPrimary || rawSlots.review || rawSlots.decision || rawSlots.carbon;
    for (const stage of STAGES) selected[stage] = primary;
  } else {
    // Compatibility mapping only: fills empty legacy slots so old callers never read undefined,
    // while the execution plan forbids extra stages on models that are not independently configured.
    selected.review = rawSlots.review || rawSlots.decision || rawSlots.carbon;
    selected.decision = rawSlots.decision || selected.review;
    selected.carbon = rawSlots.carbon || selected.review;
  }
  return {
    name: name.trim(),
    base: normalizedBase,
    models: selected,
    ...(isSingle ? { singleModel: true } : {}),
    ...(settingsMode === 'simple' || settingsMode === 'advanced'
      ? { settingsMode }
      : {}),
    ...(cleanPrimary ? { primaryModel: cleanPrimary } : {}),
  };
}

function chatApiError(status, payload, label, secrets = []) {
  const err = payload?.error;
  const code =
    typeof err?.code === 'string' || typeof err?.code === 'number'
      ? String(err.code)
      : '';
  const type = typeof err?.type === 'string' ? err.type : '';
  const providerName =
    typeof err?.metadata?.provider_name === 'string'
      ? err.metadata.provider_name
      : '';
  let message = typeof err?.message === 'string' ? err.message : '';
  for (const secret of secrets) {
    if (!secret) continue;
    message = message.replaceAll(secret, '[已隐藏密钥]');
    const trimmed = typeof secret === 'string' ? secret.trim() : '';
    if (trimmed) message = message.replaceAll(trimmed, '[已隐藏密钥]');
  }
  message = message
    .replace(
      /(?:AIza[\w-]+|AQ\.[\w.-]+|sk-or-v1-[\w-]+|sk-[A-Za-z0-9_-]{16,}|Bearer\s+\S+)/gi,
      '[已隐藏密钥]',
    )
    .replace(/https?:\/\/\S+/g, '[网址]')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, 600);
  const fallback = {
    400: '请求参数、图片输入或 JSON 格式不被接受',
    401: 'API Key 无效或未授权',
    402: '账户余额不足或需要充值',
    403: '权限或地区受限',
    404: '模型或接口不可用',
    429: '请求频率或配额受限',
  };
  const parts = [
    providerName,
    code !== String(status) ? code : '',
    type,
    message,
  ].filter(Boolean);
  return Object.assign(
    new Error(
      `${label}请求失败（HTTP ${status}）：${parts.join(' · ') || fallback[status] || '服务暂不可用'}`,
    ),
    { status },
  );
}

function extractMessageText(message) {
  const raw = message?.content;
  let text = '';
  if (typeof raw === 'string') {
    text = raw;
  } else if (Array.isArray(raw)) {
    text = raw
      .filter((part) => part?.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('');
  }
  const withoutThink = text.replace(/^\s*<think>[\s\S]*?<\/think>/i, '').trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(withoutThink);
  const candidate = fenced ? fenced[1].trim() : withoutThink;
  if (!candidate.startsWith('{')) {
    const firstBrace = candidate.indexOf('{');
    const lastBrace = candidate.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      const slice = candidate.slice(firstBrace, lastBrace + 1);
      try {
        JSON.parse(slice);
        return slice;
      } catch {}
    }
  }
  return candidate;
}

async function send(
  base,
  path,
  key,
  { body, signal, timeoutMs = 30000, fetcher = fetch, label = '供应商' } = {},
) {
  const token = key?.trim();
  if (!token) throw new Error('请在设置中填写此供应商的 API Key');
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error('请求已中止');
  }
  const normalizedBase = normalizeBase(base);
  const openRouter = isOpenRouterBase(normalizedBase);
  const deadline = AbortSignal.timeout(timeoutMs);
  const response = await fetcher(normalizedBase + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      Authorization: 'Bearer ' + token,
      ...(openRouter && { 'X-Title': 'Gemini Grader' }),
      ...(body && { 'Content-Type': 'application/json' }),
    },
    body: body && JSON.stringify(body),
    credentials: 'omit',
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
  });
  if (!response.ok) {
    let payload = null;
    try {
      payload = await response.json();
    } catch {}
    throw chatApiError(response.status, payload, label, [token]);
  }
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error(`${label}返回了非 JSON 响应，请检查基础地址`);
  }
  if (data?.error) {
    throw chatApiError(data.error.code || response.status || 200, data, label, [
      token,
    ]);
  }
  return data;
}

export async function listModels(base, key, fetcher) {
  const result = await send(base, '/models', key, {
    fetcher,
    label: '模型列表',
  });
  if (!Array.isArray(result?.data))
    throw new Error('此接口没有返回模型列表，可手动输入模型 ID');
  const extractIds = (items) =>
    [
      ...new Set(
        items
          .map((item) => item?.id)
          .filter(
            (id) => typeof id === 'string' && id.length && id.length <= 200,
          ),
      ),
    ].sort();
  if (isOpenRouterBase(base)) {
    const visionItems = result.data.filter(
      (item) =>
        item?.architecture?.input_modalities?.includes('image') ||
        /\bimage\b/i.test(String(item?.architecture?.modality || '')),
    );
    const visionIds = extractIds(visionItems);
    if (visionIds.length) return visionIds;
  }
  return extractIds(result.data);
}

export async function checkSingleChatModel({
  base,
  stage,
  model,
  name = '',
  key,
  fetcher = fetch,
}) {
  const prefix = name
    ? `${STAGE_NAMES[stage]} · ${name} · ${model}`
    : `${STAGE_NAMES[stage]} · ${model}`;
  try {
    const deepSeek = isDeepSeekBase(base);
    const body = {
      model,
      max_tokens: deepSeek ? 64 : 32,
      ...(deepSeek &&
        isDeepSeekVisionModel(model) && { thinking: { type: 'disabled' } }),
      messages: [{ role: 'user', content: 'Reply OK.' }],
    };
    let data;
    try {
      data = await send(base, '/chat/completions', key, {
        fetcher,
        label: STAGE_NAMES[stage],
        body,
      });
    } catch (err) {
      const fallbackBody =
        err?.status === 400 && body.thinking
          ? stripUnsupportedChatParams(body, err.message)
          : null;
      if (!fallbackBody) throw err;
      data = await send(base, '/chat/completions', key, {
        fetcher,
        label: STAGE_NAMES[stage],
        body: fallbackBody,
      });
    }
    const message = data.choices?.[0]?.message;
    const reply =
      extractMessageText(message) ||
      String(message?.reasoning_content || '').trim();
    if (!reply) throw new Error('未收到回复');
    return `${prefix}：文本连接成功`;
  } catch (error) {
    return `${prefix}：${error.message}`;
  }
}

export async function checkChatModels(profile, key, fetcher) {
  return Promise.all(
    STAGES.map((stage) =>
      checkSingleChatModel({
        base: profile.base,
        stage,
        model: profile.models[stage],
        key,
        fetcher,
      }),
    ),
  );
}

// ---------------------------------------------------------------------------
// Unified OpenAI-compatible / DeepSeek vision JSON request strategy.
// Only reads final message.content (never reasoning_content), enforces image/body
// limits, finish_reason, non-blank body and JSON structure. Never switches models.
// ---------------------------------------------------------------------------

export function badRequestError(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

export function schemaExample(schema) {
  if (!schema || typeof schema !== 'object') return {};
  if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[0];
  const type = String(schema.type || '').toUpperCase();
  if (type === 'OBJECT') {
    const props = schema.properties || {};
    const out = {};
    for (const [k, sub] of Object.entries(props)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype')
        continue;
      out[k] = schemaExample(sub);
    }
    return out;
  }
  if (type === 'ARRAY') {
    const item = schemaExample(schema.items || {});
    return item && typeof item === 'object' && !Object.keys(item).length
      ? []
      : [item];
  }
  if (type === 'NUMBER' || type === 'INTEGER') return 0;
  if (type === 'BOOLEAN') return true;
  return '';
}

function readPngSize(buf) {
  if (
    buf.length >= 24 &&
    buf.readUInt32BE(0) === 0x89504e47 &&
    buf.toString('ascii', 12, 16) === 'IHDR'
  ) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  return null;
}

function readJpegSize(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 < buf.length) {
    if (buf[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = buf[offset + 1];
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) break;
    const len = buf.readUInt16BE(offset + 2);
    if (len < 2) break;
    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb)
    ) {
      return {
        height: buf.readUInt16BE(offset + 5),
        width: buf.readUInt16BE(offset + 7),
      };
    }
    offset += 2 + len;
  }
  return null;
}

function readWebpSize(buf) {
  if (
    buf.length < 30 ||
    buf.toString('ascii', 0, 4) !== 'RIFF' ||
    buf.toString('ascii', 8, 12) !== 'WEBP'
  )
    return null;
  const fmt = buf.toString('ascii', 12, 16);
  if (fmt === 'VP8X') {
    return {
      width: 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16)),
      height: 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16)),
    };
  }
  if (fmt === 'VP8 ') {
    return {
      width: buf.readUInt16LE(26) & 0x3fff,
      height: buf.readUInt16LE(28) & 0x3fff,
    };
  }
  if (fmt === 'VP8L') {
    const bits = buf.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  return null;
}

export function normalizeChatImage(img, { label } = {}) {
  const rawUrl = typeof img === 'string' ? img : img?.dataUrl || img?.url || '';
  let mimeType = (typeof img === 'object' && img?.mimeType) || '';
  let base64 = (typeof img === 'object' && img?.data) || '';
  if (rawUrl.startsWith('data:')) {
    const m = /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(rawUrl);
    if (!m) throw badRequestError('图片数据格式无效（须为 base64 Data URL）');
    mimeType = m[1].toLowerCase();
    base64 = m[2].replace(/\s+/g, '');
  }
  mimeType = String(mimeType || '').toLowerCase();
  if (mimeType === 'application/pdf')
    throw badRequestError(
      '当前 DeepSeek / 兼容接口入口仅支持图片参考材料，暂不支持直接上传 PDF；请将 PDF 参考答案转为图片后导入，或手动填写评分表（Google 入口仍支持 PDF）',
    );
  if (!/^image\/(png|jpeg|webp)$/.test(mimeType)) {
    throw badRequestError('图片格式无效（仅支持 PNG / JPEG / WebP）');
  }
  if (!/^[A-Za-z0-9+/=\s]+$/.test(base64) || !base64.trim()) {
    throw badRequestError('图片 base64 数据无效');
  }
  const cleanB64 = base64.replace(/\s+/g, '');
  const bytes = Buffer.from(cleanB64, 'base64');
  let size = null;
  try {
    if (mimeType === 'image/png') size = readPngSize(bytes);
    else if (mimeType === 'image/jpeg') size = readJpegSize(bytes);
    else if (mimeType === 'image/webp') size = readWebpSize(bytes);
  } catch {
    size = null;
  }
  return {
    dataUrl: `data:${mimeType};base64,${cleanB64}`,
    mimeType,
    base64: cleanB64,
    bytes: bytes.length,
    width: size?.width || null,
    height: size?.height || null,
    label:
      label !== undefined
        ? label
        : typeof img === 'object'
          ? img?.label || ''
          : '',
  };
}

export function assertChatImageLimits(images, bodyBytes) {
  for (let i = 0; i < images.length; i++) {
    const im = images[i];
    if (im.bytes > CHAT_IMAGE_LIMITS.maxSingleImageBytes) {
      throw badRequestError(
        `第 ${i + 1} 张图片超过 32 MiB 单图上限，请压缩后重试`,
      );
    }
    const limit =
      images.length >= CHAT_IMAGE_LIMITS.manyImagesThreshold
        ? CHAT_IMAGE_LIMITS.maxSidePixelsManyImages
        : CHAT_IMAGE_LIMITS.maxSidePixels;
    if (im.width && im.height && Math.max(im.width, im.height) > limit) {
      throw badRequestError(
        `第 ${i + 1} 张图片尺寸 ${im.width}×${im.height} 超过单边 ${limit} 像素上限（当前共 ${images.length} 张图）`,
      );
    }
  }
  if (bodyBytes > CHAT_IMAGE_LIMITS.maxBodyBytes) {
    throw badRequestError(
      '编码后的请求体超过 48 MiB 上限，请减少图片数量或降低图片分辨率',
    );
  }
}

export function extractFinalContentText(message) {
  const raw = message?.content;
  let text = '';
  if (typeof raw === 'string') text = raw;
  else if (Array.isArray(raw))
    text = raw
      .filter((p) => p?.type === 'text' && typeof p.text === 'string')
      .map((p) => p.text)
      .join('');
  let cleaned = text.replace(/^\s*<think>[\s\S]*?<\/think>/i, '').trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(cleaned);
  if (fence) cleaned = fence[1].trim();
  return cleaned;
}

export function buildChatVisionRequestBody({
  base,
  model,
  systemPrompt,
  userPrompt,
  images = [],
  contentParts,
  schema,
  maxOutputTokens = 8192,
  reasoning = 'low',
  extraBody = {},
}) {
  const deepSeek = isDeepSeekBase(base);
  const deepSeekVision = deepSeek && isDeepSeekVisionModel(model);
  const normalizedImages = [];
  let userContent = [];
  if (Array.isArray(contentParts)) {
    for (const part of contentParts) {
      if (part && typeof part.text === 'string') {
        if (part.text.trim())
          userContent.push({ type: 'text', text: part.text });
      } else if (
        part &&
        (part.type === 'file' || part.mimeType === 'application/pdf')
      ) {
        if (isDeepSeekBase(base)) {
          throw badRequestError(
            'DeepSeek 官方入口首版仅支持图片答案与手填评分表，遇 PDF 请改用图片后导入（原 Google 功能保留 PDF）',
          );
        }
        userContent.push({
          type: 'file',
          file: part.file || {
            filename: part.name || 'reference.pdf',
            file_data: part.dataUrl,
          },
        });
      } else if (part) {
        const im = normalizeChatImage(part, { label: '' });
        normalizedImages.push(im);
        userContent.push({
          type: 'image_url',
          image_url: { url: im.dataUrl, ...(deepSeek && { detail: 'high' }) },
        });
      }
    }
  } else {
    const normalizedList = images.map((im, idx) =>
      normalizeChatImage(im, {
        label:
          im && typeof im === 'object' && im.label !== undefined
            ? im.label
            : images.length > 1
              ? `【图片 ${idx + 1}】`
              : '',
      }),
    );
    normalizedImages.push(...normalizedList);
    userContent = [{ type: 'text', text: String(userPrompt || '') }];
    for (const im of normalizedList) {
      if (im.label) userContent.push({ type: 'text', text: im.label });
      userContent.push({
        type: 'image_url',
        image_url: { url: im.dataUrl, ...(deepSeek && { detail: 'high' }) },
      });
    }
  }
  const sysText = `${systemPrompt || ''}\n请仅输出一个合法 JSON 对象（JSON Output），不要输出 Markdown 代码块或额外说明文字。字段与类型定义：${JSON.stringify(schema || {})}\nJSON 格式示例（仅说明字段名与类型，内容按实际图片与题目填写，数量不要求与示例一致）：${JSON.stringify(schemaExample(schema))}`;
  const body = {
    model,
    max_tokens: maxOutputTokens,
    response_format: { type: 'json_object' },
    ...extraBody,
    ...(deepSeekVision && reasoning === 'off'
      ? { thinking: { type: 'disabled' } }
      : {}),
    ...(deepSeek && (reasoning === 'low' || reasoning === 'high')
      ? { reasoning_effort: reasoning }
      : {}),
    messages: [
      { role: 'system', content: sysText },
      { role: 'user', content: userContent },
    ],
  };
  const serialized = JSON.stringify(body);
  assertChatImageLimits(
    normalizedImages,
    Buffer.byteLength(serialized, 'utf8'),
  );
  return { body, imageCount: normalizedImages.length };
}

function optionsStrictFinish(base) {
  return isDeepSeekBase(base);
}

export async function postChatVisionCompletion({
  base,
  model,
  key,
  fetcher = fetch,
  signal,
  timeoutMs = 120000,
  label = '视觉模型',
  systemPrompt,
  userPrompt,
  images = [],
  contentParts,
  schema,
  maxOutputTokens = 8192,
  reasoning = 'low',
  extraBody = {},
  allowParameterRetry = true,
}) {
  const modelId = String(model || '').trim();
  if (!modelId || modelId.length > 200 || /\s/.test(modelId))
    throw badRequestError('请填写有效的视觉模型 ID');
  const { body } = buildChatVisionRequestBody({
    base,
    model: modelId,
    systemPrompt,
    userPrompt,
    images,
    contentParts,
    schema,
    maxOutputTokens,
    reasoning,
    extraBody,
  });
  let data;
  try {
    data = await send(base, '/chat/completions', key, {
      body,
      signal,
      fetcher,
      label,
      timeoutMs,
    });
  } catch (err) {
    const fallbackBody =
      allowParameterRetry && err?.status === 400 && !signal?.aborted
        ? stripUnsupportedChatParams(body, err.message)
        : null;
    if (!fallbackBody) throw err;
    data = await send(base, '/chat/completions', key, {
      body: fallbackBody,
      signal,
      fetcher,
      label,
      timeoutMs,
    });
  }
  const choice = data?.choices?.[0];
  if (!choice) throw new Error(`${label}未返回任何结果`);
  const strictFinish = optionsStrictFinish(base);
  if (choice.finish_reason === 'length')
    throw new Error(
      `${label}未完整返回结果（输出被 max_tokens 截断），本次未提交`,
    );
  if (
    (choice.finish_reason !== undefined &&
      choice.finish_reason !== null &&
      choice.finish_reason !== 'stop') ||
    (strictFinish && choice.finish_reason !== 'stop')
  )
    throw new Error(
      `${label}未完整返回结果（结束原因：${choice.finish_reason || '缺失'}），本次未提交`,
    );
  const text = extractFinalContentText(choice.message);
  if (!text) {
    throw new Error(
      `${label}返回了空白正文（仅有思考或空格），未返回有效 JSON，本次未提交`,
    );
  }
  return { text, usage: data.usage || null, model: modelId };
}

export function createChatStageProvider({
  task,
  stage,
  base,
  model,
  fetcher = fetch,
}) {
  if (!STAGES.includes(stage)) throw new Error(`未知模型阶段：${stage}`);
  const normalizedBase = normalizeBase(base);
  const modelId = typeof model === 'string' ? model.trim() : '';
  if (!modelId || modelId.length > 200 || /\s/.test(modelId)) {
    throw new Error('请填写有效的' + STAGE_NAMES[stage] + '模型 ID');
  }
  return {
    id: modelId,
    async grade(image, settings, key, signal, precedents = []) {
      const started = performance.now();
      const finalReview = stage === 'carbon';
      const stagePrecedents = finalReview ? precedents : [];
      const request = makeReviewRequest(task, image, settings, {
        problemReview: finalReview,
        precedents: stagePrecedents,
        primary: stage === 'decision',
      });
      const system = request.systemInstruction.parts[0].text.replace(
        '你是Carbon最终终审员',
        '你是独立最终终审员',
      );
      const contentParts = request.contents[0].parts.map((part) =>
        part.inlineData
          ? {
              mimeType: 'image/png',
              data: part.inlineData.data,
            }
          : { text: String(part.text || '') },
      );
      const deepSeek = isDeepSeekBase(normalizedBase);
      const { text, usage } = await postChatVisionCompletion({
        base: normalizedBase,
        model: modelId,
        key,
        fetcher,
        signal,
        label: STAGE_NAMES[stage],
        timeoutMs: Math.max(MODELS[stage].timeoutMs, MODELS.review.timeoutMs),
        systemPrompt: system,
        contentParts,
        schema: request.generationConfig.responseSchema,
        maxOutputTokens: deepSeek ? (finalReview ? 16384 : 8192) : 4096,
        reasoning: finalReview ? 'high' : 'low',
      });
      const result = parseReviewText(
        assessmentTask(task, settings),
        text,
        modelId,
        finalReview,
        usage || null,
        stagePrecedents,
      );
      // A generative primary supplies a self-assessment. Only readable and sufficient
      // evidence can produce a direct score, just as in independent review.
      if (stage === 'decision') return primaryAssessment(result, started);
      return { ...result, elapsedMs: Math.round(performance.now() - started) };
    },
  };
}

export function createChatProviders({ task, profile, fetcher = fetch }) {
  const { base, models } = validateProfile(profile);
  return Object.fromEntries(
    STAGES.map((stage) => [
      stage,
      createChatStageProvider({
        task,
        stage,
        base,
        model: models[stage],
        fetcher,
      }),
    ]),
  );
}
