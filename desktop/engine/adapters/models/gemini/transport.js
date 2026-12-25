// Credentials stay in the extension context; never pass them to the site adapter.
export function postJson({ url, body, apiKey, timeoutMs, signal, fetcher = fetch }) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return fetcher(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey.trim() },
    body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    credentials: 'omit',
    redirect: 'error',
  });
}
