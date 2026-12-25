import { sendJson } from './io.mjs';

/**
 * Minimal method + pathname router.
 * - Exact method/pathname matches run first.
 * - Prefix registrations are restricted to legacy dynamic segments (samples/, templates/).
 * - At most one handler is invoked per request; even if it returns undefined it is never re-dispatched.
 */
export function createRouter() {
  const exact = new Map();
  const prefixes = [];

  const router = {
    on(method, pathname, handler) {
      exact.set(`${method} ${pathname}`, handler);
      return router;
    },
    prefix(method, pathnamePrefix, handler) {
      prefixes.push({ method, prefix: pathnamePrefix, handler });
      return router;
    },
    match(method, pathname) {
      const hit = exact.get(`${method} ${pathname}`);
      if (hit) return hit;
      for (const entry of prefixes) {
        if (entry.method === method && pathname.startsWith(entry.prefix)) return entry.handler;
      }
      return null;
    },
    async dispatch(req, res, url, fallback = null) {
      const handler = router.match(req.method, url.pathname);
      if (handler) return handler(req, res, url);
      if (fallback) return fallback(req, res, url);
      return sendJson(res, 404, { error: '未知接口路径' });
    },
  };

  return router;
}
