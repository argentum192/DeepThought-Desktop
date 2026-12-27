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
  let failure;
  let pauseForReview = false;
  const stopped = () => Boolean(failure) || pauseForReview || shouldStop();
  const update = () => onProgress({ ...progress, failure, pauseForReview });
  await runConcurrent(
    jobs,
    concurrency,
    async ({ page, template, rotation }) => {
      if (isGraded(page)) {
        progress.skipped++;
        update();
        return;
      }
      progress.active++;
      update();
      try {
        const canvas = await load(page, folderKey, rotation);
        let items;
        try {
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
          if (stopped()) return;
          if (!questions?.length)
            throw new Error('未识别到题框，请检查模板或原图。');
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
          body: {
            folderKey,
            sourceFile: page.name,
            sourceMtimeMs: page.mtimeMs,
            pageSide: page.side,
            pairing: page.pairing,
            templateId: template?.id || '',
            templateName: template?.name || 'AI 自动切分试卷',
            onlyUngraded: true,
            expectedConfigVersion,
            expectedGradingPolicy,
            items,
          },
        });
        if (result.errorCode === 'ALREADY_GRADED') {
          progress.skipped++;
          return;
        }
        const event = result.completeEvent;
        if (result.streamError || !event?.persisted) {
          throw new Error(
            result.errorMessage || event?.persistError || '未确认成绩已保存。',
          );
        }
        progress.saved++;
        if (event.summary?.unresolvedCount > 0) {
          progress.pending++;
          if (plan.pauseOnUnresolved) pauseForReview = true;
        }
      } catch (err) {
        if (err?.data?.code === 'ALREADY_GRADED') progress.skipped++;
        else failure ||= page.name + ' · ' + err.message;
      } finally {
        progress.active--;
        update();
      }
    },
    { shouldStop: stopped },
  );
  return { ...progress, failure, pauseForReview, paused: stopped() };
}
