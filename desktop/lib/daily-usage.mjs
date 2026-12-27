import { createHash, randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  DECISIONS_URL,
  MODELS_BASE,
  MODELS,
  normalizeGoogleModelId,
} from '../engine/adapters/models/gemini/config.js';
import {
  buildExecutionPlan,
  computeExecutionConfigVersion,
} from '../public/shared/execution-plan.js';

const count = (n) => (Number.isSafeInteger(n) && n >= 0 ? n : null);

export function readTokens(data) {
  const google = data?.usageMetadata;
  const usage = google ?? data?.usage ?? {};
  const input = count(
    usage.promptTokenCount ?? usage.total_input_tokens ?? usage.prompt_tokens,
  );
  const cached = count(
    usage.cachedContentTokenCount ??
      usage.total_cached_tokens ??
      usage.prompt_tokens_details?.cached_tokens,
  );
  const thinking = count(
    usage.thoughtsTokenCount ??
      usage.completion_tokens_details?.reasoning_tokens,
  );
  const output = count(
    usage.candidatesTokenCount ??
      usage.total_output_tokens ??
      usage.completion_tokens,
  );
  const total = count(usage.totalTokenCount ?? usage.total_tokens);
  // Gemini reports thoughts separately. OpenAI-compatible completion tokens include them (never add twice).
  const billedOutput =
    google && total != null && input != null && total >= input
      ? total - input
      : output === null
        ? null
        : output + (google ? (thinking ?? 0) : 0);
  return { input, cached, output, thinking, billedOutput, total };
}

function filename(root, folder) {
  const key = createHash('sha256')
    .update(String(folder || '').toLowerCase())
    .digest('hex');
  return path.join(root, 'daily-usage', key + '.jsonl');
}

function extractModelFromInit(init) {
  try {
    if (!init?.body || typeof init.body !== 'string') return null;
    const m = JSON.parse(init.body)?.model;
    return typeof m === 'string' ? m.trim() : null;
  } catch {
    return null;
  }
}

function extractActualCount(init) {
  try {
    if (!init?.body || typeof init.body !== 'string') return null;
    const body = JSON.parse(init.body);
    if (Array.isArray(body?.input)) return body.input.length;
    if (Array.isArray(body?.messages)) {
      let n = 0;
      for (const m of body.messages) {
        if (Array.isArray(m?.content)) {
          n += m.content.filter((p) => p?.type === 'image_url').length;
        }
      }
      return n || null;
    }
  } catch {}
  return null;
}

// Business validation may take as long as the slowest model timeout (120s carbon).
// Default safety net is 180s so a healthy 15s+ call is never mislabeled unresolved_timeout.
export function createBusinessTracker({ timeoutMs = 180000 } = {}) {
  let resolvePromise;
  let settled = false;
  const promise = new Promise((r) => {
    resolvePromise = r;
  });
  const tracker = {
    ok: undefined,
    code: undefined,
    promise: null,
    resolve(ok, code = ok ? 'ok' : 'error') {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      this.ok = ok === true ? true : ok === false ? false : null;
      this.code = String(code || (ok ? 'ok' : 'error')).slice(0, 40);
      resolvePromise({ ok: this.ok, code: this.code });
    },
  };
  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    tracker.code = 'unresolved_timeout';
    resolvePromise({ ok: null, code: 'unresolved_timeout' });
  }, timeoutMs);
  timer?.unref?.();
  tracker.promise = promise;
  return tracker;
}

export function createDailyUsage(root) {
  let writes = Promise.resolve();
  const pending = new Map();
  const unsaved = new Map();

  async function saveReceipt(file, row, businessRef, tracked) {
    // A smart page may still be waiting for its second model call. Only the
    // actual file appends share a queue, never another page's validation.
    const outcome = tracked ? await businessRef.promise : businessRef;
    const httpOk = row.status >= 200 && row.status < 300;
    const fallbackCode = tracked ? 'unknown' : 'untracked_http_ok';
    row.businessOk =
      typeof outcome?.ok === 'boolean'
        ? outcome.ok
        : tracked || httpOk
          ? null
          : false;
    row.businessCode =
      typeof outcome?.code === 'string'
        ? outcome.code.replace(/[^a-z0-9_-]/gi, '').slice(0, 40)
        : httpOk
          ? fallbackCode
          : 'http_error';
    const append = async () => {
      await mkdir(path.dirname(file), { recursive: true });
      await appendFile(file, JSON.stringify(row) + '\n', 'utf8');
    };
    // A failed append is counted for its own receipt and cannot poison the queue.
    writes = writes.then(append, append);
    await writes;
  }

  async function read(folder) {
    const file = filename(root, folder);
    // Include every receipt already in flight for this folder at read time.
    const receipts = [];
    for (const [receipt, target] of pending) {
      if (target === file) receipts.push(receipt);
    }
    await Promise.all(receipts);
    let text = '';
    try {
      text = await readFile(file, 'utf8');
    } catch (e) {
      if (e.code !== 'ENOENT') throw new Error('无法读取用量记录');
    }
    let skipped = 0;
    const rows = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        if (row?.version === 1) rows.push(row);
        else skipped++;
      } catch {
        skipped++;
      }
    }
    return { rows, skipped, unsaved: unsaved.get(file) || 0 };
  }

  // Record once at the outbound request boundary. No prompts, URLs, file names,
  // answer text, keys or reasoning text go into the journal.
  // `businessRef` (optional mutable object) lets callers attach post-response
  // business validation results so HTTP 200 != valid grading is distinguishable.
  function wrap(req, config, kind, fetcher, body, businessRef = null) {
    const id = req.headers?.['x-daily-run'];
    // Old tabs send no batch ID. Still account for their calls in the active folder.
    if (!id && !config.scanner?.folderPath) return fetcher;
    const run = /^[a-f0-9-]{36}$/i.test(id ?? '') ? id : randomUUID();
    const tag = req.headers?.['x-daily-purpose'];
    const purpose = ['batch', 'page', 'regrade', 'trial', 'prepare'].includes(
      tag,
    )
      ? tag
      : 'page';
    const file = filename(root, config.scanner?.folderPath);
    const provider = config.provider;
    const plan = buildExecutionPlan(provider, {
      selectedDailyMode: body?.selectedMode || body?.mode || 'detail',
      visionStrategy: body?.visionStrategy,
    });
    const providerTag =
      provider.active === 'google'
        ? 'google'
        : (() => {
            try {
              return new URL(provider.active).hostname;
            } catch {
              return 'custom';
            }
          })();

    return async (url, init) => {
      const decision = url === DECISIONS_URL;
      const google = decision || String(url).startsWith(MODELS_BASE);
      const stage = decision
        ? 'decision'
        : kind === 'decide'
          ? 'review'
          : kind === 'grade'
            ? 'grade'
            : kind;
      const slot = decision ? 'decision' : 'review';
      const bodyModel = extractModelFromInit(init);
      const strategy = kind === 'grade' && plan.daily.visionStrategy;
      const model = google
        ? normalizeGoogleModelId(
            (decision
              ? provider.googleModels?.decision
              : bodyModel ||
                (strategy && plan.capabilities.primaryVisionModel) ||
                provider.googleModels?.[slot]) || MODELS[slot].id,
          )
        : bodyModel || plan.capabilities.primaryVisionModel || 'custom';
      const started = Date.now();
      let status = 0,
        tokens = readTokens(null);
      try {
        const response = await fetcher(url, init);
        status = response.status ?? (response.ok ? 200 : 0);
        try {
          if (typeof response.clone === 'function')
            tokens = readTokens(await response.clone().json());
        } catch {
          /* A missing or malformed receipt must not change grading. */
        }
        return response;
      } finally {
        const row = {
          version: 1,
          run,
          purpose,
          stage,
          ...(strategy ? { visionStrategy: strategy } : {}),
          started,
          ms: Date.now() - started,
          provider: providerTag,
          model: /^[\w./:-]{1,160}$/.test(model ?? '') ? model : 'custom',
          google,
          status,
          side: ['front', 'back'].includes(body?.side) ? body.side : null,
          images:
            extractActualCount(init) ??
            (strategy
              ? (body?.image?.sections?.length ?? 1)
              : kind === 'crops'
                ? (body?.items?.length ?? 1)
                : kind === 'prepare'
                  ? body?.singleSide
                    ? 2
                    : 3
                  : 1),
          policyVersion: plan.policyVersion,
          configVersion: computeExecutionConfigVersion(provider),
          ...tokens,
        };
        const tracked = typeof businessRef?.promise?.then === 'function';
        const receipt = saveReceipt(file, row, businessRef, tracked).catch(() =>
          unsaved.set(file, (unsaved.get(file) || 0) + 1),
        );
        pending.set(receipt, file);
        receipt.then(() => pending.delete(receipt));
        // The route can only settle the tracker after receiving this response.
        // Do not return from finally: upstream failures still need to propagate.
        if (!tracked) await receipt;
      }
    };
  }
  return { wrap, read };
}
