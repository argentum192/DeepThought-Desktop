import { gradeSingleQuestion } from '../../grading-service.mjs';
import { gradePaper } from '../../grade-paper.mjs';
import { classifyPaperSideWithModel } from '../../side-classifier.mjs';
import { readJsonBody, sendJson } from '../io.mjs';

export function registerGradingRoutes(
  router,
  { store, effectiveFetcher, gradePaperUseCase = gradePaper },
) {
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

    const outcome = await gradePaperUseCase({
      items,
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
      config,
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
        writeLine({
          type: 'error',
          error: outcome.reason === 'model_failed'
            ? `第 ${outcome.failedQuestions.join('、')} 题模型请求失败，本次未提交，原成绩与人工分保留。请检查模型连接或单题重试。`
            : '评分结果不完整或题目对应关系异常，已拒绝提交残卷',
        });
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
    return sendJson(res, 200, { ok: true, result });
  });
}
