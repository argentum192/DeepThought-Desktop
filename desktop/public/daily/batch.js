import { parseRules } from '../daily-rules.js';
import {
  createTaskLimiter,
  normalizeConcurrency,
  runConcurrent,
} from '../shared/concurrency.js';
import {
  MAX_DAILY_BLANKS,
  MIN_DAILY_BLANKS,
  parseDecisionRules,
  validateDecisionThreshold,
} from './decision-rules.js';
import { assertRecordUnchanged, buildPageKey } from './repository.js';
import {
  checkMapping,
  createCrossReview,
  markPending,
  pendingCount,
} from './cross-review.js';

export const DAILY_SIDE_NAMES = Object.freeze({ front: '正面', back: '背面' });
const VALID_GRADE_MODES = Object.freeze(['detail', 'fast', 'smart']);

const restartHint =
  '请保存工作后双击项目根目录的「重启阅卷服务.bat」，再刷新逐空批阅页。';

export async function checkDailyService(request) {
  let features;
  try {
    features = await request('/api/daily/capabilities');
  } catch (err) {
    if (err.status !== 404) throw err;
  }
  if (features?.crossReview !== 1 || features?.singleSide !== true) {
    throw new Error('后台仍是旧版，本次未调用模型。' + restartHint);
  }
}

export function selectGradeTargets({ batch, pages, currentIndex, records }) {
  if (batch) return pages.filter((p) => !records.has(p.name));
  const current = pages[currentIndex];
  return current ? [current] : [];
}

export function assertTargetRules(targets, rulesBySide) {
  for (const side of new Set(targets.map((p) => p.side))) {
    const text = rulesBySide?.[side];
    if (!text?.trim()) {
      throw new Error('请填写' + (DAILY_SIDE_NAMES[side] || side) + '评分表');
    }
    let rules;
    try {
      rules = parseDecisionRules(text);
    } catch (error) {
      throw new Error((DAILY_SIDE_NAMES[side] || side) + error.message);
    }
    if (rules.length < MIN_DAILY_BLANKS || rules.length > MAX_DAILY_BLANKS) {
      throw new Error('每面请设置 1 至 150 个答题空');
    }
  }
}

function isValidUnitPoint(point) {
  return (
    Array.isArray(point) &&
    point.length === 2 &&
    point.every(
      (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1,
    )
  );
}

export function applyFixedPositions(blanks, sidePositions) {
  if (
    !sidePositions ||
    typeof sidePositions !== 'object' ||
    Array.isArray(sidePositions)
  ) {
    return blanks;
  }
  if (!Array.isArray(blanks)) return blanks;
  return blanks.map((b) => {
    if (!b || !Object.hasOwn(sidePositions, b.id)) return b;
    const point = sidePositions[b.id];
    if (!isValidUnitPoint(point)) return b;
    return { ...b, x: point[0], y: point[1] };
  });
}

function snapshotPositions(positions) {
  const out = {};
  if (!positions || typeof positions !== 'object') return out;
  for (const side of ['front', 'back']) {
    const sp = Object.hasOwn(positions, side) ? positions[side] : null;
    if (!sp || typeof sp !== 'object' || Array.isArray(sp)) continue;
    out[side] = Object.fromEntries(
      Object.entries(sp).map(([id, p]) => [id, Array.isArray(p) ? [...p] : p]),
    );
  }
  return out;
}

/**
 * Validate model response completeness before any position merge or persistence.
 * Maps results to teacher rule order by id; never treats null score as 0.
 */
export function validatePageBlanksResponse(
  blanks,
  rulesText,
  { requireAudit = false, deferReview = false } = {},
) {
  const rules = parseRules(rulesText);
  if (!Array.isArray(blanks) || blanks.length !== rules.length) {
    throw new Error('模型返回的空数与评分表不符，本页未保存');
  }
  const byId = new Map();
  for (const b of blanks) {
    if (!b || typeof b.id !== 'string' || byId.has(b.id)) {
      throw new Error('模型返回的空号重复或无效，本页未保存');
    }
    byId.set(b.id, b);
  }
  return rules.map((rule) => {
    const b = byId.get(rule.id);
    if (!b || (b.max !== undefined && b.max !== rule.max)) {
      throw new Error('模型返回空号或满分与评分表不对应，本页未保存');
    }
    if (
      b.score !== null &&
      (typeof b.score !== 'number' ||
        !Number.isFinite(b.score) ||
        b.score < 0 ||
        b.score > rule.max)
    ) {
      throw new Error('模型返回分数无效，本页未保存');
    }
    if (requireAudit) {
      const a = b.audit;
      if (deferReview && ['review', 'human'].includes(a?.route)) {
        throw new Error(
          '后台返回了整页复核结果，无法用于跨卷复核，本页未保存。' +
            restartHint,
        );
      }
      if (
        b.max !== rule.max ||
        !a ||
        a.v !== 1 ||
        !(
          deferReview
            ? ['decision', 'pending']
            : ['decision', 'review', 'human']
        ).includes(a.route) ||
        typeof a.reasonCode !== 'string' ||
        (a.route === 'human' && b.score !== null) ||
        (a.route === 'pending' &&
          (b.score !== null || a.reasonCode !== 'queued' || a.mode !== 'smart'))
      ) {
        throw new Error(
          '第 ' + rule.id + ' 空快判结果缺少完整追溯信息，本页未保存',
        );
      }
    }
    return b;
  });
}

/**
 * Run per-blank page grading (detail / fast / smart).
 * - Single-page regrade confirms before replacing manual corrections; batch skips graded pages.
 * - Captures folder, rules, mode, threshold and position snapshots before any await.
 * - Detail keeps exact legacy {image, rulesText, fixedPositions} call and response shape.
 * - Smart batches with selected crop templates commit Decisions results first.
 *   Queued blanks are then filled atomically by the cross-paper review worker.
 * - Pausing drains in-flight calls and leaves unsent work in the page records.
 */
export async function runDailyGrade({
  batch,
  concurrency,
  pages,
  currentIndex = 0,
  records,
  folderKey,
  rulesBySide,
  positions = {},
  repository,
  loadImage,
  requestGrade,
  requestDecide,
  crossReview,
  decisionPrefs,
  executionPlan = null,
  confirm = () => true,
  buildKey,
  onStart = () => {},
  onPageStart = () => {},
  onPageSaved = () => {},
  onFailure = () => {},
  isStopRequested = () => false,
} = {}) {
  const limit = batch ? normalizeConcurrency(concurrency) : 1;
  const requestedMode = VALID_GRADE_MODES.includes(decisionPrefs?.mode)
    ? decisionPrefs.mode
    : 'detail';
  const dailyPlan = executionPlan?.daily || null;
  if (dailyPlan && dailyPlan.available === false) {
    throw new Error(
      (dailyPlan.reason || '当前配置不能发送试卷') +
        '（未发送试卷；可继续离线查看、手工校正与导出已有结果）',
    );
  }
  // Keep user-selected mode separate from the mode actually executed this batch.
  const mode =
    dailyPlan && VALID_GRADE_MODES.includes(dailyPlan.effectiveMode)
      ? dailyPlan.effectiveMode
      : requestedMode;
  const configVersion = executionPlan?.configVersion || '';
  const visionStrategy = dailyPlan?.visionStrategy;
  const threshold =
    mode === 'detail'
      ? 0.98
      : validateDecisionThreshold(decisionPrefs?.threshold);
  const folderSnapshot = String(folderKey ?? '');
  const rulesSnapshot = {
    front: rulesBySide?.front,
    back: rulesBySide?.back,
  };
  const positionsSnapshot = snapshotPositions(positions);

  const currentPage = pages[currentIndex];
  const expectedRecord = batch ? undefined : JSON.stringify(records.get(currentPage?.name) ?? null);
  if (!batch && currentPage && records.has(currentPage.name)) {
    if (!confirm('重评将替换本页结果及人工校正，继续吗？')) {
      return {
        status: 'cancelled',
        gradedCount: 0,
        message: '',
        requestedMode,
        effectiveMode: mode,
        usage: {
          pages: 0,
          detailCalls: 0,
          decisionCalls: 0,
          reviewCalls: 0,
          reviewRequested: 0,
        },
      };
    }
  }

  const targets = selectGradeTargets({ batch, pages, currentIndex, records });
  assertTargetRules(targets, rulesSnapshot);
  if (
    mode !== 'detail' &&
    targets.length &&
    typeof requestDecide !== 'function'
  ) {
    throw new Error('缺少快判接口请求函数');
  }
  const cross = batch && mode === 'smart' && crossReview;
  const plans = cross?.plans ?? {};
  if (cross) {
    for (const side of new Set(targets.map((p) => p.side))) {
      if (plans[side]) checkMapping(plans[side], rulesSnapshot[side], side);
    }
  }
  onStart();

  let gradedCount = 0;
  const usage = {
    pages: 0,
    detailCalls: 0,
    decisionCalls: 0,
    reviewCalls: 0,
    reviewRequested: 0,
  };

  // Stop both producers before releasing a failed job's slot. Already sent
  // requests still own their page and must finish validating and committing.
  let failure;
  const shouldStop = () => Boolean(failure) || isStopRequested();
  function onError(error, page) {
    if (failure) return;
    failure = error || new Error('批阅失败');
    onFailure(failure, page);
  }
  const runLimited = createTaskLimiter(limit, { shouldStop, onError });
  const queue =
    cross && (pendingCount(records) || plans.front || plans.back)
      ? createCrossReview({
          ...cross,
          pages,
          records,
          rules: rulesSnapshot,
          folder: folderSnapshot,
          repository,
          usage,
          concurrency: limit,
          runLimited,
          isStopRequested: shouldStop,
          onError,
          onProgress: cross.onProgress ?? (() => {}),
        })
      : null;

  async function gradePage(p) {
    try {
      const rulesText = rulesSnapshot[p.side];
      const sidePositions = Object.hasOwn(positionsSnapshot, p.side)
        ? positionsSnapshot[p.side]
        : undefined;
      const fixedPositions = Boolean(sidePositions);
      const requestKey = buildKey
        ? buildKey(p, rulesText)
        : buildPageKey(folderSnapshot, p, rulesText);

      // Avoid charging a stale tab. A second check inside the write transaction
      // protects edits made while the model was working.
      if (!batch && repository.loadRecord) {
        assertRecordUnchanged(await repository.loadRecord(requestKey), expectedRecord);
      }
      onPageStart(p);
      const image = await loadImage(p);
      if (shouldStop()) return;
      let nextBlanks;
      if (mode === 'detail') {
        const res = await requestGrade({
          image,
          rulesText,
          fixedPositions,
          ...(visionStrategy ? { visionStrategy } : {}),
          ...(executionPlan
            ? {
                selectedMode: requestedMode,
                ...(configVersion
                  ? { expectedConfigVersion: configVersion }
                  : {}),
              }
            : {}),
        });
        const validated = validatePageBlanksResponse(res?.blanks, rulesText);
        nextBlanks = fixedPositions
          ? applyFixedPositions(validated, sidePositions)
          : validated;
        usage.detailCalls += res?.summary?.detailCalls ?? 1;
      } else {
        const plan = queue && plans[p.side];
        const res = await requestDecide({
          image,
          side: p.side,
          rulesText,
          mode,
          threshold,
          ...(plan ? { deferReview: true } : {}),
        });
        const validated = validatePageBlanksResponse(res?.blanks, rulesText, {
          requireAudit: true,
          deferReview: Boolean(plan),
        });
        nextBlanks = applyFixedPositions(validated, sidePositions);
        if (plan) nextBlanks = markPending(nextBlanks, plan);
        usage.decisionCalls += res?.summary?.decisionCalls ?? 1;
        usage.reviewCalls += res?.summary?.reviewCalls ?? 0;
        usage.reviewRequested += res?.summary?.reviewRequested ?? 0;
      }

      // Keep the v1 array value and key. The first blank carries the page's
      // original pairing through manual edits and cross-review updates.
      if (p.pairing) nextBlanks[0] = { ...nextBlanks[0], pairing: p.pairing };
      // Commit to IndexedDB first; update memory map only after transaction completes.
      const saved = await repository.saveRecord(requestKey, nextBlanks, {
        onlyIfMissing: batch,
        expectedRecord,
      });
      records.set(p.name, Array.isArray(saved) ? saved : nextBlanks);
      gradedCount += 1;
      usage.pages = gradedCount;
      onPageSaved(p, usage);
      if (shouldStop()) return;
      queue?.enqueue(p);
      queue?.pump();
    } catch (error) {
      if (error?.code === 'DAILY_RECORD_CHANGED') {
        if (Array.isArray(error.current)) records.set(p.name, error.current);
        else records.delete(p.name);
      }
      onError(error, p);
      throw error;
    }
  }

  try {
    queue?.pump();
    await runConcurrent(targets, limit, (p) => runLimited(() => gradePage(p)), {
      shouldStop,
    });
  } catch (error) {
    onError(error);
  }
  try {
    await queue?.finish(!shouldStop());
  } catch (error) {
    onError(error);
  }
  if (failure) throw failure;

  const stopped = isStopRequested();
  return {
    status: stopped ? 'paused' : 'completed',
    gradedCount,
    requestedMode,
    effectiveMode: mode,
    message: stopped ? '已暂停，完成页已保存。' : '批阅完成，逐空结果已保存。',
    usage,
  };
}
