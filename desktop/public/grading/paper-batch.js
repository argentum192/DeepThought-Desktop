import { normalizeConcurrency, runConcurrent } from '../shared/concurrency.js';
import { buildExecutionPlan } from '../shared/execution-plan.js';
import { gradingPolicySnapshot } from '../shared/grading-policy.js';
import {
  AI_AUTO_TEMPLATE,
  resolveActiveTemplate,
  sequenceMeta,
} from '../queue/selectors.js';
import { exportLayoutJpeg } from '../queue/paper-view.js';
import { cropQuestionPng, renderPaperToCanvas } from '../paper-image.js';

// The input queue is already paired. Filter only after assigning physical sides.
export function planPaperBatch({
  queue,
  folderKey,
  config,
  templates,
  templateId,
  isGraded,
  activeFileKey,
  activeRotation,
}) {
  const plan = buildExecutionPlan(config);
  const scanner = config.scanner || {};
  const seen = new Set();
  const copies = structuredClone(templates);
  const jobs = [];
  for (const page of queue) {
    if (isGraded(page)) continue;
    if (seen.has(page.name))
      throw new Error('队列中有同名扫描件，请先区分文件名再批阅。');
    seen.add(page.name);
    const template = resolveActiveTemplate({
      templates: copies,
      selectedTemplateId: templateId,
      activeScanMeta: sequenceMeta(page, scanner),
    });
    if (templateId !== AI_AUTO_TEMPLATE && !template?.questions?.length) {
      throw new Error(page.name + ' 缺少可用题框，请先核对正背面模板。');
    }
    const rotation = page.key === activeFileKey ? activeRotation : undefined;
    jobs.push({ page, template, rotation: rotation ?? scanner.rotation ?? 0 });
  }
  if (jobs.length && !plan.paper.available) throw new Error(plan.paper.reason);
  if (
    jobs.length &&
    templateId === AI_AUTO_TEMPLATE &&
    !plan.capabilities.generativeVisionCount
  ) {
    throw new Error('AI 自动切题需要读图模型，也可先选择试卷模板。');
  }
  return {
    jobs,
    folderKey,
    concurrency: normalizeConcurrency(config.grading?.concurrency),
    expectedConfigVersion: plan.configVersion,
    expectedGradingPolicy: gradingPolicySnapshot(config),
    padding: scanner.cropPadding ?? 0.012,
    pauseOnUnresolved: Boolean(scanner.autoNextPauseOnUnresolved),
  };
}

export async function loadScan(page, folderKey, rotation, { signal, maxSide = 0 } = {}) {
  let blob = page.file;
  if (page.sourceKind === 'folder') {
    const query = new URLSearchParams({
      folder: folderKey,
      mtime: String(page.mtimeMs),
    });
    const response = await fetch(
      page.url + (page.url.includes('?') ? '&' : '?') + query,
      { signal },
    );
    if (!response.ok) throw new Error((await response.json()).error);
    blob = await response.blob();
  }
  if (!blob || (page.size && blob.size !== page.size)) {
    throw new Error('原图已变更或不可用，请刷新扫描目录。');
  }
  const bitmap = await createImageBitmap(blob);
  try {
    signal?.throwIfAborted();
    return renderPaperToCanvas(bitmap, null, { rotation, maxSide });
  } finally {
    bitmap.close();
  }
}

function isRateLimit(error) {
  return Number(error?.status || error?.statusCode) === 429 ||
    /(?:\b429\b|rate[ _-]?limit|too many requests|resource_exhausted|限流|请求过于频繁)/i.test(
      [error?.code, error?.message, error?.fullReason, error?.resolution].join(' '));
}

// Each page owns its canvas and stream. Only the service commits its result.
// Never route batch events through the interactive page's overlay or writer.
export async function runPaperBatch(
  plan,
  {
    postPaper,
    detect,
    load = loadScan,
    crop = cropQuestionPng,
    isGraded = () => false,
    shouldStop = () => false,
    checkSource,
    beforePage,
    beforeDetectedPage,
    onPage = () => {},
    onProgress = () => {},
  },
) {
  const { folderKey, jobs, expectedConfigVersion, expectedGradingPolicy, concurrency } = plan;
  const progress = {
    total: jobs.length,
    saved: 0,
    skipped: 0,
    active: 0,
    pending: 0,
  };
  const failures = [];
  let failure, blocked;
  let pauseForReview = false;
  const stopped = () => Boolean(failure || blocked) || pauseForReview || shouldStop();
  const update = () => onProgress({ ...progress, failure, blocked, pauseForReview });
  async function verify() {
    try {
      await checkSource();
    } catch (error) {
      blocked ||= error.message || '无法核对扫描目录，已暂停。';
    }
  }
  // Reserve synchronously. A second worker hitting the limit must not cancel
  // the request the previous worker has already paid for.
  function reserve(check, ...args) {
    try {
      if (check(...args) === false) blocked ||= '预算不足，已暂停派发。';
    } catch (err) {
      blocked ||= err.message || '已暂停派发，请检查本批预算。';
    }
  }
  await runConcurrent(
    jobs,
    concurrency,
    async (job) => {
      const { page, template, rotation } = job;
      const skip = () => {
        progress.skipped++;
        onPage({ page, status: 'skipped' });
      };
      if (isGraded(page)) {
        skip();
        update();
        return;
      }
      progress.active++;
      update();
      let rateLimited = false;
      try {
        const canvas = await load(page, folderKey, rotation);
        let items;
        try {
          if (stopped()) return;
          if (checkSource) await verify();
          if (stopped()) return;
          if (beforePage) reserve(beforePage, job, plan);
          if (stopped()) return;
          const questions =
            template?.questions ??
            (
              await detect({
                image: exportLayoutJpeg(canvas),
                folderKey,
                sourceFile: page.name,
                expectedConfigVersion,
                expectedGradingPolicy,
                onlyUngraded: true,
              })
            ).questions;
          if (!questions?.length)
            throw new Error('未识别到题框，请检查模板或原图。');
          // Keep paid layout results across a manual/budget pause or a retry.
          // A resumed job is still bound to the original source and policy.
          if (!template?.questions) job.template = { questions };
          if (stopped()) return;
          if (!template?.questions && checkSource) await verify();
          if (stopped()) return;
          if (!template?.questions && beforeDetectedPage) {
            reserve(beforeDetectedPage, questions);
            if (stopped()) return;
          }
          items = questions.map((questionDef) => ({
            questionDef,
            image: crop(canvas, questionDef.box, {
              padding: plan.padding,
              maxSide: 1600,
            }),
          }));
        } finally {
          // Do not retain full-resolution scans while waiting for model responses.
          canvas.width = canvas.height = 0;
        }
        const result = await postPaper({
          onEvent: (event) => {
            if (event.type === 'question_done' && event.result?.status === 'error') {
              rateLimited ||= isRateLimit(event.result);
            }
          },
          body: {
            folderKey,
            sourceFile: page.name,
            sourceMtimeMs: page.mtimeMs,
            pageSide: page.side,
            pairing: page.pairing,
            templateId: template?.id || '',
            templateName: template?.name || 'AI 自动切分试卷',
            onlyUngraded: true,
            pageConcurrency: plan.pageConcurrency ?? normalizeConcurrency(concurrency),
            expectedConfigVersion,
            expectedGradingPolicy,
            items,
          },
        });
        if (result.errorCode === 'ALREADY_GRADED') {
          skip();
          return;
        }
        const event = result.completeEvent;
        if (result.streamError || !event?.persisted) {
          rateLimited ||= isRateLimit({ status: result.status, code: result.errorCode });
          throw new Error(
            result.errorMessage || event?.persistError || '未确认成绩已保存。',
          );
        }
        progress.saved++;
        onPage({ page, status: 'saved', pending: event.summary?.unresolvedCount > 0 });
        if (event.summary?.unresolvedCount > 0) {
          progress.pending++;
          if (plan.pauseOnUnresolved) pauseForReview = true;
        }
      } catch (err) {
        if (err?.data?.code === 'ALREADY_GRADED') skip();
        else if (err?.code === 'BUDGET_LIMIT') blocked ||= err.message;
        else {
          const issue = {
            key: page.key, name: page.name, message: err.message || '批阅失败',
            rateLimited: rateLimited || isRateLimit(err),
          };
          failures.push(issue);
          failure ||= page.name + ' · ' + issue.message;
          onPage({ page, status: 'failed', issue });
        }
      } finally {
        progress.active--;
        update();
      }
    },
    { shouldStop: stopped },
  );
  return { ...progress, failure, failures, blocked, pauseForReview, paused: stopped() };
}
