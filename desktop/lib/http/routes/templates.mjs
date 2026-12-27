import { detectPaperQuestions } from '../../layout-detector.mjs';
import { generateQuestionRubric } from '../../rubric-generator.mjs';
import { parseReferenceFile } from '../../reference-files.mjs';
import { readJsonBody, sendJson } from '../io.mjs';
import { computeExecutionConfigVersion } from '../../../public/shared/execution-plan.js';
import { checkGradingPolicy } from '../../../public/shared/grading-policy.js';

function checkVersion(body, config) {
  if (body.expectedConfigVersion &&
      body.expectedConfigVersion !== computeExecutionConfigVersion(config.provider)) {
    throw Object.assign(new Error('模型配置已变更，已停止发送。请核对配置后重试。'), {
      statusCode: 409, code: 'CONFIG_CHANGED',
    });
  }
}

export function registerTemplatesRoutes(router, { store, effectiveFetcher, getBatchLimiter }) {
  router.on('GET', '/api/templates', async (req, res) => {
    const templates = await store.loadTemplates();
    return sendJson(res, 200, { templates });
  });

  router.on('POST', '/api/templates', async (req, res) => {
    const body = await readJsonBody(req);
    const template = await store.upsertTemplate(body);
    return sendJson(res, 200, { ok: true, template });
  });

  router.prefix('DELETE', '/api/templates/', async (req, res, url) => {
    const id = decodeURIComponent(url.pathname.slice('/api/templates/'.length));
    const deleted = await store.deleteTemplate(id);
    if (!deleted) return sendJson(res, 404, { error: '未找到指定模板' });
    return sendJson(res, 200, { ok: true });
  });

  router.on('POST', '/api/layout/detect', async (req, res) => {
    const body = await readJsonBody(req);
    const config = await store.loadConfig();
    checkVersion(body, config);
    checkGradingPolicy(body, config);
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    const detect = async () => {
      if (body.onlyUngraded === true) {
        const fileName = typeof body.sourceFile === 'string' ? body.sourceFile.trim() : '';
        if (!fileName || fileName.length > 255) {
          throw Object.assign(new Error('批量切题需要有效的试卷文件名。'), { statusCode: 400 });
        }
        const records = await store.loadGradeRecords(body.folderKey || config.scanner?.folderPath || '__local__');
        if (Object.hasOwn(records, fileName)) {
          throw Object.assign(new Error('本页已有成绩，已跳过切题。'), {
            code: 'ALREADY_GRADED', statusCode: 409,
          });
        }
      }
      controller.signal.throwIfAborted();
      return detectPaperQuestions({
        image: body.image,
        providerConfig: config.provider,
        hintQuestions: Array.isArray(body.hintQuestions) ? body.hintQuestions : [],
        fetcher: effectiveFetcher,
        signal: controller.signal,
      });
    };
    const runLimited = body.onlyUngraded === true && getBatchLimiter?.(config.grading?.concurrency);
    const detected = await (runLimited ? runLimited(detect) : detect());
    return sendJson(res, 200, { ok: true, ...detected });
  });

  router.on('POST', '/api/rubric/parse-reference', async (req, res) => {
    const body = await readJsonBody(req);
    const parsed = parseReferenceFile(body);
    return sendJson(res, 200, {
      ok: true,
      file: {
        name: parsed.name,
        kind: parsed.kind,
        mimeType: parsed.mimeType,
        ...(parsed.text !== undefined
          ? { text: parsed.text, charCount: parsed.text.length }
          : {}),
        ...(Array.isArray(parsed.images)
          ? {
              images: parsed.images.map((im) => ({
                name: im.name,
                mimeType: im.mimeType,
                dataUrl: im.dataUrl,
              })),
              imageCount: parsed.images.length,
            }
          : {}),
        bytes: parsed.bytes,
      },
    });
  });

  router.on('POST', '/api/rubric/generate', async (req, res) => {
    const body = await readJsonBody(req);
    const config = await store.loadConfig();
    checkVersion(body, config);
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    const generated = await generateQuestionRubric({
      question: body.question,
      title: body.title,
      maxScore: body.maxScore,
      scoreStep: body.scoreStep,
      cropImage: body.cropImage,
      fullPaperImage: body.fullPaperImage,
      requirements: body.requirements,
      teacherHint: body.teacherHint,
      referenceFiles: body.referenceFiles,
      providerConfig: config.provider,
      fetcher: effectiveFetcher,
      signal: controller.signal,
    });
    return sendJson(res, 200, { ok: true, ...generated });
  });
}
