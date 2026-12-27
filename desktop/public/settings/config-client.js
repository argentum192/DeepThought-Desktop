// Single-writer configuration client: owns public config, serialized write chain and
// the user-changed detailFilter flag. Browser persistence of raw secrets is never performed.

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

export function deepMergeConfig(base, patch) {
  const out = isPlainObject(base) ? { ...base } : {};
  if (!isPlainObject(patch)) return out;
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    // The server supplies the complete check map, including removals after key changes.
    if (k !== 'modelChecks' && isPlainObject(v) && isPlainObject(out[k])) out[k] = deepMergeConfig(out[k], v);
    else out[k] = structuredClone(v);
  }
  return out;
}

export function sanitizePublicConfig(input) {
  if (!isPlainObject(input)) return {};
  const clone = structuredClone(input);
  if (isPlainObject(clone.provider)) {
    delete clone.provider.googleApiKey;
    delete clone.provider.customApiKey;
    delete clone.provider.customKeys;
    if (Array.isArray(clone.provider.customProfiles)) {
      for (const p of clone.provider.customProfiles) {
        if (isPlainObject(p)) delete p.apiKey;
      }
    }
  }
  delete clone.apiKey;
  return clone;
}

function extractConfigPayload(input, nested) {
  if (!input || typeof input !== 'object') return null;
  if (input.cancelled === true) return null;
  if (nested === true) return isPlainObject(input.config) ? input.config : null;
  if (nested === false) return input;
  if (isPlainObject(input.config) && !input.scanner && !input.provider) return input.config;
  return input;
}

/**
 * @param {{getJson?: Function, postJson: Function, initialConfig?: object|null, onChange?: Function}} options
 */
export function createConfigClient({
  getJson,
  postJson,
  initialConfig = null,
  onChange = () => {},
} = {}) {
  if (typeof postJson !== 'function') throw new Error('createConfigClient requires postJson');

  let config = sanitizePublicConfig(initialConfig || {});
  let lastServerConfig = structuredClone(config);
  let userDetailFilterChanged = false;
  let pendingSeq = 0;
  const pendingOptimistic = new Map(); // id -> patch (insertion ordered by enqueue sequence)
  const overlayLog = []; // { id, data } local writes applied since startup (used to rebase late load())
  const failedOverlayIds = new Set();
  let chain = Promise.resolve();
  let disposed = false;

  function emit(source) {
    onChange(config, { source });
  }

  function applyServerConfig(clean) {
    lastServerConfig = deepMergeConfig(lastServerConfig, clean);
  }

  function reapplyPendingOptimistic(base) {
    let next = base;
    for (const p of pendingOptimistic.values()) next = deepMergeConfig(next, p);
    return next;
  }

  async function load() {
    if (typeof getJson !== 'function') throw new Error('configClient.load requires getJson');
    const beforeLoad = structuredClone(config);
    const startOverlayId = pendingSeq;
    const raw = await getJson('/api/config');
    if (disposed) return config;
    const clean = sanitizePublicConfig(extractConfigPayload(raw));
    let merged = deepMergeConfig(beforeLoad, clean);
    for (const entry of overlayLog) {
      if (entry.id > startOverlayId && !failedOverlayIds.has(entry.id)) {
        merged = deepMergeConfig(merged, entry.data);
      }
    }
    if (userDetailFilterChanged && config.ui && Object.prototype.hasOwnProperty.call(config.ui, 'detailFilter')) {
      merged = deepMergeConfig(merged, { ui: { detailFilter: config.ui.detailFilter } });
    }
    merged = reapplyPendingOptimistic(merged);
    config = merged;
    lastServerConfig = clean;
    emit('load');
    return config;
  }

  function acceptPublicConfig(input, { nested, source = 'accept' } = {}) {
    const payload = extractConfigPayload(input, nested);
    if (!payload || disposed) return config;
    const clean = sanitizePublicConfig(payload);
    config = deepMergeConfig(config, clean);
    applyServerConfig(clean);
    overlayLog.push({ id: ++pendingSeq, data: clean });
    if (overlayLog.length > 200) overlayLog.splice(0, overlayLog.length - 200);
    emit(source);
    return config;
  }

  function patch(patchBody, { optimistic = false, source = 'patch' } = {}) {
    if (disposed) return Promise.reject(new Error('configClient disposed'));
    if (isPlainObject(patchBody?.ui) && Object.prototype.hasOwnProperty.call(patchBody.ui, 'detailFilter')) {
      userDetailFilterChanged = true;
    }
    const id = ++pendingSeq;
    const body = structuredClone(patchBody || {});
    overlayLog.push({ id, data: body });
    if (overlayLog.length > 200) overlayLog.splice(0, overlayLog.length - 200);
    if (optimistic) {
      pendingOptimistic.set(id, body);
      config = deepMergeConfig(config, sanitizePublicConfig(body));
      emit(source);
    }

    const run = async () => {
      try {
        const raw = await postJson('/api/config', body);
        if (disposed) return config;
        const clean = sanitizePublicConfig(extractConfigPayload(raw, false));
        pendingOptimistic.delete(id);
        applyServerConfig(clean);
        config = reapplyPendingOptimistic(deepMergeConfig(config, clean));
        emit(source);
        return config;
      } catch (err) {
        failedOverlayIds.add(id);
        pendingOptimistic.delete(id);
        if (!disposed && optimistic) {
          config = reapplyPendingOptimistic(structuredClone(lastServerConfig));
          emit(`${source}:rollback`);
        }
        throw err;
      }
    };

    const task = chain.then(run, run);
    chain = task.then(() => undefined, () => undefined);
    return task;
  }

  function setDetailFilter(filter, { persist = true } = {}) {
    userDetailFilterChanged = true;
    if (!persist) {
      config = deepMergeConfig(config, { ui: { detailFilter: filter } });
      emit('detailFilter-local');
      return Promise.resolve(config);
    }
    return patch({ ui: { detailFilter: filter } }, { optimistic: true, source: 'detailFilter' });
  }

  return {
    load,
    patch,
    acceptPublicConfig,
    setDetailFilter,
    get: () => config,
    isUserDetailFilterChanged: () => userDetailFilterChanged,
    dispose() {
      disposed = true;
      pendingOptimistic.clear();
    },
    getDebugState: () => ({ queuedOptimistic: pendingOptimistic.size, userDetailFilterChanged }),
  };
}
