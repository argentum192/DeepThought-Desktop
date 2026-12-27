// NDJSON grade-stream parser with strict terminal-frame semantics.
// Pure ES module; testable in Node with injected Response-like objects.

const PROGRESS_TYPES = new Set(['question_start', 'question_stage', 'question_done']);

/**
 * Reads /api/grade/paper NDJSON stream.
 * - Non-2xx: returns http_error without acquiring body reader.
 * - Streams question_start / question_stage / question_done via onEvent as they arrive.
 * - Stages `complete` and ONLY returns it in { ok: true, completeEvent } after clean EOF and
 *   protocol termination checks (no error frame, no bad JSON, no duplicate/trailing frames).
 * - On failure/abort: never returns completeEvent, cancels and releases the reader.
 */
export async function readGradeStream(response, { signal, onEvent = () => {} } = {}) {
  const status = response?.status ?? 0;
  const okHttp = response && (typeof response.ok === 'boolean' ? response.ok : status >= 200 && status < 300);
  if (!okHttp) {
    let message = `评分请求失败 (HTTP ${status})`;
    try {
      const data = await response?.json?.();
      if (data?.error) message = data.error;
    } catch {
      // Keep fallback message
    }
    return { ok: false, reason: 'http_error', status, errorMessage: message, completeEvent: null };
  }

  if (signal?.aborted) {
    return { ok: false, reason: 'aborted', status, errorMessage: '已取消', completeEvent: null };
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    return { ok: false, reason: 'no_body', status, errorMessage: '响应缺少可读取的流主体', completeEvent: null };
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let completeEvent = null;
  let doneNormally = false;
  let failure = null;

  let resolveAbort = null;
  const abortPromise = new Promise((resolve) => {
    resolveAbort = resolve;
  });
  const onAbort = () => {
    try {
      const p = reader.cancel?.();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch {
      // Ignore cancel errors
    }
    resolveAbort({ aborted: true });
  };
  signal?.addEventListener?.('abort', onAbort, { once: true });

  const processLine = (rawLine) => {
    const line = String(rawLine || '').trim();
    if (!line) return null;

    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      return { ok: false, reason: 'bad_json', errorMessage: '评分流包含非法 JSON 行' };
    }
    if (!ev || typeof ev !== 'object' || typeof ev.type !== 'string') {
      return { ok: false, reason: 'bad_json', errorMessage: '评分流事件缺少有效 type 字段' };
    }

    if (completeEvent) {
      return {
        ok: false,
        reason: ev.type === 'complete' ? 'duplicate_complete' : 'event_after_complete',
        errorMessage: 'complete 终止帧之后仍出现额外事件或重复终止帧',
      };
    }

    if (ev.type === 'complete') {
      completeEvent = ev;
      return null; // staged until termination check
    }
    if (ev.type === 'error') {
      return { ok: false, reason: 'error_event', errorMessage: ev.error || '评分服务返回错误事件', errorCode: ev.code };
    }
    if (PROGRESS_TYPES.has(ev.type)) {
      try {
        onEvent(ev);
      } catch {
        // Ignore observer callback errors so parsing remains intact
      }
    }
    return null;
  };

  try {
    while (!failure) {
      if (signal?.aborted) {
        failure = { ok: false, reason: 'aborted', errorMessage: '已取消' };
        break;
      }

      let outcome;
      try {
        outcome = await Promise.race([reader.read(), abortPromise]);
      } catch (err) {
        failure = signal?.aborted
          ? { ok: false, reason: 'aborted', errorMessage: '已取消' }
          : { ok: false, reason: 'read_error', errorMessage: err?.message || String(err) };
        break;
      }
      if (outcome?.aborted || signal?.aborted) {
        failure = { ok: false, reason: 'aborted', errorMessage: '已取消' };
        break;
      }
      if (outcome?.done) {
        doneNormally = true;
        break;
      }

      if (outcome?.value && outcome.value.byteLength !== 0) {
        buffer += decoder.decode(outcome.value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          const lineFailure = processLine(line);
          if (lineFailure) {
            failure = lineFailure;
            break;
          }
        }
      }
    }

    if (!failure && doneNormally) {
      buffer += decoder.decode(); // flush trailing decoder bytes
      if (buffer.trim()) {
        const lineFailure = processLine(buffer);
        if (lineFailure) failure = lineFailure;
      }
      buffer = '';
      if (!failure && !completeEvent) {
        failure = { ok: false, reason: 'missing_complete', errorMessage: '评分流提前结束，未收到 complete 终止帧' };
      }
    }
  } finally {
    signal?.removeEventListener?.('abort', onAbort);
    if (failure || !doneNormally || signal?.aborted) {
      try {
        const p = reader.cancel?.();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch {
        // Ignore cancel failure
      }
    }
    try {
      reader.releaseLock?.();
    } catch {
      // Reader may already be released by cancel
    }
  }

  if (failure) {
    return { ok: false, completeEvent: null, ...failure };
  }
  return { ok: true, reason: 'completed', status, completeEvent };
}
