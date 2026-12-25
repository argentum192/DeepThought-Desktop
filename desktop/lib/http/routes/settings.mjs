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
  DEEPSEEK_OFFICIAL_BASE,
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

// Pure request-shape normalization: invalid client input becomes statusCode 400 (never 500).
function buildConfigInputPatch(body, currentProvider) {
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
        if (nextProvider.customKeys) delete nextProvider.customKeys[base];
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
  return { nextProvider, networkPatch };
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
    const current = await store.loadConfig();
    const { nextProvider, networkPatch } = buildConfigInputPatch(
      body,
      current.provider,
    );

    const saved = await store.saveConfig({
      ...(body.grading ? { grading: body.grading } : {}),
      ...(body.scanner ? { scanner: body.scanner } : {}),
      ...(body.ui && typeof body.ui === 'object' ? { ui: body.ui } : {}),
      ...(networkPatch ? { network: networkPatch } : {}),
      ...(typeof body.activeTemplateId === 'string'
        ? { activeTemplateId: body.activeTemplateId }
        : {}),
      provider: nextProvider,
    });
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
    const saved = await store.saveConfig({
      provider: { googleApiKey: parsed.DECISIONS_API_KEY },
    });
    const fingerprints = await keyFingerprints({
      DECISIONS_API_KEY: parsed.DECISIONS_API_KEY,
    });
    return sendJson(res, 200, {
      ok: true,
      multiKeyFallback: parsed.multiKeyFallback,
      fingerprint: fingerprints[0],
      config: store.publicConfig(saved),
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
          if (!isDecisionsModel(String(m)))
            pushTask('google', 'google', String(m), key);
        }
      } else {
        const base = normalizeBase(t.base || DEEPSEEK_OFFICIAL_BASE);
        const providerKind = isDeepSeekBase(base) ? 'deepseek' : 'custom';
        const key = String(
          t.apiKey || config.provider.customKeys?.[base] || '',
        ).trim();
        const models = Array.isArray(t.modelsList)
          ? t.modelsList
          : t.models && typeof t.models === 'object'
            ? Object.values(t.models)
            : [t.model || ''];
        for (const m of models)
          pushTask(providerKind, base, String(m || ''), key);
      }
    } else {
      // Probe current saved active provider's distinct models.
      const active = config.provider.active || 'google';
      if (active === 'google') {
        const key = config.provider.googleApiKey || '';
        for (const m of Object.values(config.provider.googleModels || {})) {
          if (!isDecisionsModel(String(m)))
            pushTask('google', 'google', String(m), key);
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
        lines: [
          proxyLine,
          '未找到需要测试的生成式视觉模型（原生 Decisions 槽请用精细/复核视觉模型单独测试，或使用原有文本连接检查）。',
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

    const nextChecks = { ...(config.provider.modelChecks || {}) };
    for (const r of results) {
      nextChecks[r.checkKey] = {
        ok: r.ok === true,
        code: r.category || (r.ok ? 'ok' : 'format'),
        at: Date.now(),
      };
    }
    const saved = await store.saveConfig({
      provider: { modelChecks: nextChecks },
    });

    const deepseekProbePassed = results.some(
      (r) => r.ok && r.base && isDeepSeekBase(r.base),
    );
    const lines = [
      proxyLine,
      '连接测试说明：使用程序生成的随机短码小图（非学生试卷），同端点同模型已去重；每次探针会产生少量 Token 用量。测试通过仅代表接口可用，手写识别效果请用「试判本页」验证。',
      ...results.map((r) => `${r.model}：${r.message}`),
    ];
    const shape = {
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
      lines,
      results: results.map(({ dedupeModel, ...rest }) => rest),
      deepseekProbePassed,
      config: withPlan(store, saved, shape),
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
