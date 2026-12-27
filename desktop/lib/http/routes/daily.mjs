import { createBusinessTracker, createDailyUsage } from '../../daily-usage.mjs';
import { gradeDailyPage, prepareDailyRules } from '../../daily-grade.mjs';
import { gradeDailyDecisionPage } from '../../daily-decision-grade.mjs';
import { reviewCrops } from '../../daily-crop-review.mjs';
import { buildExecutionPlan } from '../../../public/shared/execution-plan.js';
import { readJsonBody, sendJson } from '../io.mjs';

function businessError(code, message, statusCode = 409) {
  return Object.assign(new Error(message), { statusCode, code });
}

function checkConfigVersion(body, plan) {
  const expected = body?.expectedConfigVersion;
  if (
    typeof expected === 'string' &&
    expected &&
    expected !== plan.configVersion
  ) {
    throw businessError(
      'CONFIG_CHANGED',
      '模型配置在批次进行中已变更，本批已暂停，已保存进度保留。请核对设置后重试剩余页（不会自动换用新供应商或模型）。',
      409,
    );
  }
}

export function registerDailyRoutes(
  router,
  { store, effectiveFetcher, dataDir },
) {
  const usage = createDailyUsage(dataDir);
  router.on('GET', '/api/daily/usage', async (_req, res) => {
    const config = await store.loadConfig();
    sendJson(res, 200, await usage.read(config.scanner?.folderPath));
  });
  // No key, image or model call. Older source servers can serve newer JS from disk.
  router.on('GET', '/api/daily/capabilities', (_req, res) =>
    sendJson(res, 200, {
      crossReview: 1,
      singleSide: true,
      dailyUsage: 1,
      executionPlan: 1,
      layoutCheck: 1,
    }),
  );

  router.on('POST', '/api/daily/prepare', async (req, res) => {
    return handleDaily(req, res, 'prepare');
  });

  router.on('POST', '/api/daily/grade', async (req, res) => {
    return handleDaily(req, res, 'grade');
  });

  router.on('POST', '/api/daily/decide', async (req, res) => {
    const body = await readJsonBody(req);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw Object.assign(new Error('请求体须为 JSON 对象'), {
        statusCode: 400,
      });
    }
    const config = await store.loadConfig();
    const plan = buildExecutionPlan(config.provider, {
      selectedDailyMode: body.mode || 'fast',
    });
    checkConfigVersion(body, plan);
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    const business = createBusinessTracker();
    const wrapped = usage.wrap(
      req,
      config,
      'decide',
      effectiveFetcher,
      body,
      business,
    );
    try {
      const result = await gradeDailyDecisionPage({
        image: body.image,
        side: body.side,
        rulesText: body.rulesText,
        mode: body.mode,
        threshold: body.threshold,
        deferReview: body.deferReview,
        conflictPolicy: body.conflictPolicy,
        providerConfig: config.provider,
        fetcher: wrapped,
        signal: controller.signal,
      });
      business.resolve(true, 'ok');
      return sendJson(res, 200, result);
    } catch (err) {
      business.resolve(
        false,
        err?.statusCode === 422
          ? 'layout_rejected'
          : 'validation_or_upstream_error',
      );
      throw err;
    }
  });

  router.on('POST', '/api/daily/review-crops', async (req, res) => {
    const body = await readJsonBody(req);
    const config = await store.loadConfig();
    const plan = buildExecutionPlan(config.provider, {
      selectedDailyMode: 'smart',
    });
    // Cross-paper crop review stays bound to native Google Decisions review model only.
    if (!plan.capabilities.nativeDecisions || plan.providerKind !== 'google') {
      throw businessError(
        'CROSS_REVIEW_UNAVAILABLE',
        '当前配置不是原生 Google Decisions 组合，不会向新供应商发送跨卷裁片。可切回原配置继续或转人工。',
        409,
      );
    }
    checkConfigVersion(body, plan);
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    const business = createBusinessTracker();
    try {
      const result = await reviewCrops(body, {
        providerConfig: config.provider,
        fetcher: usage.wrap(
          req,
          config,
          'crops',
          effectiveFetcher,
          body,
          business,
        ),
        signal: controller.signal,
      });
      business.resolve(true, 'ok');
      return sendJson(res, 200, result);
    } catch (err) {
      business.resolve(false, 'review_error');
      throw err;
    }
  });

  async function handleDaily(req, res, kind) {
    const body = await readJsonBody(req);
    const config = await store.loadConfig();
    const selectedMode = ['detail', 'fast', 'smart'].includes(
      body?.selectedMode,
    )
      ? body.selectedMode
      : ['detail', 'fast', 'smart'].includes(body?.mode)
        ? body.mode
        : 'detail';
    const plan = buildExecutionPlan(config.provider, {
      selectedDailyMode: selectedMode,
      visionStrategy: body?.visionStrategy,
    });
    checkConfigVersion(body, plan);
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    const business = createBusinessTracker();
    const wrapped = usage.wrap(
      req,
      config,
      kind,
      effectiveFetcher,
      body,
      business,
    );

    try {
      if (kind === 'prepare') {
        const result = await prepareDailyRules({
          singleSide: body.singleSide,
          front: body.front,
          back: body.back,
          reference: body.reference,
          providerConfig: config.provider,
          fetcher: wrapped,
          signal: controller.signal,
        });
        business.resolve(true, 'ok');
        return sendJson(res, 200, result);
      }

      // Unified fine-grading entry (/api/daily/grade): single-model & multi-generative plans
      // execute detail once per page even when the teacher's selected mode is fast/smart.
      if (!plan.daily.available) {
        throw businessError(
          'CAPABILITY_MISSING',
          (plan.daily.reason || '当前配置不能发送试卷') +
            '（未发送试卷；可继续离线查看原图、手工校正与导出已有结果）',
          409,
        );
      }
      const effectiveMode = 'detail';
      const isNewClient =
        typeof body?.selectedMode === 'string' ||
        body?.enforceLayout === true ||
        (plan.daily.visionStrategy &&
          (body?.visionStrategy !== undefined ||
            Array.isArray(body?.image?.sections)));
      const enforceLayout = Boolean(isNewClient && plan.daily.visionStrategy);
      const blanks = await gradeDailyPage({
        image: body.image,
        executionPlan: plan,
        visionStrategy: body.visionStrategy,
        rulesText: body.rulesText,
        fixedPositions: body.fixedPositions === true,
        providerConfig: config.provider,
        fetcher: wrapped,
        signal: controller.signal,
        enforceLayout,
        localScaleGate: true,
        strictScales: Boolean(isNewClient),
      });
      business.resolve(true, 'ok');
      const model = plan.capabilities.primaryVisionModel;
      if (!isNewClient) return sendJson(res, 200, { blanks });
      return sendJson(res, 200, {
        blanks,
        requestedMode: selectedMode,
        selectedMode,
        effectiveMode,
        summary: {
          detailCalls: 1,
          decisionCalls: 0,
          reviewCalls: 0,
          reviewRequested: 0,
          ...(plan.daily.visionStrategy
            ? {
                visionStrategy: plan.daily.visionStrategy,
                imageCount: body.image?.sections?.length ?? 1,
              }
            : {}),
          provider: plan.providerLabel,
          model,
          layoutChecked: true,
          policyVersion: plan.policyVersion,
          configVersion: plan.configVersion,
        },
      });
    } catch (err) {
      business.resolve(
        false,
        err?.code ||
          (err?.statusCode === 422
            ? 'layout_rejected'
            : err?.status === 429
              ? 'rate_limited'
              : err?.status
                ? 'upstream_error'
                : 'validation_error'),
      );
      throw err;
    }
  }
}
