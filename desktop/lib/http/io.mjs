export const MAX_BODY_BYTES = 45 * 1024 * 1024;

export function sendJson(res, status, data) {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

export async function readJsonBody(req, { maxBytes = MAX_BODY_BYTES } = {}) {
  let total = 0;
  const chunks = [];
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw Object.assign(new Error('请求体过大，请降低图片分辨率后重试'), {
        statusCode: 413,
      });
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('JSON 请求体解析失败'), { statusCode: 400 });
  }
}

/**
 * Single HTTP error exit shared by the server:
 * - headers not sent yet -> JSON error with statusCode (default 500)
 * - headers already sent (NDJSON stream) and connection still open -> one error line + end
 * - response already ended or destroyed -> never write again
 */
export function handleHttpError(res, err) {
  if (res.writableEnded || res.destroyed) return;
  const code = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
  const message = err?.message || '服务内部错误';
  const errCode =
    typeof err?.code === 'string' && /^[A-Z0-9_]{2,40}$/.test(err.code)
      ? err.code
      : '';
  if (!res.headersSent) {
    sendJson(res, code, {
      error: message,
      ...(errCode ? { code: errCode } : {}),
    });
  } else {
    res.write(
      JSON.stringify({
        type: 'error',
        error: message,
        ...(errCode ? { code: errCode } : {}),
      }) + '\n',
    );
    res.end();
  }
}
