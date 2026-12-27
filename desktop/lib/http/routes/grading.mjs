import { gradeSingleQuestion } from '../../grading-service.mjs';
import { gradePaper } from '../../grade-paper.mjs';
import { hasModelFailure } from '../../../public/shared/scores.js';
import { classifyPaperSideWithModel } from '../../side-classifier.mjs';
import { readJsonBody, sendJson } from '../io.mjs';
import { checkGradingPolicy } from '../../../public/shared/grading-policy.js';
import { normalizeConcurrency } from '../../../public/shared/concurrency.js';

function paperError(outcome, onlyUngraded) {
  switch (outcome.reason) {
    case 'record_changed':
      return {
        code: 'GRADE_RECORD_CHANGED',
        error: '本页成绩已变化或人工分未经确认，本次未提交。请重新打开本页核对。',
      };
    case 'already_graded':
      return {
        code: 'ALREADY_GRADED',
        error: '本页已有成绩，已跳过批阅，原成绩与人工分保留。',
      };
    case 'invalid_source':
      return { error: '批量阅卷需要有效的试卷文件名，本页未提交。' };
    case 'persist_failed':
      return { error: '本页成绩写入失败，请检查本地存储后重试。' };
    case 'model_failed': {
      const advice = onlyUngraded
        ? '本页未提交，请检查模型连接后重试本页。'
        : '本次未提交，原成绩与人工分保留。请检查模型连接或单题重试。';
      return { error: `第 ${outcome.failedQuestions.join('、')} 题模型请求失败，${advice}` };
    }
    default:
      return { error: '评分结果不完整或题目对应关系异常，已拒绝提交残卷' };
  }
}

export function registerGradingRoutes(
  router,
  { store, effectiveFetcher, getBatchLimiter, gradePaperUseCase = gradePaper },
) {
  // A running older server can serve newer JS without enforcing the write guard.
  router.on('GET', '/api/grade/capabilities', (_req, res) =>
    sendJson(res, 200, { onlyUngraded: true, gradingPolicyGuard: true }),
  );

  router.on('POST', '/api/paper/classify-side', async (req, res) => {
    const body = await readJsonBody(req);
    const config = await store.loadConfig();
    const templates = await store.loadTemplates();
    const ids = Array.isArray(body.candidateTemplateIds)
      ? body.candidateTemplateIds
      : [];
    const candidates = ids.length
      ? ids.map((id) => templates.find((t) => t.id === id)).filter(Boolean)
      : templates.filter((t) => Boolean(t.layoutFingerprint));
    if (candidates.length < 2) {
      return sendJson(res, 400, {
        error: '至少需要 2 个候选模板才能进行正反面识别',
      });
    }
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    const classified = await classifyPaperSideWithModel({
      image: body.image,
      candidates,
      providerConfig: config.provider,
      fetcher: effectiveFetcher,
      signal: controller.signal,
    });
    return sendJson(res, 200, { ok: true, ...classified });
  });

  router.on('POST', '/api/grade/paper', async (req, res) => {
    const body = await readJsonBody(req);
    const items = Array.isArray(body.items) ? body.items : [];
    if (!items.length)
      return sendJson(res, 400, { error: '没有可评分的题目切图' });

    const config = await store.loadConfig();
    checkGradingPolicy(body, config);
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });

    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-cache, no-store',
      Connection: 'keep-alive',
    });

    const writeLine = (obj) => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(JSON.stringify(obj) + '\n');
      }
    };

    const onlyUngraded = body.onlyUngraded === true;
    // A rate-limited batch can lower its own per-page parallelism without
    // changing the grading policy snapshot or the service-wide ceiling.
    const batchConfig = onlyUngraded && body.pageConcurrency != null ? {
      ...config,
      grading: {
        ...config.grading,
        concurrency: Math.min(
          normalizeConcurrency(config.grading?.concurrency),
          normalizeConcurrency(body.pageConcurrency),
        ),
      },
    } : config;
    const outcome = await gradePaperUseCase({
      items,
      onlyUngraded,
      recordGuard: body.recordGuard ?? null,
      runLimited: onlyUngraded
        ? getBatchLimiter?.(config.grading?.concurrency)
        : undefined,
      meta: {
        sourceFile: body.sourceFile,
        sourceMtimeMs: body.sourceMtimeMs,
        paperCode: body.paperCode,
        pageSide: body.pageSide,
        pairing: body.pairing,
        templateId: body.templateId,
        templateName: body.templateName,
        folderKey: body.folderKey,
      },
      config: batchConfig,
      signal: controller.signal,
      onProgress: (ev) => writeLine(ev),
      fetcher: effectiveFetcher,
      store,
      expectedConfigVersion:
        typeof body.expectedConfigVersion === 'string'
          ? body.expectedConfigVersion
          : '',
      isResponseClosed: () => Boolean(res.writableEnded || res.destroyed),
    });

    if (outcome.status !== 'complete') {
      if (
        outcome.reason !== 'aborted' &&
        outcome.reason !== 'response_closed' &&
        !res.writableEnded &&
        !res.destroyed
      ) {
        writeLine({ type: 'error', ...paperError(outcome, onlyUngraded) });
      }
      if (!res.writableEnded && !res.destroyed) res.end();
      return;
    }

    writeLine({
      type: 'complete',
      summary: outcome.summary,
      results: outcome.results,
      persisted: outcome.persisted,
      persistError: outcome.persistError,
      ...(outcome.recordVersion ? { recordVersion: outcome.recordVersion } : {}),
    });
    return res.end();
  });

  router.on('POST', '/api/grade/question', async (req, res) => {
    const body = await readJsonBody(req);
    const config = await store.loadConfig();
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    const result = await gradeSingleQuestion({
      questionDef: body.questionDef,
      image: body.image,
      config,
      fetcher: effectiveFetcher,
      signal: controller.signal,
      forceReview: body.forceReview === true,
      expectedConfigVersion:
        typeof body.expectedConfigVersion === 'string'
          ? body.expectedConfigVersion
          : '',
    });
    if (hasModelFailure(result)) {
      return sendJson(res, 502, {
        code: 'MODEL_FAILED',
        error: '模型请求失败，已保留原成绩、评分依据和人工分。请检查模型连接后重试。',
      });
    }
    return sendJson(res, 200, { ok: true, result });
  });
}
