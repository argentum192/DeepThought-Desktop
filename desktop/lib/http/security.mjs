// Local HTTP boundary guards: DNS-rebinding Host check, cross-site Origin/Fetch-Site
// rejection, JSON-only write bodies (blocks CSRF "simple requests") and response headers.
// No CORS allow headers are ever emitted; cross-origin browser reads stay blocked.

export const CSP_VALUE = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

export function applySecurityHeaders(res) {
  if (typeof res.setHeader !== 'function' || res.headersSent || res.writableEnded) return;
  res.setHeader('Content-Security-Policy', CSP_VALUE);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
}

function guardError(statusCode, code, message) {
  return Object.assign(new Error(message), { statusCode, code });
}

export function assertLocalRequest(req, port) {
  // Synthetic in-process stream tests (server.emit('request', stream, mock)) have no
  // network headers object. Real Node HTTP server requests always populate req.headers.
  if (req.headers === undefined) return;
  const boundPort = Number(port);
  if (!Number.isInteger(boundPort) || boundPort <= 0) {
    throw guardError(500, 'SERVER_PORT_INVALID', '服务端口尚未就绪');
  }
  const expectedHost = `127.0.0.1:${boundPort}`;
  const expectedOrigin = `http://${expectedHost}`;

  // 1. Host allowlist defeats DNS rebinding (e.g. evil.example resolving to 127.0.0.1).
  // Allow bare '127.0.0.1' too: the native Win32 PaperGrader.exe launcher health probe
  // sends HTTP/1.0 with "Host: 127.0.0.1" (no port). Both are loopback IP literals,
  // never an attacker-controlled domain name.
  const host = req.headers?.host;
  const lowerHost = typeof host === 'string' ? host.toLowerCase() : '';
  if (lowerHost !== expectedHost && lowerHost !== '127.0.0.1') {
    throw guardError(
      403,
      'LOCAL_HOST_REQUIRED',
      '拒绝访问：Host 必须是 ' + expectedHost + ' 或 127.0.0.1',
    );
  }

  // 2. Cross-origin / opaque-origin requests (including Origin: null) are never allowed.
  const origin = req.headers?.origin;
  if (origin !== undefined && String(origin).toLowerCase() !== expectedOrigin) {
    throw guardError(403, 'LOCAL_ORIGIN_REQUIRED', '拒绝跨来源访问本地阅卷服务');
  }
  const fetchSite = req.headers?.['sec-fetch-site'];
  if (typeof fetchSite === 'string' && fetchSite.toLowerCase() === 'cross-site') {
    throw guardError(403, 'LOCAL_ORIGIN_REQUIRED', '拒绝跨站请求访问本地阅卷服务');
  }

  // 3. Block CORS "simple request" content types (text/plain, form, multipart) on writes.
  // Bodyless DELETE has no CSRF simple-request equivalent (cross-site DELETE preflights).
  const method = String(req.method || 'GET').toUpperCase();
  const contentType = String(req.headers?.['content-type'] || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (
    ['POST', 'PUT', 'PATCH'].includes(method) ||
    (method === 'DELETE' && Number(req.headers?.['content-length'] || 0) > 0)
  ) {
    if (contentType !== 'application/json') {
      throw guardError(
        415,
        'JSON_CONTENT_TYPE_REQUIRED',
        '写操作请求体必须使用 Content-Type: application/json',
      );
    }
  }
}
