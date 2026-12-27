import {
  parseDecisionsEnv,
  testProviderConnections,
  fetchCustomProviderModels,
} from '../../grading-service.mjs';
import {
  normalizeProxyUrl,
  resolveEffectiveProxy,
} from '../../proxy-fetch.mjs';
import { keyFingerprints } from '../../../engine/adapters/models/gemini/diagnostics.js';
import {
  normalizeBase,
  validateProfile,
  isDeepSeekBase,
} from '../../../engine/adapters/models/chat-compatible.js';
import { isDecisionsModel } from '../../../engine/adapters/models/gemini/config.js';
import { runVisionModelProbe } from '../../model-probe.mjs';
import {
  buildExecutionPlan,
  canonicalModelId,
  modelCheckKey,
} from '../../../public/shared/execution-plan.js';
import { readJsonBody, sendJson } from '../io.mjs';

async function safeResolveEffectiveProxy(configuredProxy) {
  try {
    return await resolveEffectiveProxy(configuredProxy || '');
  } catch {
    // Bad hand-edited proxy in config.json must never make GET /api/config return 500.
    return { url: '', source: 'invalid-config' };
  }
}

function withPlan(store, config, publicShape, dailyMode) {
  const plan = buildExecutionPlan(config.provider, {
    selectedDailyMode: dailyMode,
  });
  return {
    ...publicShape,
    executionPlan: plan,
    configVersion: plan.configVersion,
  };
}

// An editable form can target an unsaved model, key or endpoint. Only check results
// for the exact saved selection may influence subsequent grading.
function matchesSavedProbe(provider, tasks) {
  const active = provider.active;
  const google = active === 'google';
  const profile = provider.customProfiles.find((p) => p.base === active);
  const key = google ? provider.googleApiKey : provider.customKeys[active];
  const models = google ? provider.googleModels : profile?.models;
  const expected = new Set(
    Object.values(models || {})
      .filter((id) => id && !(google && isDecisionsModel(id)))
      .map((id) => modelCheckKey(active, id)),
  );
  return (
    tasks.length === expected.size &&
    tasks.every(
      (t) => t.base === active && t.key === key && expected.has(t.checkKey),
    )
  );
}

// Pure request-shape normalization: invalid client input becomes statusCode 400 (never 500).
function buildConfigInputPatch(body, currentProvider, currentNetwork) {
  const nextProvider = { ...currentProvider };
  let networkPatch;
  try {
    if (body.provider && typeof body.provider === 'object') {
      if (body.provider.active !== undefined) {
        if (typeof body.provider.active !== 'string') {
          throw new Error('provider.active 必须是字符串');
        }
        nextProvider.active = body.provider.active;
      }
      if (body.provider.googleModels)
        nextProvider.googleModels = body.provider.googleModels;
      if (
        typeof body.provider.googleApiKey === 'string' &&
        body.provider.googleApiKey.trim()
      ) {
        nextProvider.googleApiKey = body.provider.googleApiKey.trim();
      }
      if (body.provider.clearGoogleKey === true) {
        nextProvider.googleApiKey = '';
      }
      if (body.provider.upsertCustomProfile) {
        const validated = validateProfile(body.provider.upsertCustomProfile);
        const list = [...(nextProvider.customProfiles || [])];
        const idx = list.findIndex(
          (p) =>
            p.base === validated.base ||
            normalizeBase(p.base) === validated.base,
        );
        if (idx >= 0) list[idx] = validated;
        else list.push(validated);
        nextProvider.customProfiles = list;
        if (
          typeof body.provider.customApiKey === 'string' &&
          body.provider.customApiKey.trim()
        ) {
          nextProvider.customKeys = {
            ...(nextProvider.customKeys || {}),
            [validated.base]: body.provider.customApiKey.trim(),
          };
        }
        if (body.provider.activateCustom !== false) {
          nextProvider.active = validated.base;
        }
      }
      if (body.provider.deleteCustomBase) {
        const base = normalizeBase(body.provider.deleteCustomBase);
        nextProvider.customProfiles = (nextProvider.customProfiles || []).filter(
          (p) => p.base !== base,
        );
        nextProvider.customKeys = { ...nextProvider.customKeys };
        delete nextProvider.customKeys[base];
        if (nextProvider.active === base) nextProvider.active = 'google';
      }
    }

    if (body.network !== undefined) {
      if (
        !body.network ||
        typeof body.network !== 'object' ||
        Array.isArray(body.network)
      ) {
        throw new Error('network 配置格式无效');
      }
      if (
        body.network.proxyUrl !== undefined &&
        typeof body.network.proxyUrl !== 'string'
      ) {
        throw new Error('proxyUrl 必须是字符串');
      }
      networkPatch = { proxyUrl: normalizeProxyUrl(body.network.proxyUrl || '') };
    }
  } catch (err) {
    if (!Number.isInteger(err?.statusCode)) err.statusCode = 400;
    throw err;
  }
  // A successful connection belongs to the credentials and network path used
  // for that test. Keep capability exclusions independent of key changes.
  const proxyChanged = networkPatch && networkPatch.proxyUrl !== (currentNetwork?.proxyUrl || '');
  if (body.provider || proxyChanged) {
    const keyFor = (p, base) => base === 'google' ? p.googleApiKey : p.customKeys?.[base];
    nextProvider.modelChecks = Object.fromEntries(
      Object.entries(currentProvider.modelChecks || {}).filter(([id, check]) => {
        const base = id.split('|')[0];
        return !check.ok || (!proxyChanged && keyFor(currentProvider, base) === keyFor(nextProvider, base));
      }),
    );
  }
  return {
    ...(body.grading ? { grading: body.grading } : {}),
    ...(body.scanner ? { scanner: body.scanner } : {}),
    ...(body.ui && typeof body.ui === 'object' ? { ui: body.ui } : {}),
    ...(networkPatch ? { network: networkPatch } : {}),
    ...(typeof body.activeTemplateId === 'string'
      ? { activeTemplateId: body.activeTemplateId }
      : {}),
    ...(body.provider || proxyChanged ? { provider: nextProvider } : {}),
  };
}

export function registerSettingsRoutes(router, { store, effectiveFetcher }) {
  router.on('GET', '/api/config', async (req, res) => {
    const config = await store.loadConfig();
    const effectiveProxy = await safeResolveEffectiveProxy(
      config.network?.proxyUrl || '',
    );
    const dailyMode = new URL(
      req.url || '/api/config',
      'http://127.0.0.1',
    ).searchParams.get('dailyMode');
    const shape = {
      ...store.publicConfig(config),
      network: {
        ...(config.network || { proxyUrl: '' }),
        effectiveProxy: effectiveProxy.url,
        effectiveProxySource: effectiveProxy.source,
      },
    };
    return sendJson(res, 200, withPlan(store, config, shape, dailyMode));
  });

  router.on('POST', '/api/config', async (req, res) => {
    const body = await readJsonBody(req);
    const saved = await store.saveConfig(({ provider, network }) =>
      buildConfigInputPatch(body, provider, network),
    );
    const effectiveProxy = await safeResolveEffectiveProxy(
      saved.network?.proxyUrl || '',
    );
    const shape = {
      ...store.publicConfig(saved),
      network: {
        ...(saved.network || { proxyUrl: '' }),
        effectiveProxy: effectiveProxy.url,
        effectiveProxySource: effectiveProxy.source,
      },
    };
    return sendJson(
      res,
      200,
      withPlan(
        store,
        saved,
        shape,
        typeof body.dailyMode === 'string' ? body.dailyMode : undefined,
      ),
    );
  });

  router.on('POST', '/api/provider/import-env', async (req, res) => {
    const body = await readJsonBody(req);
    const parsed = parseDecisionsEnv(String(body.text || ''));
    const saved = await store.saveConfig(({ provider, network }) =>
      buildConfigInputPatch({ provider: { googleApiKey: parsed.DECISIONS_API_KEY } }, provider, network),
    );
    const fingerprints = await keyFingerprints({
      DECISIONS_API_KEY: parsed.DECISIONS_API_KEY,
    });
    return sendJson(res, 200, {
      ok: true,
      multiKeyFallback: parsed.multiKeyFallback,
      fingerprint: fingerprints[0],
      config: withPlan(store, saved, store.publicConfig(saved)),
    });
  });

  router.on('POST', '/api/provider/test', async (req, res) => {
    const body = await readJsonBody(req);
    const config = await store.loadConfig();
    const proxyInfo = await safeResolveEffectiveProxy(
      config.network?.proxyUrl || '',
    );
    const proxyLine = proxyInfo.source === 'invalid-config'
      ? '网络代理：已保存的代理地址无效，请先在设置中修改并保存'
      : proxyInfo.url
      ? `网络代理：${proxyInfo.url}（${proxyInfo.source === 'manual' ? '手动配置' : proxyInfo.source === 'env' ? '环境变量自动识别' : 'Windows 系统代理'}）`
      : '网络代理：直连（未检测到代理）';

    // Legacy text-only connection check (kept for old clients / explicit text mode).
    if (body.vision !== true && !body.target) {
      const providerConfig = {
        ...config.provider,
        ...(body.active ? { active: body.active } : {}),
        ...(body.googleModels ? { googleModels: body.googleModels } : {}),
      };
      const lines = [
        proxyLine,
        ...(await testProviderConnections(providerConfig, effectiveFetcher)),
      ];
      return sendJson(res, 200, { ok: true, mode: 'text', lines });
    }

    // Synthetic short-code image probe (auth + image intake + JSON output), deduplicated per endpoint+model.
    const t =
      body.target && typeof body.target === 'object' ? body.target : null;
    const tasks = [];
    const seen = new Set();
    let skippedDecisions = false;
    const pushTask = (providerKind, base, model, key) => {
      const m = String(model || '').trim();
      if (!m) return;
      const baseKey =
        providerKind === 'google' ? 'google' : normalizeBase(base);
      const dedupe = modelCheckKey(
        providerKind === 'google' ? 'google' : baseKey,
        m,
      );
      if (seen.has(dedupe)) return;
      seen.add(dedupe);
      tasks.push({
        providerKind,
        base: baseKey,
        model: m,
        key,
        checkKey: dedupe,
      });
    };

    if (t) {
      if (t.kind === 'google') {
        const key = String(
          t.apiKey || config.provider.googleApiKey || '',
        ).trim();
        const slots = t.models || config.provider.googleModels || {};
        const candidates = Array.isArray(t.modelList)
          ? t.modelList
          : Object.values(slots).filter(Boolean);
        for (const m of candidates) {
          if (isDecisionsModel(String(m))) skippedDecisions = true;
          else pushTask('google', 'google', String(m), key);
        }
      } else {
        // Never infer an endpoint for a credential typed into a custom form.
        let base;
        try {
          base = normalizeBase(typeof t.base === 'string' ? t.base.trim() : '');
        } catch (err) {
          throw Object.assign(err, { statusCode: 400 });
        }
        const providerKind = isDeepSeekBase(base) ? 'deepseek' : 'custom';
        const key = String(
          t.apiKey || config.provider.customKeys?.[base] || '',
        ).trim();
        const models = Array.isArray(t.modelsList)
          ? t.modelsList
          : t.models && typeof t.models === 'object'
            ? Object.values(t.models)
            : [t.model || ''];
        for (const m of models) {
          if (typeof m === 'string') pushTask(providerKind, base, m, key);
        }
        if (!tasks.length) {
          throw Object.assign(new Error('请先填写要测试的模型 ID。'), { statusCode: 400 });
        }
      }
    } else {
      // Probe current saved active provider's distinct models.
      const active = config.provider.active || 'google';
      if (active === 'google') {
        const key = config.provider.googleApiKey || '';
        for (const m of Object.values(config.provider.googleModels || {})) {
          if (isDecisionsModel(String(m))) skippedDecisions = true;
          else pushTask('google', 'google', String(m), key);
        }
      } else {
        const profile = (config.provider.customProfiles || []).find(
          (p) => p.base === active,
        );
        const key = config.provider.customKeys?.[active] || '';
        const base = profile?.base || active;
        const providerKind = isDeepSeekBase(base) ? 'deepseek' : 'custom';
        for (const m of Object.values(profile?.models || {})) {
          pushTask(providerKind, base, String(m), key);
        }
      }
    }

    if (!tasks.length) {
      return sendJson(res, 200, {
        ok: false,
        mode: 'vision',
        skippedDecisions,
        lines: [
          proxyLine,
          '未找到可测试的生成式视觉模型。本次未测试 Decisions 快判。',
        ],
        results: [],
      });
    }

    const results = [];
    for (const task of tasks) {
      const r = await runVisionModelProbe({
        providerKind: task.providerKind,
        base: task.base === 'google' ? '' : task.base,
        model: task.model,
        key: task.key,
        fetcher: effectiveFetcher,
      });
      results.push({
        ...r,
        checkKey: task.checkKey,
        dedupeModel: canonicalModelId(task.base, task.model),
      });
    }

    const stillMatches = ({ provider, network }) =>
      matchesSavedProbe(provider, tasks) && network?.proxyUrl === config.network?.proxyUrl;
    let saved;
    if (
      !t?.apiKey &&
      stillMatches(config) &&
      results.some((r) => (!r.inconclusive && r.category !== 'auth') ||
        config.provider.modelChecks?.[r.checkKey]?.ok)
    ) {
      const latest = await store.saveConfig((current) => {
        // The teacher may have changed the saved profile while the model was responding.
        if (!stillMatches(current)) return null;
        const modelChecks = { ...current.provider.modelChecks };
        for (const r of results) {
          if (r.inconclusive || r.category === 'auth') {
            // A failed recheck cancels a past pass, without disabling this model.
            if (modelChecks[r.checkKey]?.ok) delete modelChecks[r.checkKey];
            continue;
          }
          modelChecks[r.checkKey] = {
            ok: r.ok,
            code: r.category,
            at: Date.now(),
          };
        }
        return { provider: { modelChecks } };
      });
      if (stillMatches(latest)) saved = latest;
    }

    const deepseekProbePassed = results.some(
      (r) => r.ok && r.base && isDeepSeekBase(r.base),
    );
    const lines = [
      proxyLine,
      '测试使用程序生成的随机短码小图（非学生试卷，同端点同模型去重，每次探针会产生少量 Token 用量）；手写效果请用「试判本页」验证。',
      ...(skippedDecisions ? ['本次未测试 Decisions 快判，请另用极速或智能模式试判。'] : []),
      ...results.map((r) => `${r.model}：${r.message}`),
    ];
    const shape = saved && {
      ...store.publicConfig(saved),
      network: {
        ...(saved.network || { proxyUrl: '' }),
        effectiveProxy: proxyInfo.url,
        effectiveProxySource: proxyInfo.source,
      },
    };
    return sendJson(res, 200, {
      ok: results.every((r) => r.ok),
      mode: 'vision',
      skippedDecisions,
      lines,
      results: results.map(({ dedupeModel, ...rest }) => rest),
      deepseekProbePassed,
      ...(saved && { config: withPlan(store, saved, shape) }),
    });
  });

  router.on('POST', '/api/provider/models', async (req, res) => {
    const body = await readJsonBody(req);
    const config = await store.loadConfig();
    const base = normalizeBase(body.base || '');
    const key = (
      body.apiKey ||
      config.provider.customKeys?.[base] ||
      ''
    ).trim();
    const models = await fetchCustomProviderModels(base, key, effectiveFetcher);
    return sendJson(res, 200, { ok: true, models });
  });
}
