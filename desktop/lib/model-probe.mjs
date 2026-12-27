// Synthetic vision probe: draws a random short code onto a locally generated PNG
// (pure node:zlib, zero dependencies). Never reads student scans or prompts.
// Validates auth, image intake and JSON Output in ONE request on the SAME endpoint+model.

import { randomInt } from 'node:crypto';
import zlib from 'node:zlib';
import {
  DEEPSEEK_DEFAULT_MODEL,
  isDeepSeekOfficialBase,
  modelCheckKey,
} from '../public/shared/execution-plan.js';
import {
  isDeepSeekTextOnlyModel,
  postChatVisionCompletion,
} from '../engine/adapters/models/chat-compatible.js';
import {
  MODELS_BASE,
  isDecisionsModel,
  normalizeGoogleModelId,
} from '../engine/adapters/models/gemini/config.js';
import { postJson } from '../engine/adapters/models/gemini/transport.js';
import { apiError } from '../engine/adapters/models/gemini/errors.js';

const PROBE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

// 5x7 bitmap glyphs for unambiguous probe codes.
const FONT_5X7 = {
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  C: ['01110', '10001', '10000', '10000', '10000', '10001', '01110'],
  D: ['11110', '10001', '10001', '10001', '10001', '10001', '11110'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  G: ['01110', '10001', '10000', '10111', '10001', '10001', '01111'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  I: ['01110', '00100', '00100', '00100', '00100', '00100', '01110'],
  J: ['00111', '00010', '00010', '00010', '10010', '10010', '01100'],
  K: ['10001', '10010', '10100', '11000', '10100', '10010', '10001'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  Q: ['01110', '10001', '10001', '10001', '10101', '10010', '01101'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
  W: ['10001', '10001', '10001', '10101', '10101', '10101', '01010'],
  X: ['10001', '10001', '01010', '00100', '01010', '10001', '10001'],
  Y: ['10001', '10001', '01010', '00100', '00100', '00100', '00100'],
  Z: ['11111', '00001', '00010', '00100', '01000', '10000', '11111'],
  2: ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  3: ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  4: ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  5: ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  6: ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
  7: ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  8: ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  9: ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
};

const CRC_TABLE = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

export function generateRandomProbeCode(length = 5) {
  let out = '';
  for (let i = 0; i < length; i++) {
    out += PROBE_ALPHABET[randomInt(0, PROBE_ALPHABET.length)];
  }
  return out;
}

export function createProbePng(rawCode) {
  const code = String(rawCode || '')
    .trim()
    .toUpperCase();
  if (!/^[A-Z0-9]{3,8}$/.test(code)) throw new Error('探针短码格式无效');

  const width = 560;
  const height = 200;
  const pixels = Buffer.alloc(width * height * 3);
  // Soft light-blue card background with a dark border frame and high-contrast glyphs.
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 3;
      const border = x < 8 || x >= width - 8 || y < 8 || y >= height - 8;
      const innerLine = y === 156 && x >= 24 && x < width - 24;
      pixels[o] = border || innerLine ? 30 : 245;
      pixels[o + 1] = border || innerLine ? 64 : 247;
      pixels[o + 2] = border || innerLine ? 120 : 254;
    }
  }

  const scale = 14;
  const glyphW = 5 * scale;
  const gap = 22;
  const totalW = code.length * glyphW + (code.length - 1) * gap;
  const startX = Math.floor((width - totalW) / 2);
  const startY = 44;

  for (let ci = 0; ci < code.length; ci++) {
    const glyph = FONT_5X7[code[ci]];
    if (!glyph) continue;
    const gx = startX + ci * (glyphW + gap);
    for (let row = 0; row < 7; row++) {
      for (let col = 0; col < 5; col++) {
        if (glyph[row][col] !== '1') continue;
        for (let dy = 0; dy < scale; dy++) {
          for (let dx = 0; dx < scale; dx++) {
            const px = gx + col * scale + dx;
            const py = startY + row * scale + dy;
            const o = (py * width + px) * 3;
            pixels[o] = 15;
            pixels[o + 1] = 23;
            pixels[o + 2] = 42;
          }
        }
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(height * stride, 0);
  for (let y = 0; y < height; y++) {
    pixels.copy(raw, y * stride + 1, y * width * 3, (y + 1) * width * 3);
  }
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  return {
    code,
    width,
    height,
    png,
    dataUrl: 'data:image/png;base64,' + png.toString('base64'),
  };
}

const PROBE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    code: { type: 'STRING' },
    seen: { type: 'BOOLEAN' },
  },
  required: ['code', 'seen'],
};

const PROBE_SYSTEM =
  '你是连接自检助手。图中有一串大号黑色字符组成的随机短码。请从左到右识别全部字符（忽略大小写，统一返回大写），填入 JSON 的 code 字段；看到图片并读出短码时将 seen 设为 true，确实看不到图片时才将 seen 设为 false。';

const CONFUSABLE_CANON = (() => {
  const map = Object.create(null);
  for (const group of ['B8', 'S5', 'Z2', 'G6']) {
    for (const ch of group) map[ch] = group[0];
  }
  return map;
})();

function parseProbeJson(text) {
  const raw = String(text || '').trim();
  try {
    return JSON.parse(raw);
  } catch {}
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(raw.slice(start, end + 1));
    } catch {}
  }
  return null;
}

function normalizeProbeCode(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

function canonProbeCode(code) {
  let out = '';
  for (const ch of code) out += CONFUSABLE_CANON[ch] || ch;
  return out;
}

function isCloseProbeCode(got, expected) {
  if (!got || !expected) return false;
  if (got === expected) return true;
  if (got.length === expected.length) {
    let diff = 0;
    for (let i = 0; i < got.length; i++) {
      if (got[i] !== expected[i] && ++diff > 1) return false;
    }
    return diff <= 1;
  }
  if (Math.abs(got.length - expected.length) !== 1) return false;
  const [shorter, longer] =
    got.length < expected.length ? [got, expected] : [expected, got];
  let i = 0,
    j = 0,
    skipped = false;
  while (i < shorter.length && j < longer.length) {
    if (shorter[i] === longer[j]) {
      i++;
      j++;
      continue;
    }
    if (skipped) return false;
    skipped = true;
    j++;
  }
  return true;
}

function isProbeCodeAccepted(gotRaw, expectedRaw) {
  const got = normalizeProbeCode(gotRaw);
  const expected = normalizeProbeCode(expectedRaw);
  return (
    Boolean(got) &&
    isCloseProbeCode(canonProbeCode(got), canonProbeCode(expected))
  );
}

function safeMessage(err, secrets = []) {
  let msg = String(err?.message || '未知错误');
  for (const s of secrets) {
    if (s && s.length >= 4) msg = msg.split(s).join('[已隐藏密钥]');
  }
  return msg
    .replace(/(?:sk-[A-Za-z0-9_-]{8,}|Bearer\s+\S+)/gi, '[已隐藏密钥]')
    .replace(/https?:\/\/\S+/g, '[接口地址]')
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, 260);
}

export function classifyProbeFailure(err, { key = '' } = {}) {
  const msgStatus = /HTTP\s+(\d{3})/i.exec(String(err?.message || ''));
  const status = Number(
    err?.status || err?.statusCode || (msgStatus ? msgStatus[1] : 0),
  );
  const detail = safeMessage(err, [key]);
  const combined = `${status} ${err?.message || ''}`;
  if (
    status === 401 ||
    (status === 403 &&
      /auth|key|token|unauthor|forbidden|鉴权|密钥|无效/i.test(combined)) ||
    /API Key 无效|invalid.{0,12}(api.?key|token)|unauthorized|authentication failed|Incorrect API key/i.test(
      combined,
    )
  ) {
    return {
      ok: false,
      category: 'auth',
      label: '密钥无效',
      message: `密钥无效：API Key 未通过鉴权（${detail}）。请检查密钥是否填对或已过期。`,
    };
  }
  if (
    (status === 400 || status === 404 || status === 422) &&
    /image|vision|multimodal|modality|modalities|picture|visual|图片|图像|视觉|不支持.*图|cannot.*see|input.*type/i.test(
      combined,
    )
  ) {
    return {
      ok: false,
      category: 'no_vision',
      label: '模型不收图',
      message: `模型不收图：该模型或接口不接受图片输入（${detail}）。请改用支持视觉的模型（DeepSeek 官方请选 deepseek-flash）。`,
    };
  }
  if (status === 400 && /content.{0,20}type|messages/i.test(combined)) {
    return {
      ok: false,
      category: 'no_vision',
      label: '模型不收图',
      message: `模型不收图：接口拒绝了多模态图文消息格式（${detail}）。`,
    };
  }
  return {
    ok: false,
    category: 'format',
    label: '读图或格式校验未通过',
    message: `读图或格式校验未通过：${detail}${status === 429 ? '（请求限流，可稍后重试）' : ''}`,
  };
}

/**
 * Run one synthetic-image probe against a single model.
 * providerKind: 'google' | 'deepseek' | 'custom'
 */
export async function runVisionModelProbe({
  providerKind = 'custom',
  base = '',
  model = '',
  key = '',
  fetcher = fetch,
  signal,
  timeoutMs = 60000,
  code,
}) {
  const modelId = String(model || '').trim();
  const cleanKey = String(key || '').trim();
  if (!cleanKey) {
    return {
      ok: false,
      category: 'auth',
      label: '密钥无效',
      model: modelId,
      message: '密钥无效：尚未填写该接口的 API Key。',
    };
  }
  if (!modelId) {
    return {
      ok: false,
      category: 'format',
      label: '读图或格式校验未通过',
      model: modelId,
      message: '读图或格式校验未通过：未填写模型 ID。',
    };
  }

  // Known official DeepSeek text-only models: never waste tokens or send images to a known non-vision model.
  const effectiveKind =
    providerKind === 'google'
      ? 'google'
      : isDeepSeekOfficialBase(base)
        ? 'deepseek'
        : 'custom';
  if (effectiveKind === 'deepseek' && isDeepSeekTextOnlyModel(modelId)) {
    return {
      ok: false,
      category: 'no_vision',
      label: '模型不收图',
      model: modelId,
      message: `模型不收图：${modelId} 是 DeepSeek 纯文本模型，不支持图片输入。请改用 ${DEEPSEEK_DEFAULT_MODEL}（支持看图）。`,
    };
  }
  if (effectiveKind === 'google' && isDecisionsModel(modelId)) {
    return {
      ok: false,
      category: 'no_vision',
      label: '模型不收图',
      model: modelId,
      message: `模型不收图：${modelId} 是原生 Decisions 分类模型，不能生成看图 JSON，请选生成式视觉模型。`,
    };
  }

  const probe = createProbePng(code || generateRandomProbeCode());
  try {
    let text;
    if (effectiveKind === 'google') {
      const mId = normalizeGoogleModelId(modelId);
      const response = await postJson({
        url: MODELS_BASE + encodeURIComponent(mId) + ':generateContent',
        apiKey: cleanKey,
        timeoutMs,
        signal,
        fetcher,
        body: {
          systemInstruction: { parts: [{ text: PROBE_SYSTEM }] },
          contents: [
            {
              role: 'user',
              parts: [
                { text: '请读出这张自检小图中的短码并返回 JSON。' },
                {
                  inlineData: {
                    mimeType: 'image/png',
                    data: probe.dataUrl.split(',')[1],
                  },
                },
              ],
            },
          ],
          generationConfig: {
            temperature: 0,
            maxOutputTokens: 256,
            responseMimeType: 'application/json',
            responseSchema: PROBE_SCHEMA,
            ...(mId.startsWith('gemini-3') || mId.startsWith('gemini-4')
              ? { thinkingConfig: { thinkingLevel: 'LOW' } }
              : {}),
          },
        },
      });
      if (!response.ok)
        throw await apiError(response, '视觉连接测试', [cleanKey]);
      const data = await response.json();
      const cand = data?.candidates?.[0];
      if (cand?.finishReason !== 'STOP') {
        throw new Error(
          `模型未正常结束（finishReason=${cand?.finishReason || '缺失'}）`,
        );
      }
      text = (cand.content?.parts || [])
        .filter((p) => !p.thought && typeof p.text === 'string')
        .map((p) => p.text)
        .join('');
    } else {
      ({ text } = await postChatVisionCompletion({
        base,
        model: modelId,
        key: cleanKey,
        fetcher,
        signal,
        timeoutMs,
        label: '读图连接测试',
        systemPrompt: PROBE_SYSTEM,
        userPrompt: '请识别自检小图中的短码，按指定 JSON 返回 code 与 seen。',
        images: [{ dataUrl: probe.dataUrl, label: '' }],
        schema: PROBE_SCHEMA,
        maxOutputTokens: 256,
        reasoning: 'off',
      }));
    }

    if (!String(text || '').trim()) {
      return {
        ok: false,
        category: 'format',
        label: '读图或格式校验未通过',
        model: modelId,
        message:
          '读图或格式校验未通过：模型正常结束但返回了空白正文，请重试或换用非思考模型。',
      };
    }
    const parsed = parseProbeJson(text);
    if (!parsed || typeof parsed !== 'object') {
      return {
        ok: false,
        category: 'format',
        label: '读图或格式校验未通过',
        model: modelId,
        message:
          '读图或格式校验未通过：返回内容不是合法 JSON 对象（已关闭思考并要求 JSON 示例）。',
      };
    }
    const gotRaw = parsed.code;
    const gotCode = normalizeProbeCode(gotRaw);
    const seen = parsed.seen !== false;
    if (!seen || !isProbeCodeAccepted(gotRaw, probe.code)) {
      return {
        ok: false,
        category: 'format',
        label: '读图或格式校验未通过',
        model: modelId,
        message:
          gotCode && seen
            ? `读图或格式校验未通过：模型读出「${gotCode}」，与图内短码偏差过大（可重试一次）。`
            : '读图或格式校验未通过：模型未看到图片或未读出有效短码。',
      };
    }
    return {
      ok: true,
      category: 'ok',
      label: '连接与看图测试通过',
      model: modelId,
      base: effectiveKind === 'google' ? 'google' : base,
      checkKey: modelCheckKey(
        effectiveKind === 'google' ? 'google' : base,
        modelId,
      ),
      message:
        '连接与看图测试通过（合成随机短码小图，鉴权、看图与 JSON 格式均已验证；手写批阅效果请用「试判本页」验证）',
    };
  } catch (err) {
    if (signal?.aborted || err?.name === 'AbortError') {
      return {
        ok: false,
        category: 'format',
        inconclusive: true,
        label: '读图或格式校验未通过',
        model: modelId,
        message: '读图或格式校验未通过：请求被取消或超时未完成。',
      };
    }
    const failure = classifyProbeFailure(err, { key: cleanKey });
    // Transport errors, quotas and authentication say nothing about image support.
    return {
      ...failure,
      ...(failure.category !== 'no_vision' && { inconclusive: true }),
      model: modelId,
    };
  }
}
