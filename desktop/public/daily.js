import {
  dailyScanPages,
  scanSides,
  singleScanSide,
  normalizeScanMode,
} from './scan-order.js';
import { createCropSettings, cropFromScan } from './daily/crop-settings.js';
import { pendingCount, isQueued } from './daily/cross-review.js';
import { setupUsage } from './daily/usage.js';
import { planConflicts } from './daily/conflicts.js';
import { buildReviewLog } from './daily/review-log.js';
import { createWorkspace, dailyProgress, needsTeacher } from './daily/workspace.js';
import { parseRules, verdict, markKind } from './daily-rules.js';
import { accuracyPreview, maskPreview } from './print-mask.js';
import { createDailyRequest } from './shared/http.js';
import { normalizeConcurrency } from './shared/concurrency.js';
import {
  createDailyRepository,
  buildPageKey,
  readDailyPrefs,
  writeDailyPrefs,
  mergeDecisionPrefs,
  normalizeDecisionPrefs,
} from './daily/repository.js';
import {
  runDailyGrade,
  checkDailyService,
  assertTargetRules,
  applyFixedPositions,
  validatePageBlanksResponse,
  DAILY_SIDE_NAMES,
} from './daily/batch.js';
import {
  positionBlanks,
  pageNeedsReview,
  canBuildCurrentPageMask,
  canReusePositionsForPage,
  buildPresetFromBlanks,
  dailyPairingReview,
  requireDailyPairing,
  buildDailyCsvText,
  defaultMaskOrder,
  maskReadiness,
  maskLayoutError,
  planMaskBatch,
  buildDailyMaskPdfBytes,
  buildDailyMaskFilename,
  isValidNormalizedPoint,
  DAILY_CSV_FILENAME,
} from './daily/output.js';
import {
  MODE_LABELS,
  MODE_SWITCH_NOTE,
  NO_POSITION_HINT,
  modeCallHint,
  modeModelLabel,
  modeModelLabelForPlan,
  decisionAvailability,
  planModeAvailability,
  isLocalDecisionModelId,
  scoreSourceLabel,
  transcriptionDisplay,
  blankAuditText,
  scoreSubtotalText,
  pairTotalText,
  buildTrialComparison,
  ruleScalePreviewText,
  isNewMode,
} from './daily/decision-view.js';
import { buildExecutionPlan } from './shared/execution-plan.js';
import { adaptivePageImage } from './daily/adaptive-image.js';
import {
  MAX_PAGE_SIDE,
  TRANSCRIBE_FIRST,
  normalizeVisionStrategy,
  shortStrategyLabel,
  visionStrategyLabel,
} from './daily/vision-strategy.js';

export function createDailyController({
  getElement: $,
  configClient,
  navigate,
  changeFolder,
  setBusy = () => {},
}) {
  const listeners = new AbortController();
  const dimensions = ['width', 'height', 'frontX', 'frontY', 'backX', 'backY'];
  const maskDimensions = () =>
    Object.fromEntries(dimensions.map((id) => [id, $(id).valueAsNumber]));
  const sideName = { front: '正面', back: '背面' };
  const activeSides = () => scanSides($('first').value, $('batchSide').value);
  let savedScanMode = 'front';
  let preferredMaskOrder;
  let folder = '',
    files = [],
    pages = [],
    index = 0,
    busy = false,
    stop = false,
    placing = '';
  let records = new Map();
  let reviewCursor;
  const reviewFields = new Map();
  let confirmedPairing = '';
  const pairingReview = () => dailyPairingReview(pages, records, confirmedPairing);
  let positions = {};
  let providerInfo = null;
  let trialPreview = null;
  let penCapArmed = false;
  let penCapClicked = false;
  const repository = createDailyRepository();
  const crops = createCropSettings({
    $,
    save: savePrefs,
    notice,
    refresh: render,
    preview: (side, id, crop) =>
      locked(async () => {
        const p =
          pages[index]?.side === side
            ? pages[index]
            : pages.find((q) => q.side === side);
        if (!p) throw new Error('当前目录没有对应面次的扫描图');
        $('cropPreview').src = await cropFromScan(imageUrl(p), p, crop);
        $('cropTitle').textContent =
          p.name + ' · ' + sideName[side] + '第 ' + id + ' 空（本地预览）';
        $('cropDialog').showModal();
      }).catch((e) => notice(e.message, true)),
  });

  function askConfirm(message) {
    return typeof globalThis.confirm === 'function'
      ? globalThis.confirm(message)
      : true;
  }

  function currentMode() {
    return ['detail', 'fast', 'smart'].includes($('decisionMode').value)
      ? $('decisionMode').value
      : 'detail';
  }

  const conflictPolicy = () =>
    $('conflictPolicy').value === 'review' ? 'review' : 'human';
  const conflictPlan = () =>
    planConflicts(pages, records, (side) => $(side).value, pageKey);
  function currentDecisionPrefs() {
    return normalizeDecisionPrefs({
      mode: currentMode(),
      threshold: Number($('decisionThreshold').value),
    });
  }

  const currentVisionStrategy = () =>
    normalizeVisionStrategy($('visionStrategy')?.value);

  function currentExecutionPlan() {
    const cfg = configClient.get() || {};
    const provider = cfg.provider || providerInfo || {};
    return buildExecutionPlan(
      { provider, grading: cfg.grading || {} },
      {
        selectedDailyMode: currentMode(),
        visionStrategy: currentVisionStrategy(),
      },
    );
  }

  function scorePendingTotal(rec) {
    let n = 0;
    for (const bs of rec.values()) for (const b of bs) if (needsTeacher(b)) n++;
    return n;
  }

  function batchSettledForRedPen() {
    return (
      pages.length > 0 &&
      records.size === pages.length &&
      pendingCount(records) === 0 &&
      scorePendingTotal(records) === 0 &&
      !pairingReview().blocked
    );
  }

  // Capture folder, page identity and current rules text synchronously at the start of the read/write.
  function pageKey(p) {
    return buildPageKey(folder, p, $(p.side).value);
  }
  const workspace = createWorkspace({
    $,
    bind,
    navigate,
    refresh: render,
    cancelPlacement: () => {
      placing = '';
    },
  });
  function notice(message, error = false) {
    if (!$('batchSettings').hidden) {
      $('configNote').textContent = message;
      $('configNote').classList.toggle('error', error);
    }
    $('notice').textContent = message;
    $('notice').classList.toggle('error', error);
  }
  const request = createDailyRequest();
  function meteredRequest(purpose) {
    const run = crypto.randomUUID();
    return createDailyRequest({
      fetchImpl: (url, init) => {
        const headers = new Headers(init.headers);
        headers.set('X-Daily-Run', run);
        headers.set('X-Daily-Purpose', purpose);
        return fetch(url, { ...init, headers });
      },
    });
  }
  setupUsage({ $, bind, request, download, getRecords: () => records });
  function bind(id, event, fn) {
    $(id).addEventListener(
      event,
      () =>
        Promise.resolve()
          .then(fn)
          .catch((e) => notice(e.message, true)),
      { signal: listeners.signal },
    );
  }
  async function locked(fn) {
    if (busy) return;
    busy = true;
    setBusy(true);
    stop = false;
    placing = '';
    try {
      render();
      await fn();
    } finally {
      busy = false;
      setBusy(false);
      render();
      if (deferredSync) {
        const sync = deferredSync;
        deferredSync = null;
        await sync();
      }
    }
  }
  function clearTrialPreview() {
    trialPreview = null;
  }
  function savePrefs({ rememberMode = false } = {}) {
    const folderSnapshot = folder;
    if (!folderSnapshot) return;
    const settings = Object.fromEntries(
      ['front', 'back', ...dimensions].map((id) => [id, $(id).value]),
    );
    const dp = currentDecisionPrefs();
    writeDailyPrefs(
      folderSnapshot,
      mergeDecisionPrefs(
        {
          ...readDailyPrefs(folderSnapshot),
          ...settings,
          positions,
          cropTemplates: crops.prefs,
          visionStrategy: currentVisionStrategy(),
          conflictPolicy: conflictPolicy(),
          batchSide: $('batchSide').value,
          batchConcurrency: normalizeConcurrency($('batchConcurrency').value),
          maskOrder: preferredMaskOrder,
          ...(rememberMode ? { scanMode: savedScanMode } : {}),
        },
        dp,
      ),
    );
  }
  async function reloadResults() {
    confirmedPairing = '';
    $('allowPending').checked = false;
    const folderSnapshot = folder;
    const rulesSnapshot = { front: $('front').value, back: $('back').value };
    pages = dailyScanPages(files, $('first').value, $('batchSide').value);
    index = Math.max(0, Math.min(index, pages.length - 1));
    records.clear();
    const entries = await Promise.all(
      pages.map(async (p) => {
        const requestKey = buildPageKey(
          folderSnapshot,
          p,
          rulesSnapshot[p.side],
        );
        return [p.name, await repository.loadRecord(requestKey)];
      }),
    );
    records = new Map(entries.filter(([, v]) => v));
  }
  async function selectFolder(listing, firstSide) {
    const missing = listing.missing;
    clearTrialPreview();
    folder = listing.displayPath || '';
    files = missing ? [] : listing.files || [];
    index = 0;
    $('path').value = folder;
    $('usageInfo').textContent = '';
    const prefs = readDailyPrefs(folder);
    crops.restore(prefs.cropTemplates);
    $('conflictPolicy').value =
      prefs.conflictPolicy === 'review' ? 'review' : 'human';
    positions =
      prefs.positions && typeof prefs.positions === 'object'
        ? prefs.positions
        : {};
    for (const id of ['front', 'back', ...dimensions])
      $(id).value = prefs[id] ?? $(id).defaultValue ?? '';
    const dp = normalizeDecisionPrefs(prefs.decisionPrefs);
    $('decisionMode').value = dp.mode;
    if ($('visionStrategy')) {
      $('visionStrategy').value = normalizeVisionStrategy(prefs.visionStrategy);
    }
    $('decisionThreshold').value = String(dp.threshold);
    $('batchConcurrency').value = String(
      normalizeConcurrency(
        prefs.batchConcurrency ?? configClient.get()?.grading?.concurrency,
      ),
    );
    // The template editor shares a global scanner default. A directory with
    // an explicit layout must retain its own page pairing on return.
    savedScanMode =
      prefs.scanMode === normalizeScanMode(prefs.scanMode)
        ? prefs.scanMode
        : normalizeScanMode(firstSide);
    $('first').value = savedScanMode;
    $('batchSide').value = ['front', 'back'].includes(prefs.batchSide)
      ? prefs.batchSide
      : 'both';
    $('maskSide').value = 'both';
    preferredMaskOrder = ['forward', 'reverse'].includes(prefs.maskOrder)
      ? prefs.maskOrder
      : undefined;
    await reloadResults();
    if (missing)
      return notice(listing.error || '扫描目录不可用，请重新选择。', true);
    notice(
      singleScanSide(savedScanMode) && pages.length
        ? '单面批阅，每张扫描图独立计分。请核对评分表和扫描方向。'
        : activeSides().length === 1 && files.length
          ? scopeMessage()
          : pages.length % 2
            ? '末份只有一张扫描图，已保留为单页。请核对是否漏扫。'
            : pages.length
              ? '请核对首张面次、逐空评分表和原图，再开始批阅。'
              : '请选择有扫描图片的文件夹。',
    );
  }
  function imageUrl(p) {
    const query = new URLSearchParams({
      name: p.name,
      folder,
      mtime: String(p.mtimeMs),
    });
    return '/api/folder/image?' + query;
  }
  async function modelImage(p, visionStrategy) {
    const response = await fetch(imageUrl(p));
    if (!response.ok) throw new Error((await response.json()).error);
    const canvas = document.createElement('canvas');
    const bitmap = await createImageBitmap(await response.blob());
    try {
      const scale = Math.min(
        1,
        MAX_PAGE_SIDE / Math.max(bitmap.width, bitmap.height),
      );
      canvas.width = Math.round(bitmap.width * scale);
      canvas.height = Math.round(bitmap.height * scale);
      const ctx = canvas.getContext('2d');
      if (visionStrategy) {
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
      }
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    } finally {
      bitmap.close();
    }
    try {
      if (visionStrategy) return await adaptivePageImage(canvas);
      return canvas.toDataURL('image/jpeg', 0.92);
    } finally {
      canvas.width = canvas.height = 0;
    }
  }
  function el(tag, text, cls) {
    const n = document.createElement(tag);
    if (text !== undefined) n.textContent = text;
    if (cls) n.className = cls;
    return n;
  }
  async function changeBlank(id, patch) {
    const page = pages[index];
    if (!page) return;
    const keySnapshot = pageKey(page);
    const baseBlanks = records.get(page.name);
    if (!Array.isArray(baseBlanks))
      throw new Error('本页尚未批阅，无法人工校正');
    const isScoreEdit = Object.hasOwn(patch, 'score');
    const pendingBefore = isScoreEdit
      ? pendingCount(records) + scorePendingTotal(records)
      : 0;
    const update = (current) =>
      current.map((b) => {
        if (b.id !== id) return b;
        if (isScoreEdit) {
          if (isQueued(b)) {
            const { pendingReview, ...rest } = b;
            return {
              ...rest,
              score: patch.score,
              manual: true,
              scoreEdited: true,
              reason: '教师已接管此空',
              audit: { ...b.audit, route: 'human', reasonCode: 'manual' },
            };
          }
          return { ...b, score: patch.score, manual: true, scoreEdited: true };
        }
        return {
          ...b,
          ...patch,
          manual: true,
          moved: b.moved || patch.x !== undefined,
        };
      });
    const [updated] = await repository.updateRecords([
      { key: keySnapshot, update },
    ]);
    records.set(page.name, updated);
    if (
      isScoreEdit &&
      pendingBefore > 0 &&
      patch.score !== null &&
      batchSettledForRedPen()
    ) {
      penCapArmed = true;
      penCapClicked = false;
    }
    notice('已保存人工校正。');
  }
  function positionedBlanks(page) {
    return positionBlanks(records.get(page.name), positions[page.side]);
  }
  function currentRuleIds(side) {
    try {
      return parseRules($(side).value).map((r) => r.id);
    } catch {
      return [];
    }
  }
  function editTag(b) {
    if (b.scoreEdited === true) return '（已改分）';
    if (b.moved) return '（位置已调）';
    if (b.manual) return '（已校正）';
    return '';
  }

  function renderBlanks(p, blanks) {
    const list = $('results'),
      markers = $('markers');
    if (reviewCursor?.page !== p) reviewCursor = null;
    reviewFields.clear();
    $('scan').onload = null;
    list.replaceChildren();
    markers.replaceChildren();
    $('sheet').style.cursor = placing ? 'crosshair' : '';
    if (p && !blanks && positions[p.side]) {
      for (const [id, point] of Object.entries(positions[p.side])) {
        if (!isValidNormalizedPoint(point)) continue;
        const mark = el('span', '＋', 'mark');
        mark.style.left = 100 * point[0] + '%';
        mark.style.top = 100 * point[1] + '%';
        mark.title = id;
        markers.append(mark);
      }
      list.append(el('p', '原图中的加号表示预设套印位置。批阅后可逐空调整。'));
    }
    for (const b of blanks || []) {
      const row = el('div', undefined, 'blank'),
        head = el('header');
      row.dataset.id = String(b.id);
      const status = verdict(b.score, b.max);
      if (b.score === null || !isValidNormalizedPoint([b.x, b.y]))
        row.classList.add('attention');
      if (needsTeacher(b)) row.classList.add('score-pending');
      row.hidden = workspace.pendingOnly && !needsTeacher(b);
      head.append(
        el('strong', b.id),
        el('span', isQueued(b) ? '复核中' : status, 'verdict ' + markKind(b)),
      );
      const label = el('label', undefined, 'points');
      const input = el('input');
      input.type = 'number';
      input.setAttribute('aria-label', '第 ' + b.id + ' 空分数');
      input.min = '0';
      input.max = b.max;
      input.step = 'any';
      input.placeholder = '待核';
      input.value = b.score ?? '';
      input.disabled = busy;
      const saveScore = async (advance) => {
        if (busy || pages[index] !== p) return;
        try {
          const score = input.value === '' ? null : Number(input.value);
          if (
            input.validity?.badInput ||
            (score !== null && (!Number.isFinite(score) || score < 0 || score > b.max))
          ) {
            if (!advance) input.value = b.score ?? '';
            throw new Error('分数超出范围');
          }
          await locked(() => changeBlank(b.id, { score }));
          if (advance && pages[index] === p) jumpToReview();
        } catch (e) {
          notice(e.message, true);
        }
      };
      input.onchange = () => saveScore(false);
      if (needsTeacher(b)) {
        reviewFields.set(b.id, { input, row, blank: b });
        input.title = '按 Enter 保存并跳到下一处待核';
        input.onfocus = () => { reviewCursor = { page: p, id: b.id }; };
        input.onkeydown = (event) => {
          if (event.key !== 'Enter' || event.isComposing || input.value === '') return;
          event.preventDefault();
          reviewCursor = { page: p, id: b.id };
          return saveScore(true);
        };
      }
      label.append(input, document.createTextNode(' / ' + b.max));
      const move = el('button', b.x === null ? '设置位置' : '调整位置');
      move.disabled = busy;
      move.onclick = () => {
        placing = b.id;
        $('sheet').style.cursor = 'crosshair';
        notice('请在原图上点击 ' + b.id + ' 的勾叉落笔位置。');
      };
      move.hidden = !workspace.marking;
      head.append(label, move);
      const evidence = el('details');
      evidence.open = needsTeacher(b);
      evidence.append(
        el('summary', scoreSourceLabel(b) + editTag(b) + ' · 判分依据'),
      );
      row.append(head, evidence);
      if (b.audit) {
        const auditLine = blankAuditText(b);
        if (auditLine) evidence.append(el('div', auditLine, 'audit-line'));
      }
      evidence.append(
        el('div', '作答：' + transcriptionDisplay(b) + ' · ' + b.reason),
        el('small', '参考：' + b.answer),
      );
      list.append(row);
      if (isValidNormalizedPoint([b.x, b.y])) {
        const kind = markKind(b);
        const mark = el('span', kind === 'review' ? '?' : undefined, 'mark');
        if (kind !== 'review') {
          const preview = maskPreview(kind, $('width').valueAsNumber);
          mark.style.width = preview.width;
          mark.innerHTML = preview.svg;
        }
        mark.style.left = 100 * b.x + '%';
        mark.style.top = 100 * b.y + '%';
        mark.title = b.id;
        markers.append(mark);
      }
    }
    const rate = accuracyPreview(
      blanks,
      $('width').valueAsNumber,
      $('height').valueAsNumber,
    );
    if (rate) {
      const preview = el('span', undefined, 'mask-accuracy');
      preview.innerHTML = rate;
      markers.append(preview);
    }
  }
  function el0(id) {
    return typeof $ === 'function' ? $(id) : null;
  }
  function needsReview(p) {
    return pageNeedsReview(p, records, positions);
  }
  function usageText(u, visionStrategy) {
    if (!u) return '';
    if (visionStrategy && u.detailCalls)
      return (
        shortStrategyLabel(visionStrategy) +
        ' · ' +
        u.pages +
        ' 页 · ' +
        u.detailCalls +
        ' 次请求'
      );
    if (u.decisionCalls || u.reviewCalls) {
      return (
        '快判调用 ' +
        (u.decisionCalls || 0) +
        ' 次 · 复核调用 ' +
        (u.reviewCalls || 0) +
        ' 次' +
        (u.reviewRequested ? '（送复核 ' + u.reviewRequested + ' 空）' : '')
      );
    }
    return u.detailCalls ? '精细复核调用 ' + u.detailCalls + ' 次' : '';
  }
  function renderTrialPreview() {
    const panel = $('tryPanel');
    const visible =
      Boolean(trialPreview) &&
      Boolean(pages[index]) &&
      trialPreview.pageName === pages[index].name;
    panel.hidden = !visible;
    if (!visible) return;
    $('trySummary').textContent = trialPreview.visionStrategy
      ? visionStrategyLabel(trialPreview.visionStrategy) +
        ' · 试判 1 次 · 未保存、不计入进度'
      : trialPreview.detailOnly
        ? MODE_LABELS[trialPreview.mode] +
          '（单模型精细试判）· 未保存、不计入进度 · 每页 1 次精细请求'
        : MODE_LABELS[trialPreview.mode] +
          '模式试判 · 阈值 ' +
          trialPreview.threshold +
          '（未保存、不计入进度） · ' +
          (trialPreview.summary
            ? `快判 ${trialPreview.summary.decisionCalls} 次，复核 ${trialPreview.summary.reviewCalls} 次`
            : '');
    const rows = trialPreview.rows.map((r) => {
      const box = el('div', undefined, 'try-row');
      box.dataset.id = String(r.id);
      box.append(
        el(
          'strong',
          r.id +
            ' · 原成绩 ' +
            r.savedText +
            ' / ' +
            r.max +
            ' · 试判 ' +
            r.trialText +
            ' / ' +
            r.max,
        ),
        el('div', r.auditText || '精细/参考结果'),
        el('div', '试判作答：' + r.transcriptionText + ' · ' + r.reason),
      );
      return box;
    });
    $('tryResults').replaceChildren(...rows);
  }
  function renderScalePreview(mode) {
    const node = $('scalePreview');
    if (!isNewMode(mode)) {
      node.textContent = '';
      return;
    }
    const parts = [];
    for (const s of activeSides()) {
      if (!$(s).value.trim()) continue;
      try {
        parts.push(sideName[s] + '：' + ruleScalePreviewText($(s).value));
      } catch (e) {
        parts.push(sideName[s] + '：' + e.message);
      }
    }
    node.textContent = parts.join(' ｜ ');
  }
  function scopeMessage() {
    const side = activeSides()[0];
    const missing = files.length % 2 && $('first').value !== side;
    return (
      '只批' +
      sideName[side] +
      '，保留原卷序号，共 ' +
      pages.length +
      ' 页。' +
      (missing ? '末份缺少该面，已跳过。' : '')
    );
  }
  function maskOptions() {
    return {
      maskSide: $('maskSide').value,
      maskOrder: $('maskOrder').value,
      allowPending: $('allowPending').checked === true,
    };
  }
  function renderMaskSettings(sides, pairing = pairingReview()) {
    const sideControl = $('maskSide');
    if (sides.length === 1) sideControl.value = sides[0];
    else if (sideControl.disabled) sideControl.value = 'both';
    sideControl.disabled = sides.length === 1;
    $('maskOrder').value =
      preferredMaskOrder ?? defaultMaskOrder($('first').value);
    const { maskSide, maskOrder } = maskOptions();
    const { selected, error } = planMaskBatch(pages, maskSide, maskOrder);
    const allow = $('allowPending').checked === true;
    $('allowPending').disabled = busy;
    const {
      blockedPages: remaining,
      pending,
      invalid,
      missing: ungraded,
    } = maskReadiness(selected, records, positions, allow);
    const label = maskSide === 'both' ? '整批' : sideName[maskSide];
    const maskState = $('dailyMaskState');
    const layoutError = pairing.blocked || error || remaining
      ? ''
      : maskLayoutError(selected, records, positions, maskDimensions(), allow);
    const blocked = pairing.blocked || Boolean(error || layoutError) || remaining > 0;
    const reason = pairing.blocked ? '待核对配对'
      : error ? '待检查页序'
      : ungraded ? '待批阅'
      : pending && !allow ? '待核分'
      : invalid ? '待定位'
      : '待检查位置或纸张';
    maskState.textContent = label + '套印' + (
      blocked ? ' · ' + reason
      : busy ? ' · 正在更新'
      : pending ? ' · 将跳过 ' + pending + ' 空'
      : '可用'
    );
    maskState.classList.toggle('is-ready', !busy && !blocked && !pending);
    const describe = (p) => p.name + '（' + sideName[p.side] + '）';
    const summary = $('maskSummary');
    summary.classList.toggle('error', pairing.blocked || Boolean((error || layoutError) && pages.length));
    summary.textContent =
      (pairing.blocked && pairing.summary + '，请回到逐空批阅核对配对。') ||
      error ||
      layoutError ||
      [
        label + ' ' + selected.length + ' 页',
        '首张 ' + describe(selected[0]),
        selected.length > 1 && '末张 ' + describe(selected.at(-1)),
        remaining && remaining + ' 页未评或待核',
        ungraded && ungraded + ' 页未评',
        pending && (allow ? '将跳过 ' : '') + pending + ' 个待核空',
        invalid && invalid + ' 处待定位',
      ]
        .filter(Boolean)
        .join(' · ');
    maskState.title = summary.textContent;
    const missing =
      !singleScanSide($('first').value) &&
      files.length % 2 &&
      maskSide !== 'both' &&
      maskSide !== $('first').value;
    $('maskHelp').textContent =
      (missing ? '末份缺少该面，装纸时请取出这份试卷。' : '') +
      (maskSide === 'both'
        ? '双面打印时请核对翻转方向。分两次打印时，先选「只印正面」，翻面装纸后选「只印背面」。'
        : '请在打印机中选择单面打印。翻面装纸后，按最先进纸的原卷核对首张，必要时切换顺序。');
    $('download').textContent = '下载' + label + ' PDF 蒙版';
    $('print').textContent = '打印' + label + '蒙版';
    $('download').disabled = $('print').disabled = busy || blocked;
  }
  function render() {
    providerInfo = configClient.get()?.provider || providerInfo;
    const sides = activeSides();
    const single = singleScanSide($('first').value);
    $('scopeGroup').hidden = Boolean(single);
    const scanHint = single
      ? '每张图一份，使用' + sideName[single] + '评分表'
      : sides.length === 1
        ? '仅处理所选面，原配对顺序不变'
        : '';
    $('scanHint').textContent = scanHint;
    $('scanHint').hidden = !scanHint;
    for (const s of ['front', 'back']) {
      for (const suffix of [
        'RulesGroup',
        'TemplateGroup',
        'OffsetX',
        'OffsetY',
      ]) {
        $(s + suffix).hidden = !sides.includes(s);
      }
    }
    const p = pages[index],
      blanks = p && positionedBlanks(p);
    const mode = currentMode();
    const plan = currentExecutionPlan();
    const avail = planModeAvailability(providerInfo || {}, mode, plan);
    const effectiveMode = plan.daily.effectiveMode || mode;
    const pairing = pairingReview();
    const progress = dailyProgress(pages, records, positions, pairing);
    if (!progress.teacherBlanks) reviewCursor = null;
    $('showUsage').disabled = !folder;

    $('review').disabled = busy || !progress.reviewPages;
    $('review').textContent = '套印待核 ' + progress.reviewPages + ' 页 →';

    $('dailyPairingStatus').hidden = !pairing.issues.length;
    $('dailyPairingStatus').textContent = pairing.blocked
      ? pairing.summary + '，整卷汇总和批量输出已暂停'
      : pairing.issues.length ? '已确认本次配对' : '';
    $('dailyPairingStatus').classList.toggle('error', pairing.blocked);
    $('confirmDailyPairing').hidden = !pairing.blocked;
    $('confirmDailyPairing').disabled = busy;
    $('csv').disabled = busy || pairing.blocked || !records.size;
    $('reviewLog').hidden = !pages.some((p) =>
      records.get(p.name)?.some((b) => b.audit?.crossPaper),
    );
    $('reviewLog').disabled = busy || pairing.blocked;
    $('proof').disabled =
      busy ||
      !canBuildCurrentPageMask(
        pages,
        index,
        records,
        positions,
        maskDimensions(),
        $('allowPending').checked === true,
      );
    renderMaskSettings(sides, pairing);
    $('setup').disabled = busy;
    $('printing').disabled = busy;
    const aiAllowed = Boolean(plan.daily.available);
    $('pages').disabled = busy || !p;
    for (const id of ['one', 'batch']) {
      $(id).disabled = busy || !p || !aiAllowed;
    }
    const queued = progress.queuedBlanks;
    const crossActive =
      effectiveMode === 'smart' && Boolean(plan.daily.crossPaperReview);
    const canResume = crossActive && queued > 0;
    $('batch').disabled ||= records.size === pages.length && !canResume;
    $('batch').textContent = canResume ? '继续批阅及复核' : '连续批阅未评页';
    crops.render(mode === 'smart');
    $('cropPanel').hidden = !crossActive;
    $('showCross').hidden = !crossActive;
    $('showCross').disabled = busy;
    const crossSides = crossActive ? crops.summary(sides) : '';
    const legacyQueueShown = queued > 0 && !crossActive;
    if ($('legacyQueueActions')) {
      $('legacyQueueActions').hidden = !legacyQueueShown;
      if (el0('resumeCrossConfig')) $('resumeCrossConfig').disabled = busy;
      if (el0('pendingToHuman')) $('pendingToHuman').disabled = busy;
    }
    $('queueStatus').hidden = !queued && !crossSides;
    $('queueStatus').textContent = [
      crossSides && crossSides + ' · 跨卷复核，每组最多 10 份',
      queued &&
        (legacyQueueShown
          ? '切换前遗留等待复核 ' +
            queued +
            ' 空（' + progress.queuedPages + ' 页，未发送给当前新供应商，未计入已评页）'
          : '等待复核 ' + queued + ' 空（' + progress.queuedPages + ' 页）'),
    ]
      .filter(Boolean)
      .join(' · ');
    $('prev').disabled = busy || index <= 0;
    $('next').disabled = busy || index >= pages.length - 1;
    $('one').textContent = blanks ? '重评本页' : '批阅本页';
    const visionStrategy = plan.daily.visionStrategy;
    const adaptive = Boolean(visionStrategy);
    $('decisionMode').disabled = busy || adaptive;
    $('batchConcurrency').disabled = busy;
    if ($('visionStrategy')) {
      $('decisionModeLabel').hidden = adaptive;
      $('decisionConflicts').hidden = adaptive;
      $('visionStrategyLabel').hidden = !adaptive;
      $('visionStrategy').disabled = busy || !adaptive;
      $('visionStrategyHint').hidden = !adaptive;
      $('visionStrategyHint').textContent = adaptive
        ? '按页面字迹和留白自动分区，同页图片一起判分。' +
          (visionStrategy === TRANSCRIBE_FIRST
            ? '先照录原笔迹，再对照评分表，可能用时更长。'
            : '直接对照评分表批阅。') +
          '此选择保存在当前扫描目录的设置中。'
        : '';
    }
    const thresholdApplicable = Boolean(plan.daily.thresholdApplicable);
    $('decisionThreshold').disabled = busy || !thresholdApplicable;
    if ($('thresholdReason')) {
      $('thresholdReason').hidden = thresholdApplicable || adaptive;
      $('thresholdReason').textContent = thresholdApplicable
        ? ''
        : '当前模式不使用快判阈值';
    }
    const conflictApplicable = Boolean(plan.daily.conflictPolicyApplicable);
    $('conflictPolicy').disabled = busy || !conflictApplicable;
    if ($('conflictPolicyReason')) {
      $('conflictPolicyReason').hidden = conflictApplicable || adaptive;
      $('conflictPolicyReason').textContent = conflictApplicable
        ? ''
        : '当前模式不使用分数冲突设置';
    }
    let open = 0;
    try {
      open = conflictPlan().count;
    } catch {
      /* incomplete scoring rules */
    }
    $('applyConflicts').disabled =
      busy || !open || conflictPolicy() === 'human' || !conflictApplicable;
    $('applyConflicts').textContent = '对已有 ' + open + ' 个冲突采用复核分';
    const canTrial = Boolean(aiAllowed && plan.daily.canTrial);
    $('tryDecision').disabled = busy || !p || !canTrial;
    $('modelInfo').textContent =
      (modeModelLabelForPlan(mode, providerInfo || {}, plan) ||
        '请设置视觉模型') +
      ' · ' +
      (adaptive
        ? '默认低档推理 · 每页 1 次'
        : crossSides
          ? '智能连批 · 同题合并复核'
          : effectiveMode !== mode
            ? '实际执行：单模型精细（每页 1 次）'
            : effectiveMode === 'detail'
              ? '每页一次精细'
              : modeCallHint(effectiveMode));
    $('modeSwitchNote').textContent = MODE_SWITCH_NOTE;
    let bannerText = '';
    if ($('singleModelBanner')) {
      bannerText = plan.daily.notice || '';
      $('singleModelBanner').hidden = !bannerText;
      $('singleModelBanner').textContent = bannerText;
    }
    const modeHint = !aiAllowed
      ? plan.daily.notice && plan.daily.notice !== bannerText
        ? plan.daily.notice
        : plan.daily.reason || avail.reason || ''
      : effectiveMode !== mode
        ? plan.daily.notice
          ? plan.daily.notice === bannerText
            ? ''
            : plan.daily.notice
          : `所选${MODE_LABELS[mode]}，本批按精细执行（每页 1 次）。`
        : '';
    $('modeHint').textContent = modeHint;
    $('modeHint').hidden = !modeHint;
    $('settingsLink').hidden = aiAllowed && !plan.daily.notice;
    renderScalePreview(effectiveMode);

    $('reusePositions').disabled =
      busy ||
      !p ||
      !records.has(p.name) ||
      !canReusePositionsForPage(positionedBlanks(p), currentRuleIds(p.side));
    $('clearPositions').disabled =
      busy || !p || !Object.hasOwn(positions, p.side) || !positions[p.side];
    $('positionHint').textContent = !p
      ? ''
      : !positions[p.side]
        ? NO_POSITION_HINT
        : blanks && blanks.some((b) => !isValidNormalizedPoint([b.x, b.y]))
          ? '部分空缺少有效落笔位置，可手动设置或复用完整预设。'
          : '已设置' + sideName[p.side] + '落笔位置';

    $('progress').textContent =
      '已评 ' +
      progress.graded +
      ' / ' +
      pages.length +
      ' 页 · ' +
      (pages.at(-1)?.paperNumber || 0) +
      ' 份';
    $('pages').replaceChildren(
      ...pages.map(
        (q, viewIndex) =>
          new Option(
            q.pageNumber +
              ' · 第 ' +
              q.paperNumber +
              ' 份' +
              sideName[q.side] +
              ' · ' +
              q.name + ' · ' + (progress.labels.get(q) || '未评'),
            viewIndex,
          ),
      ),
    );
    $('pages').value = String(index);
    $('scan').hidden = !p;
    if (p && $('scan').getAttribute('src') !== imageUrl(p))
      $('scan').src = imageUrl(p);
    $('score').textContent = blanks
      ? (single ? '本卷 ' : '本页 ') + scoreSubtotalText(blanks)
      : '逐空结果';
    if (
      p &&
      pages.filter((q) => q.paperNumber === p.paperNumber).length === 2
    ) {
      const pairPages = pages.filter((q) => q.paperNumber === p.paperNumber);
      $('score').textContent += pairing.blocked && pairing.affected.has(p.paperNumber)
        ? ' · 配对待核'
        : ' · 整卷 ' + pairTotalText(pairPages.map((q) => positionedBlanks(q)));
    }
    renderTrialPreview();
    let ready = false;
    try {
      $('ruleCount').textContent = sides
        .map((s) => sideName[s] + ' ' + parseRules($(s).value).length + ' 空')
        .join(' · ');
      ready = sides.every((s) => $(s).value.trim());
    } catch (e) {
      $('ruleCount').textContent = e.message;
    }
    workspace.update({
      folder,
      page: p,
      blanks,
      mode,
      busy,
      progress,
      pages,
      ready,
      threshold: currentDecisionPrefs().threshold,
      trial: !$('tryPanel').hidden,
      canTrial,
      thresholdVisible: thresholdApplicable,
      visionStrategy,
    });
    const settled = pages.length > 0 && progress.settled === pages.length;
    if (!settled) {
      penCapArmed = false;
      penCapClicked = false;
    }
    if (el0('redPenCapEgg')) {
      $('redPenCapEgg').hidden = !penCapArmed || busy;
      $('redPenCapEgg').disabled = !settled || busy;
      $('redPenCapEgg').classList?.toggle?.('is-capped', penCapClicked);
      $('redPenCapEgg').setAttribute?.('aria-pressed', String(penCapClicked));
    }
    if (el0('redPenOffDutyNote')) {
      $('redPenOffDutyNote').hidden =
        !penCapClicked || !settled;
      $('redPenOffDutyNote').textContent = '这次，轮到老师交卷了。';
    }
    renderBlanks(p, blanks);
  }
  async function grade(batch) {
    if (!batch && !pages[index]) return;
    const mode = currentMode();
    const plan = currentExecutionPlan();
    if (!plan.daily.available) {
      notice(
        (plan.daily.reason || plan.daily.notice || '当前配置不能发送试卷') +
          '（未发送试卷；可继续离线查看、手工校正与导出已有结果）',
        true,
      );
      return;
    }
    penCapArmed = false;
    penCapClicked = false;
    const concurrency = normalizeConcurrency($('batchConcurrency').value);
    const activePages = new Set();
    let lastSavedIndex = -1;
    let failedPage;
    let draining = false;
    function showActivePages() {
      if (stop || draining || !activePages.size) return;
      const [p] = activePages;
      notice(
        activePages.size > 1
          ? `正在并行批阅 ${activePages.size} 页 · ${p.name} 等`
          : '正在批阅 ' + p.name + ' · ' + DAILY_SIDE_NAMES[p.side],
      );
    }
    try {
      const policy = conflictPolicy();
      const effectiveMode = plan.daily.effectiveMode;
      const submit = meteredRequest(
        batch ? 'batch' : records.has(pages[index].name) ? 'regrade' : 'page',
      );
      const crossReview =
        batch && effectiveMode === 'smart' && plan.daily.crossPaperReview
          ? {
              conflictPolicy: policy,
              plans: crops.plans(pages.filter((p) => !records.has(p.name))),
              loadCrop: (p, crop) => cropFromScan(imageUrl(p), p, crop),
              requestReview: (payload) =>
                submit('/api/daily/review-crops', {
                  ...payload,
                  ...(plan.configVersion
                    ? { expectedConfigVersion: plan.configVersion }
                    : {}),
                }),
              onProgress: (usage, side, id, count) => {
                $('usageInfo').textContent = usageText(usage);
                render();
                if (side && !stop && !draining)
                  notice(
                    '正在跨卷复核 ' +
                      sideName[side] +
                      '第 ' +
                      id +
                      ' 空 · ' +
                      count +
                      ' 份',
                  );
              },
            }
          : undefined;
      if (
        crossReview &&
        (pendingCount(records) || Object.keys(crossReview.plans).length)
      ) {
        await checkDailyService(request);
      }
      const result = await runDailyGrade({
        crossReview,
        batch,
        concurrency,
        pages,
        currentIndex: index,
        records,
        folderKey: folder,
        rulesBySide: { front: $('front').value, back: $('back').value },
        positions,
        decisionPrefs: currentDecisionPrefs(),
        executionPlan: plan,
        repository,
        loadImage: (p) => modelImage(p, plan.daily.visionStrategy),
        requestGrade: (payload) => submit('/api/daily/grade', payload),
        requestDecide: (payload) =>
          submit('/api/daily/decide', {
            ...payload,
            conflictPolicy: policy,
            ...(plan.configVersion
              ? { expectedConfigVersion: plan.configVersion }
              : {}),
          }),
        confirm: (message) => askConfirm(message),
        onStart: () => {
          $('stop').disabled = !batch;
          $('usageInfo').textContent = '';
        },
        onPageStart: (p) => {
          activePages.add(p);
          showActivePages();
        },
        onPageSaved: (p, usage) => {
          activePages.delete(p);
          // Show committed results and keep the preview moving in scan order
          // even when a slower page finishes after a later one.
          lastSavedIndex = Math.max(lastSavedIndex, pages.indexOf(p));
          index = lastSavedIndex;
          $('usageInfo').textContent = usageText(
            usage,
            plan.daily.visionStrategy,
          );
          render();
          showActivePages();
        },
        onFailure: (error, p) => {
          draining = true;
          failedPage = p;
          notice(error.message + '，正在等待已发出的请求保存。', true);
        },
        isStopRequested: () => stop,
      });
      if (result.usage)
        $('usageInfo').textContent = usageText(
          result.usage,
          plan.daily.visionStrategy,
        );
      if (result.message) {
        notice(
          plan.daily.visionStrategy && result.effectiveMode === 'detail'
            ? result.message +
                '（' +
                shortStrategyLabel(plan.daily.visionStrategy) +
                '，每页 1 次）'
            : result.message,
        );
      }
    } catch (err) {
      if (failedPage) index = pages.indexOf(failedPage);
      if (err.code === 'DAILY_RECORD_CHANGED') {
        clearTrialPreview();
        notice(err.message, true);
        return;
      }
      notice(
        (failedPage ? failedPage.name + ' · ' : '') +
          err.message +
          '（已保存进度保留，未自动更换供应商或判 0 分；可点击「连续批阅未评页」重试失败单元）',
        true,
      );
    } finally {
      $('stop').disabled = true;
    }
  }
  async function runTrial() {
    const p = pages[index];
    if (!p) throw new Error('请先打开扫描目录并选择页面');
    const mode = currentMode();
    const plan = currentExecutionPlan();
    const effectiveMode = plan.daily.effectiveMode;
    if (!plan.daily.available || !plan.daily.canTrial) {
      throw new Error(
        plan.daily.reason || plan.daily.notice || '当前配置不支持试判',
      );
    }

    const folderSnapshot = folder;
    const pageSnapshot = { ...p };
    const rulesText = $(pageSnapshot.side).value;
    const dp = normalizeDecisionPrefs({
      mode,
      threshold: Number($('decisionThreshold').value),
    });
    const sidePositionsSnapshot = positions[pageSnapshot.side]
      ? { ...positions[pageSnapshot.side] }
      : undefined;
    const savedSnapshot = records.has(pageSnapshot.name)
      ? records.get(pageSnapshot.name).map((b) => ({ ...b }))
      : null;

    assertTargetRules([pageSnapshot], { [pageSnapshot.side]: rulesText });
    const image = await modelImage(pageSnapshot, plan.daily.visionStrategy);
    if (effectiveMode === 'detail') {
      // Detail trial reuses the fine-grading endpoint with trial metering:
      // read-only on backend, never saved to IndexedDB, never consumes review queue, no fake audit.
      const res = await meteredRequest('trial')('/api/daily/grade', {
        image,
        rulesText,
        fixedPositions: Boolean(sidePositionsSnapshot),
        ...(plan.daily.visionStrategy
          ? { visionStrategy: plan.daily.visionStrategy }
          : {}),
        selectedMode: mode,
        ...(plan.configVersion
          ? { expectedConfigVersion: plan.configVersion }
          : {}),
      });
      const validated = validatePageBlanksResponse(res?.blanks, rulesText);
      const previewBlanks = sidePositionsSnapshot
        ? applyFixedPositions(validated, sidePositionsSnapshot)
        : validated;
      if (
        folder === folderSnapshot &&
        pages[index]?.name === pageSnapshot.name
      ) {
        trialPreview = {
          pageName: pageSnapshot.name,
          mode,
          threshold: null,
          visionStrategy: plan.daily.visionStrategy,
          detailOnly: true,
          rows: buildTrialComparison(savedSnapshot, previewBlanks, rulesText),
          summary: res.summary || null,
        };
      }
      $('usageInfo').textContent = plan.daily.visionStrategy
        ? shortStrategyLabel(plan.daily.visionStrategy) +
          ' · ' +
          (res.summary?.imageCount ?? 1) +
          ' 张图 · 试判 1 次，未保存'
        : '试判本次：单模型/精细调用 1 次（计入试判用量，未写入正式成绩）';
    } else {
      const res = await meteredRequest('trial')('/api/daily/decide', {
        image,
        side: pageSnapshot.side,
        rulesText,
        mode: effectiveMode,
        threshold: dp.threshold,
        conflictPolicy: conflictPolicy(),
        ...(plan.configVersion
          ? { expectedConfigVersion: plan.configVersion }
          : {}),
      });
      const validated = validatePageBlanksResponse(res?.blanks, rulesText, {
        requireAudit: true,
      });
      const previewBlanks = sidePositionsSnapshot
        ? applyFixedPositions(validated, sidePositionsSnapshot)
        : validated;

      if (
        folder === folderSnapshot &&
        pages[index]?.name === pageSnapshot.name
      ) {
        trialPreview = {
          pageName: pageSnapshot.name,
          mode: effectiveMode,
          threshold: dp.threshold,
          rows: buildTrialComparison(savedSnapshot, previewBlanks, rulesText),
          summary: res.summary || null,
        };
      }
      if (res.summary) {
        $('usageInfo').textContent =
          '试判本次：' +
          usageText({
            decisionCalls: res.summary.decisionCalls || 0,
            reviewCalls: res.summary.reviewCalls || 0,
            reviewRequested: res.summary.reviewRequested || 0,
          });
      }
    }
    notice(
      '试判完成（未保存、未覆盖原成绩和位置）。关闭预览后原人工分数保持不变。',
    );
  }
  function confirmPartialMask(all) {
    if (!$('allowPending').checked) return true;
    const selected = all
      ? planMaskBatch(pages, $('maskSide').value).selected
      : [pages[index]];
    const { pending } = maskReadiness(selected, records, positions, true);
    return (
      !pending ||
      askConfirm(
        `将跳过 ${pending} 个待核空，相关页不印正确率。保留原页序，成绩不变。继续吗？`,
      )
    );
  }
  function maskBlob(all) {
    const bytes = buildDailyMaskPdfBytes({
      all,
      confirmedPairing,
      ...maskOptions(),
      pages,
      currentIndex: index,
      records,
      positions,
      dimensions: maskDimensions(),
    });
    return new Blob([bytes], { type: 'application/pdf' });
  }
  function saveCsv() {
    const csv = buildDailyCsvText(pages, records, confirmedPairing);
    download(
      new Blob([csv], { type: 'text/csv;charset=utf-8' }),
      DAILY_CSV_FILENAME,
    );
  }
  function download(blob, name) {
    const link = el('a');
    link.href = URL.createObjectURL(blob);
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
  }
  function saveMask(all) {
    if (!confirmPartialMask(all)) return;
    download(
      maskBlob(all),
      buildDailyMaskFilename(all, pages[index], $('maskSide').value),
    );
  }
  let printFrame;
  function printMask() {
    if (!confirmPartialMask(true)) return;
    const url = URL.createObjectURL(maskBlob(true));
    if (printFrame) {
      URL.revokeObjectURL(printFrame.src);
      printFrame.remove();
    }
    printFrame = el('iframe');
    printFrame.title = '打印蒙版';
    printFrame.style.cssText =
      'position:fixed;bottom:0;right:0;width:1px;height:1px;border:0';
    printFrame.onload = () => {
      try {
        printFrame.contentWindow.focus();
        printFrame.contentWindow.print();
      } catch {
        notice('请下载 PDF 蒙版，在 PDF 阅读器中以实际大小打印。');
      }
    };
    printFrame.src = url;
    document.body.append(printFrame);
  }
  $('scan').onerror = () =>
    notice('读取原图失败，文件或扫描目录可能已改变，请重新打开目录。', true);
  $('sheet').onclick = (e) => {
    if (!placing || busy || !$('scan').naturalWidth) return;
    const box = $('scan').getBoundingClientRect(),
      id = placing;
    const x = (e.clientX - box.left) / box.width,
      y = (e.clientY - box.top) / box.height;
    if (x >= 0 && x <= 1 && y >= 0 && y <= 1)
      locked(() => changeBlank(id, { x, y })).catch((err) =>
        notice(err.message, true),
      );
  };
  async function chooseDirectory(path) {
    const { listing, message } = await changeFolder(path);
    if (!listing) return notice(message || '未切换目录', true);
    await selectFolder(listing, configClient.get().scanner.firstSide);
    initialized = true;
  }
  bind('open', 'click', () => locked(() => chooseDirectory($('path').value)));
  bind('pick', 'click', () => locked(() => chooseDirectory()));
  for (const id of ['front', 'back', 'first', ...dimensions])
    bind(id, 'change', async () => {
      if ((id === 'front' || id === 'back') && positions[id]) {
        const ids = $(id)
          .value.split(/\r?\n/)
          .map((line) => line.split('|')[0].trim())
          .filter(Boolean);
        if (ids.some((key) => !Object.hasOwn(positions[id], key)))
          delete positions[id];
      }
      if (id === 'front' || id === 'back' || id === 'first')
        clearTrialPreview();
      if (id !== 'first') savePrefs();
      if (dimensions.includes(id)) {
        render();
        return;
      }
      await locked(async () => {
        if (id === 'first') {
          try {
            if (singleScanSide($('first').value))
              await checkDailyService(request);
            await configClient.patch({
              scanner: { firstSide: $('first').value },
            });
          } catch (error) {
            $('first').value = savedScanMode;
            throw error;
          }
          savedScanMode = $('first').value;
          savePrefs({ rememberMode: true });
          index = 0;
          notice(
            singleScanSide($('first').value)
              ? '已切换为单面，每张扫描图独立计分。'
              : '已切换为双面，每两张扫描图配成一份。',
          );
        }
        await reloadResults();
        if (
          id === 'first' &&
          !singleScanSide(savedScanMode) &&
          activeSides().length === 1
        )
          notice(scopeMessage());
      });
    });
  bind('batchSide', 'change', () =>
    locked(async () => {
      clearTrialPreview();
      index = 0;
      savePrefs();
      await reloadResults();
      notice(
        activeSides().length === 1
          ? scopeMessage()
          : '已恢复正反两面，沿用各页已有成绩。',
      );
    }),
  );
  bind('decisionMode', 'change', async () => {
    savePrefs();
    clearTrialPreview();
    render();
    notice(
      '已切换为' + MODE_LABELS[currentMode()] + '模式。' + MODE_SWITCH_NOTE,
    );
  });
  bind('batchConcurrency', 'change', () => {
    savePrefs();
    notice(
      '连批并发数已设为 ' + $('batchConcurrency').value + '，下次连批生效。',
    );
  });
  if ($('visionStrategy'))
    bind('visionStrategy', 'change', () => {
      savePrefs();
      clearTrialPreview();
      render();
      notice(
        '已切换为 ' +
          visionStrategyLabel(currentVisionStrategy()) +
          '。仅影响后续批阅，已评页保留。',
      );
    });
  bind('conflictPolicy', 'change', () => {
    savePrefs();
    clearTrialPreview();
    render();
    notice('冲突处理已保存。已有成绩保持不变。');
  });
  bind('applyConflicts', 'click', () =>
    locked(async () => {
      if (conflictPolicy() !== 'review') return;
      const { count, jobs } = conflictPlan();
      if (
        !count ||
        !askConfirm(
          `将当前批阅范围内 ${jobs.length} 页的 ${count} 个待核冲突改为复核分。保留人工改分和无法辨认的空，不调用模型。继续吗？`,
        )
      )
        return;
      let changed = 0;
      const saved = await repository.updateRecords(
        jobs.map((job) => ({
          key: job.key,
          update(latest) {
            const result = job.update(latest);
            changed += result.filter((b, i) => b !== latest[i]).length;
            return result;
          },
        })),
      );
      jobs.forEach((job, i) => records.set(job.name, saved[i]));
      clearTrialPreview();
      notice(`已对 ${changed} 个冲突采用复核分。未调用模型。`);
    }),
  );
  bind('decisionThreshold', 'change', async () => {
    const dp = currentDecisionPrefs();
    $('decisionThreshold').value = String(dp.threshold);
    savePrefs();
    clearTrialPreview();
    render();
    notice('快判阈值已更新为 ' + dp.threshold + '。' + MODE_SWITCH_NOTE);
  });
  bind('tryDecision', 'click', () => locked(runTrial));
  bind('resumeCrossConfig', 'click', () =>
    locked(async () => {
      const p = configClient.get()?.provider || {};
      if (
        !p.hasGoogleApiKey ||
        !isLocalDecisionModelId(p.googleModels?.decision)
      ) {
        notice(
          '原 Google Decisions 配置不完整（缺少 Google Key 或快判模型不是 gemini-decision），无法直接切回继续；可点「转人工」把这些空交教师定分。',
          true,
        );
        return;
      }
      await configClient.patch({ provider: { active: 'google' } });
      providerInfo = configClient.get()?.provider || p;
      $('decisionMode').value = 'smart';
      savePrefs();
      notice('已切回 Google 原生配置与智能模式，正在继续原跨卷复核队列。');
      await grade(true);
    }),
  );
  bind('pendingToHuman', 'click', () =>
    locked(async () => {
      const jobs = [];
      for (const p of pages) {
        const rows = records.get(p.name);
        if (!Array.isArray(rows) || !rows.some(isQueued)) continue;
        jobs.push({
          name: p.name,
          key: buildPageKey(folder, p, $(p.side).value),
          update(current) {
            if (!Array.isArray(current)) return current;
            return current.map((b) => {
              if (!isQueued(b)) return b;
              const { pendingReview: _drop, audit, ...rest } = b;
              return {
                ...rest,
                score: null,
                reason:
                  '教师选择转人工：原跨卷裁片未发送给新供应商，请直接定分',
                ...(audit && typeof audit === 'object'
                  ? {
                      audit: {
                        ...audit,
                        route: 'human',
                        reasonCode: 'manual',
                        crossPaper: false,
                      },
                    }
                  : {}),
              };
            });
          },
        });
      }
      if (!jobs.length) {
        notice('当前没有等待跨卷复核的空。');
        return;
      }
      const saved = await repository.updateRecords(jobs);
      jobs.forEach((job, i) => records.set(job.name, saved[i]));
      clearTrialPreview();
      render();
      notice(
        '已将等待队列中的空转为分数待教师确认（保持待核，不当作 0 分，未发送任何裁片）。',
      );
    }),
  );
  bind('redPenCapEgg', 'click', async () => {
    if (!penCapArmed || !batchSettledForRedPen() || busy) return;
    penCapClicked = true;
    render();
  });
  bind('closeTry', 'click', async () => {
    clearTrialPreview();
    render();
    notice('已关闭试判预览，原成绩与位置保持不变。');
  });
  bind('reusePositions', 'click', () =>
    locked(async () => {
      const p = pages[index];
      if (!p) throw new Error('请先选择页面');
      const side = p.side;
      const ids = currentRuleIds(side);
      const visible = positionedBlanks(p);
      if (!canReusePositionsForPage(visible, ids)) {
        throw new Error('本页落笔位置不完整或超出范围，请先逐空调整位置');
      }
      const overwriting = Boolean(positions[side]);
      const ok = askConfirm(
        '将把当前页位置用于本目录所有' +
          sideName[side] +
          '未手调的空' +
          (overwriting ? '，并覆盖本面已有预设' : '') +
          '。原页面分数与手调位置保持不变，继续吗？',
      );
      if (!ok) return;
      const preset = buildPresetFromBlanks(visible, ids);
      positions = { ...positions, [side]: preset };
      savePrefs();
      render();
      notice('已将本页位置用于本目录同面未手调的空（预设已保存）。');
    }),
  );
  bind('clearPositions', 'click', () =>
    locked(async () => {
      const p = pages[index];
      if (!p || !Object.hasOwn(positions, p.side) || !positions[p.side]) return;
      const side = p.side;
      if (
        !askConfirm(
          '确定清除本面预设位置吗？已保存记录中的历史坐标和手动调整不会被清除。',
        )
      )
        return;
      const next = { ...positions };
      delete next[side];
      positions = next;
      savePrefs();
      render();
      notice('已清除' + sideName[side] + '预设，原记录坐标与手调位置已保留。');
    }),
  );
  bind('import', 'change', () =>
    locked(async () => {
      const f = $('import').files[0];
      if (!f) return;
      try {
        const obj = JSON.parse(await f.text());
        // Explicitly choosing one side takes priority over the scan order in a two-sided file.
        const selected = $('first').value;
        const mode =
          activeSides().length === 1
            ? selected
            : obj.firstSide === normalizeScanMode(obj.firstSide)
              ? obj.firstSide
              : selected;
        const sides = scanSides(mode, $('batchSide').value);
        for (const s of sides)
          if (!parseRules(obj[s]).length)
            throw new Error('评分表缺少' + sideName[s]);
        const anchors = { ...positions };
        for (const side of sides) {
          delete anchors[side];
          if (!obj.positions || !obj.positions[side]) continue;
          if (
            typeof obj.positions[side] !== 'object' ||
            Array.isArray(obj.positions[side])
          ) {
            throw new Error('无效的落笔位置：' + side);
          }
          anchors[side] = Object.fromEntries(
            parseRules(obj[side]).map(({ id }) => {
              if (!Object.hasOwn(obj.positions[side], id)) {
                throw new Error('无效的落笔位置：' + id);
              }
              const point = obj.positions[side][id];
              if (!isValidNormalizedPoint(point))
                throw new Error('无效的落笔位置：' + id);
              return [id, [...point]];
            }),
          );
        }
        if (mode !== selected) {
          if (singleScanSide(mode)) await checkDailyService(request);
          await configClient.patch({ scanner: { firstSide: mode } });
          $('first').value = mode;
          savedScanMode = mode;
        }
        clearTrialPreview();
        positions = anchors;
        for (const s of sides) $(s).value = obj[s];
        savePrefs({ rememberMode: mode !== selected });
        await reloadResults();
        notice(
          '评分表已导入，请核对' +
            sides.map((s) => sideName[s]).join('、') +
            '的空数和分值。',
        );
      } finally {
        $('import').value = '';
      }
    }),
  );
  let prepareConfigVersion;
  bind('prepare', 'click', () => {
    if (!pages.length) throw new Error('请先打开扫描目录');
    if (pages.length < activeSides().length)
      throw new Error('双面制表需要一对正反面，单面作业请选择单面扫描方式');
    prepareConfigVersion = currentExecutionPlan().configVersion;
    $('reference').click();
  });
  bind('reference', 'change', () =>
    locked(async () => {
      const expectedConfigVersion = prepareConfigVersion ?? currentExecutionPlan().configVersion;
      prepareConfigVersion = undefined;
      const f = $('reference').files[0];
      if (!f) return;
      try {
        if (f.size > 15 * 1024 * 1024) throw new Error('参考文件上限为 15 MB');
        const dataUrl = await new Promise((resolve, reject) => {
          const r = new FileReader();
          r.onload = () => resolve(r.result);
          r.onerror = () => reject(r.error);
          r.readAsDataURL(f);
        });
        notice('正在根据第一份试卷和参考答案生成评分表…');
        const sides = activeSides();
        if (sides.length === 1) await checkDailyService(request);
        const images = await Promise.all(
          sides.map((s) => modelImage(pages.find((p) => p.side === s))),
        );
        const result = await meteredRequest('prepare')('/api/daily/prepare', {
          expectedConfigVersion,
          ...Object.fromEntries(sides.map((s, i) => [s, images[i]])),
          ...(sides.length === 1 ? { singleSide: sides[0] } : {}),
          reference: { name: f.name, dataUrl },
        });
        clearTrialPreview();
        for (const s of sides) {
          delete positions[s];
          $(s).value = result[s];
        }
        savePrefs();
        await reloadResults();
        notice('评分表已生成，请核对空数、分值和判分要求后开始批阅。');
      } finally {
        $('reference').value = '';
      }
    }),
  );
  for (const [id, delta] of [
    ['prev', -1],
    ['next', 1],
  ])
    bind(id, 'click', () => {
      index += delta;
      placing = '';
      clearTrialPreview();
      render();
    });
  bind('pages', 'change', () => {
    index = Number($('pages').value);
    placing = '';
    clearTrialPreview();
    render();
  });
  bind('one', 'click', () => locked(() => grade(false)));
  bind('showCross', 'click', () => {
    workspace.openPanel('Mode');
    $('cropPanel').scrollIntoView({ block: 'center' });
    $(activeSides()[0] + 'Template').focus({ preventScroll: true });
  });
  bind('batch', 'click', () => locked(() => grade(true)));
  bind('stop', 'click', () => {
    stop = true;
    notice('正在暂停，已发出的请求完成保存后停止。');
  });
  bind('confirmDailyPairing', 'click', () => {
    const review = pairingReview();
    if (busy || !review.blocked) return;
    if (!askConfirm(
      review.summary + '，可能合并不同学生的成绩。\n' +
      review.issues.join('\n') +
      '\n\n请对照原卷。确认按当前列表汇总、导出和套印吗？仅本次有效，不修改历史记录。',
    )) return;
    confirmedPairing = review.signature;
    render();
    notice('已确认当前扫描列表的配对。重新载入后需要再次核对。');
  });
  bind('csv', 'click', saveCsv);
  bind('reviewLog', 'click', () => {
    requireDailyPairing(pages, records, confirmedPairing);
    const log = buildReviewLog(pages, records);
    download(
      new Blob([JSON.stringify(log, null, 2)], { type: 'application/json' }),
      '脱敏跨卷复核记录.json',
    );
    notice(
      '已导出当前范围内已保存的复核记录。未留存请求信息的空数：' +
        log.withoutReceipt.length,
    );
  });
  bind('review', 'click', () => {
    const target =
      pages.slice(index + 1).find(needsReview) || pages.find(needsReview);
    if (!target) return;
    index = pages.indexOf(target);
    placing = '';
    clearTrialPreview();
    render();
    $('results')
      .querySelector('.attention')
      ?.scrollIntoView({ block: 'nearest' });
  });
  function jumpToReview() {
    if (busy || !pages.length) return;
    const current = records.get(pages[index].name) || [];
    // In filtered mode the first pending blank is already at the top.
    const after = reviewCursor
      ? current.findIndex((b) => b.id === reviewCursor.id)
      : workspace.pendingOnly ? current.findIndex(needsTeacher) : -1;
    for (let step = 0; step <= pages.length; step++) {
      const i = (index + step) % pages.length;
      const page = pages[i];
      const rows = records.get(page.name) || [];
      const target = (step ? rows : rows.slice(after + 1)).find(needsTeacher);
      if (!target) continue;
      index = i;
      placing = '';
      clearTrialPreview();
      reviewCursor = { page, id: target.id };
      render();
      const { input, row, blank } = reviewFields.get(target.id);
      input.focus({ preventScroll: true });
      row.scrollIntoView({ block: 'nearest' });
      if (isValidNormalizedPoint([blank.x, blank.y])) {
        const scan = $('scan'), pane = $('scanScroll');
        const center = () => {
          pane.scrollTop = Math.max(0, scan.offsetHeight * blank.y - pane.clientHeight / 2);
        };
        if (scan.complete) center();
        else scan.onload = center;
      }
      return;
    }
  }
  bind('scoreReview', 'click', jumpToReview);
  bind('allowPending', 'change', render);
  bind('maskSide', 'change', () => renderMaskSettings(activeSides()));
  bind('maskOrder', 'change', () => {
    preferredMaskOrder = $('maskOrder').value;
    renderMaskSettings(activeSides());
    savePrefs();
  });
  bind('proof', 'click', () => saveMask(false));
  bind('download', 'click', () => saveMask(true));
  bind('print', 'click', printMask);

  let initialized = false;
  let deferredSync = null;
  let templateVersion = '';
  function sync(listing, templates) {
    if (busy) {
      deferredSync = () => sync(listing, templates);
      return;
    }
    const cfg = configClient.get();
    const nextVersion = JSON.stringify([cfg.scanner.cropPadding, templates]);
    const changed =
      templateVersion !== nextVersion || providerInfo !== cfg.provider;
    if (templateVersion !== nextVersion) {
      crops.configure(templates, cfg.scanner.cropPadding);
      templateVersion = nextVersion;
    }
    providerInfo = cfg.provider;
    const path = listing.displayPath || '';
    if (!initialized || path !== folder || listing.missing) {
      return locked(async () => {
        await selectFolder(listing, cfg.scanner.firstSide);
        initialized = true;
      }).catch((e) => notice(e.message, true));
    }
    const current = listing.files || [];
    const sameFiles =
      current.length === files.length &&
      current.every(
        (p, i) =>
          p.name === files[i].name &&
          p.size === files[i].size &&
          p.mtimeMs === files[i].mtimeMs,
      );
    const mode = readDailyPrefs(path).scanMode ?? cfg.scanner.firstSide;
    if (!sameFiles || normalizeScanMode(mode) !== savedScanMode) {
      return locked(async () => {
        const previous = pages[index]?.name;
        clearTrialPreview();
        savedScanMode = normalizeScanMode(mode);
        $('first').value = savedScanMode;
        files = current;
        await reloadResults();
        const found = pages.findIndex((p) => p.name === previous);
        index = found >= 0 ? found : 0;
      }).catch((e) => notice(e.message, true));
    }
    if (changed) render();
  }
  return {
    sync,
    showSettings: workspace.showSettings,
    dispose() {
      stop = true;
      deferredSync = null;
      listeners.abort();
      $('scan').onload = $('scan').onerror = $('sheet').onclick = null;
      reviewFields.clear();
      for (const side of ['front', 'back'])
        $(side + 'Template').onchange = null;
      if (printFrame) {
        URL.revokeObjectURL(printFrame.src);
        printFrame.remove();
      }
    },
  };
}
