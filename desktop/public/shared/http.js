// Shared HTTP helpers (browser & Node 22+ compatible; no DOM or Node-specific imports).
// Keeps pre-serialized JSON strings untouched, separates JSON / Blob / stream error handling,
// and preserves signal, HTTP status, backend error message and response headers.

function defaultFetch(...args) {
  return fetch(...args);
}

function isPlainJsonBody(value) {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return false; // Already serialized: never stringify twice.
  if (Array.isArray(value)) return true;
  if (typeof value !== 'object') return false;
  if (typeof Blob !== 'undefined' && value instanceof Blob) return false;
  if (typeof FormData !== 'undefined' && value instanceof FormData) return false;
  if (typeof URLSearchParams !== 'undefined' && value instanceof URLSearchParams) return false;
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return false;
  return true;
}

function buildInit(options = {}) {
  const { headers: rawHeaders, body: rawBody, ...rest } = options || {};
  const body = isPlainJsonBody(rawBody) ? JSON.stringify(rawBody) : rawBody;
  const h = new Headers(rawHeaders || undefined);
  if (body !== undefined && body !== null && (typeof body === 'string' || isPlainJsonBody(rawBody)) && !h.has('Content-Type')) {
    h.set('Content-Type', 'application/json');
  }
  const init = { ...rest };
  if (body !== undefined) init.body = body;
  if (rawHeaders !== undefined || (body !== undefined && body !== null)) init.headers = h;
  return init;
}

function httpError(res, data, fallbackError) {
  const backendMessage = data && typeof data === 'object' && data.error ? String(data.error) : '';
  const fallback = fallbackError !== undefined ? fallbackError : `请求失败 (HTTP ${res.status})`;
  const err = new Error(backendMessage || fallback);
  err.name = 'HttpError';
  err.status = res.status;
  err.httpStatus = res.status;
  err.headers = res.headers || null;
  err.data = data ?? null;
  err.backendMessage = backendMessage;
  return err;
}

async function readJsonBodySafe(res, strictJson) {
  if (typeof res.json !== 'function') return {};
  if (strictJson) return res.json();
  return res.json().catch(() => ({}));
}

/** JSON request. Accepts either an already JSON.stringify'd string body or a plain object. */
export async function apiJson(url, options = {}, { fetchImpl = defaultFetch, fallbackError, strictJson = false } = {}) {
  const res = await fetchImpl(url, buildInit(options));
  const data = await readJsonBodySafe(res, strictJson);
  if (!res.ok) throw httpError(res, data, fallbackError);
  return data;
}

/** Blob request: non-2xx responses raise an HttpError with status/headers/backend message instead of a bad Blob. */
export async function apiBlob(url, options = {}, { fetchImpl = defaultFetch, fallbackError } = {}) {
  const res = await fetchImpl(url, buildInit(options));
  if (!res.ok) {
    const data = await readJsonBodySafe(res, false);
    throw httpError(res, data, fallbackError || `下载失败 (HTTP ${res.status})`);
  }
  return res.blob();
}

/** Stream request: non-2xx responses raise before caller locks reader; 2xx returns Response. */
export async function apiStream(url, options = {}, { fetchImpl = defaultFetch, fallbackError } = {}) {
  const res = await fetchImpl(url, buildInit(options));
  if (!res.ok) {
    const data = await readJsonBodySafe(res, false);
    throw httpError(res, data, fallbackError || `请求失败 (HTTP ${res.status})`);
  }
  return res;
}

/** Thin wrapper for daily.js request(url, body): undefined -> GET, otherwise POST JSON once. */
export function createDailyRequest({ fetchImpl = defaultFetch } = {}) {
  return function request(url, body) {
    const options =
      body === undefined
        ? {}
        : {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: typeof body === 'string' ? body : JSON.stringify(body),
          };
    return apiJson(url, options, { fetchImpl, fallbackError: '请求失败', strictJson: true });
  };
}

export const request = createDailyRequest();
