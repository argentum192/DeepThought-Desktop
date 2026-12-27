// Settings controller: whitelisted form -> config patch mapping and settings actions.
// All network calls go through injected postJson/getJson; never performs real model calls itself.

import { DEFAULT_AUTO_NEXT_DELAY_SEC } from '../auto-switch.js';
import { syncPaperPreset } from '../shared/strategy-presets.js';
import { normalizeRotation } from '../paper-image.js';
import {
  DEEPSEEK_OFFICIAL_BASE,
  isDeepSeekOfficialBase,
} from '../shared/execution-plan.js';

export function buildProviderPatch(values = {}) {
  let providerPatch;
  if (values.active === 'google') {
    const googleModels = {
      decision: String(values.googleModels?.decision || ''),
      review: String(values.googleModels?.review || ''),
      carbon: String(values.googleModels?.carbon || ''),
    };
    providerPatch = {
      active: 'google',
      googleModels,
      ...(values.googleApiKey ? { googleApiKey: values.googleApiKey } : {}),
    };
  } else {
    const isDsSelected =
      Boolean(values.active) &&
      values.active !== '__new_custom__' &&
      isDeepSeekOfficialBase(values.active);
    const base = isDsSelected
      ? String(values.active)
      : String(values.customBase || values.active || '').trim();
    const name =
      String(values.customName || '').trim() ||
      (isDsSelected
        ? values.active === DEEPSEEK_OFFICIAL_BASE
          ? 'DeepSeek 官方'
          : 'DeepSeek（旧 /v1）'
        : '');

    const customModels = {
      decision: String(values.customModels?.decision || '').trim(),
      review: String(values.customModels?.review || '').trim(),
      carbon: String(values.customModels?.carbon || '').trim(),
    };
    const singleId = isDsSelected
      ? String(
          values.deepSeekModel ||
            values.customSingleModel ||
            customModels.review ||
            '',
        ).trim()
      : String(values.customSingleModel || '').trim();

    let models = customModels;
    let singleModel;
    let settingsMode;
    if (values.singleModel === true) {
      const m =
        singleId ||
        customModels.review ||
        customModels.decision ||
        customModels.carbon;
      models = { decision: m, review: m, carbon: m };
      singleModel = true;
      settingsMode = values.settingsMode === 'advanced' ? 'advanced' : 'simple';
    } else if (values.settingsMode === 'simple') {
      if (!singleId) throw new Error('请先填写模型 ID。');
      models = { decision: singleId, review: singleId, carbon: singleId };
      singleModel = true;
      settingsMode = 'simple';
    } else if (values.settingsMode === 'advanced') {
      settingsMode = 'advanced';
    }

    providerPatch = {
      upsertCustomProfile: {
        name,
        base,
        models,
        ...(singleModel !== undefined ? { singleModel } : {}),
        ...(settingsMode ? { settingsMode } : {}),
      },
      ...(values.customApiKey ? { customApiKey: values.customApiKey } : {}),
      activateCustom: true,
    };
  }
  return {
    provider: providerPatch,
    network: { proxyUrl: String(values.proxyUrl || '') },
  };
}

export function buildPolicyPatch(values = {}) {
  return {
    grading: {
      mode: values.mode,
      concurrency: Number(values.concurrency),
      threshold: Number(values.threshold),
      reviewThreshold: Number(values.reviewThreshold),
      pointComparisonEnabled: Boolean(values.pointComparisonEnabled),
      compareAll: Boolean(values.compareAll),
    },
    scanner: {
      cropPadding: Number(values.cropPadding),
    },
  };
}

export function buildScannerPatch(values = {}) {
  const folderPath = String(values.folderPath || '').trim();
  const rawDelayVal = String(values.autoNextDelaySec ?? '').trim();
  return {
    ...(folderPath ? {} : { folderPath: '' }),
    sortOrder: values.sortOrder,
    rotation: normalizeRotation(values.rotation),
    autoWatch: Boolean(values.autoWatch),
    autoGradeOnOpen: Boolean(values.autoGradeOnOpen),
    autoNextAfterGrade: Boolean(values.autoNextAfterGrade),
    autoNextDelaySec:
      rawDelayVal === '' ? DEFAULT_AUTO_NEXT_DELAY_SEC : Number(rawDelayVal),
    autoNextPauseOnUnresolved: Boolean(values.autoNextPauseOnUnresolved),
  };
}

export function createSettingsController({
  configClient,
  view,
  getElement,
  postJson,
  getJson,
  hooks = {},
  whaleNoteMs = 4500,
} = {}) {
  if (!configClient || !view)
    throw new Error('createSettingsController requires configClient and view');

  function render() {
    resetProbe();
    view.renderForm(configClient.get());
  }

  let probeRevision = 0;
  let whaleTimer = null;
  let whaleNoteTimer = null;

  function clearWhaleNoteTimer() {
    if (whaleNoteTimer !== null) {
      clearTimeout(whaleNoteTimer);
      whaleNoteTimer = null;
    }
  }

  function resetProbe() {
    probeRevision++;
    clearWhaleNoteTimer();
    view.setWhaleVisible?.(false);
    view.setTestStatus?.('', false);
    view.setProviderLog?.('');
  }

  function onProviderSelectChange() {
    resetProbe();
    view.renderProviderFields(configClient.get());
  }

  async function importEnvFile(file) {
    if (!file) return { ok: false, reason: 'no_file' };
    try {
      const text = await file.text();
      const res = await postJson('/api/provider/import-env', { text });
      configClient.acceptPublicConfig(res, {
        nested: true,
        source: 'import-env',
      });
      render();
      hooks.updateAppStatusBadge?.();
      view.setProviderLog(
        `已成功导入密钥（${res.fingerprint}）${res.multiKeyFallback ? '\n提示：从多字段 .env 中自动提取了 DECISIONS_API_KEY。' : ''}`,
      );
      return { ok: true, response: res };
    } catch (err) {
      hooks.alert?.(`导入 .env 失败：${err.message}`);
      return { ok: false, error: err };
    }
  }

  async function clearGoogleKey() {
    await configClient.patch({ provider: { clearGoogleKey: true } });
    render();
    hooks.updateAppStatusBadge?.();
  }

  async function fetchCustomModels() {
    const base = getElement('cfgCustomBase')?.value ?? '';
    const apiKey = getElement('cfgCustomKey')?.value ?? '';
    try {
      const res = await postJson('/api/provider/models', { base, apiKey });
      const models = Array.isArray(res.models) ? res.models : [];
      view.renderModelDatalist(models);
      view.setProviderLog(
        `已找到 ${models.length} 个模型。请选择能看图的模型。`,
      );
      return { ok: true, models };
    } catch (err) {
      hooks.alert?.(err.message);
      return { ok: false, error: err };
    }
  }

  async function saveProvider() {
    try {
      const patch = buildProviderPatch(view.readProviderFormValues());
      await configClient.patch(patch);
      render();
      hooks.updateAppStatusBadge?.();
      const plan = configClient.get()?.executionPlan;
      const extra =
        plan?.isSingleModel && plan?.badgeLines?.length
          ? `\n已按单模型保存：${plan.badgeLines.join(' ｜ ')}`
          : '';
      view.setProviderLog('模型配置已保存并启用。' + extra);
      return { ok: true };
    } catch (err) {
      hooks.alert?.(`保存失败：${err.message}`);
      return { ok: false, error: err };
    }
  }

  async function useSingleModelOnly() {
    try {
      const values = view.readProviderFormValues();
      const isDsSelected =
        Boolean(values.active) &&
        values.active !== '__new_custom__' &&
        isDeepSeekOfficialBase(values.active);
      const m =
        values.settingsMode === 'advanced'
          ? values.customModels.review ||
            values.customModels.decision ||
            values.customModels.carbon
          : isDsSelected
            ? values.deepSeekModel
            : values.customSingleModel;
      if (!String(m || '').trim()) {
        hooks.alert?.('请先填写一个模型 ID，再点击「仅用此模型」。');
        return { ok: false, reason: 'empty_model' };
      }
      const nextValues = {
        ...values,
        customSingleModel: m,
        deepSeekModel: m,
        customModels: { decision: m, review: m, carbon: m },
        singleModel: true,
      };
      const patch = buildProviderPatch(nextValues);
      await configClient.patch(patch);
      render();
      hooks.updateAppStatusBadge?.();
      view.setProviderLog(
        `已选用 ${m}。逐空每页批一次，阅卷台每题批一次。需要复核时由你确认。`,
      );
      return { ok: true, model: m };
    } catch (err) {
      hooks.alert?.(`设置失败：${err.message}`);
      return { ok: false, error: err };
    }
  }

  async function testProvider() {
    resetProbe();
    const revision = probeRevision;
    view.setProviderLog(
      '正在用测试图片检查密钥、读图和返回结果。不会发送学生试卷，模型服务可能收取少量费用。',
    );
    try {
      const values = view.readProviderFormValues();
      let target;
      if (values.active === 'google') {
        target = {
          kind: 'google',
          models: values.googleModels,
          ...(values.googleApiKey ? { apiKey: values.googleApiKey } : {}),
        };
      } else {
        const isDsSelected =
          values.active !== '__new_custom__' &&
          isDeepSeekOfficialBase(values.active);
        const base = String(
          isDsSelected ? values.active : values.customBase || '',
        ).trim();
        if (!base) throw new Error('请先填写模型服务地址，以 https:// 开头。');
        const isSimple = values.settingsMode === 'simple';
        const singleId = isDsSelected
          ? values.deepSeekModel || values.customSingleModel
          : values.customSingleModel;
        const modelsList = (
          isSimple ? [singleId] : Object.values(values.customModels || {})
        )
          .map((id) => String(id || '').trim())
          .filter(Boolean);
        if (!modelsList.length) throw new Error('请先填写要测试的模型 ID。');
        target = {
          kind: 'custom',
          base,
          modelsList,
          ...(values.customApiKey ? { apiKey: values.customApiKey } : {}),
        };
      }
      const res = await postJson('/api/provider/test', {
        vision: true,
        target,
      });
      if (probeRevision !== revision) return { ok: false, reason: 'stale' };
      view.setProviderLog((res.lines || []).join('\n'));
      if (res.config) {
        configClient.acceptPublicConfig(res.config, {
          source: 'provider-test',
        });
        view.refreshPreviewFromForm?.(configClient.get());
        view.renderPolicyCapabilities?.(configClient.get());
      }
      const scope = res.skippedDecisions ? '，本次未测试快判模型' : '';
      const temporary = res.ok && !res.config ? '。仅验证本次表单，保存并复测后更新状态。' : '';
      view.setTestStatus?.(
        res.ok
          ? '✓ 连接与看图测试通过' + scope + temporary
          : res.mode === 'vision'
            ? '读图测试未全部通过（详情见下方）' + scope
            : '测试完成',
        Boolean(res.ok),
      );
      view.setWhaleVisible?.(Boolean(res.deepseekProbePassed));
      hooks.updateAppStatusBadge?.();
      return { ok: res.ok !== false, response: res };
    } catch (err) {
      if (probeRevision !== revision) return { ok: false, reason: 'stale' };
      view.setProviderLog(`测试失败：${err.message}`);
      view.setTestStatus?.('测试未完成，' + err.message, false);
      return { ok: false, error: err };
    }
  }

  function whaleTailClick() {
    // Purely local easter egg: never re-runs a model request, never steals focus.
    const whale = getElement('whaleTailEgg');
    if (!whale || whale.hidden) return { ok: false };
    const note = getElement('whaleTailNote');
    whale.classList?.remove?.('whale-flip');
    // Restart CSS animation cleanly where supported.
    if (typeof whale.classList?.add === 'function') {
      whale.classList.add('whale-flip');
    }
    if (note) {
      note.textContent = '看得见。最后一排也看得见。';
      note.hidden = false;
    }
    clearWhaleNoteTimer();
    if (whaleNoteMs > 0) {
      whaleNoteTimer = setTimeout(() => {
        whaleNoteTimer = null;
        if (note) note.hidden = true;
      }, whaleNoteMs);
      whaleNoteTimer?.unref?.();
    }
    if (whaleTimer !== null) clearTimeout(whaleTimer);
    whaleTimer = setTimeout(() => {
      whale.classList?.remove?.('whale-flip');
      whaleTimer = null;
    }, 1600);
    whaleTimer?.unref?.();
    return { ok: true };
  }

  async function savePolicy() {
    try {
      const patch = buildPolicyPatch(view.readPolicyFormValues());
      const pause = getElement?.('cfgPolicyPause');
      if (pause && pause.checked !== configClient.get()?.scanner?.autoNextPauseOnUnresolved) {
        patch.scanner.autoNextPauseOnUnresolved = Boolean(pause.checked);
      }
      for (const [field, id] of Object.entries({
        mode: 'cfgMode', threshold: 'cfgThreshold', compareAll: 'cfgCompareAll',
        reviewThreshold: 'cfgReviewThreshold',
      })) {
        if (getElement?.(id)?.disabled) delete patch.grading[field];
      }
      await configClient.patch(patch);
      render();
      hooks.setStatus?.('评分与切题设置已保存。', 'ok');
      return { ok: true };
    } catch (err) {
      hooks.alert?.(err.message);
      return { ok: false, error: err };
    }
  }

  function pickFolder() {
    return hooks.pickFolderViaDialog?.({ autoOpenFirst: false });
  }

  async function checkFolder() {
    const p = String(getElement('cfgFolderPath')?.value || '').trim();
    const sort = getElement('cfgSortOrder')?.value || 'name-asc';
    if (!p) {
      view.setFolderDiag('请先输入或浏览选择扫描仪输出文件夹路径。');
      return { ok: false, reason: 'empty_path' };
    }
    try {
      const listing = await getJson(
        `/api/folder/files?path=${encodeURIComponent(p)}&sort=${encodeURIComponent(sort)}`,
      );
      if (listing.missing) {
        view.setFolderDiag(`检测失败：${listing.error || '目录不可访问'}`);
      } else {
        const lines = [
          `检测成功：${listing.displayPath}`,
          `发现高清图片：${listing.totalCount} 张`,
        ];
        if (listing.unsupportedCount > 0) {
          lines.push(
            `提示：另发现 ${listing.unsupportedCount} 个 TIFF / PDF 文件（请将扫描仪输出格式设为 JPG/PNG）`,
          );
        }
        if (listing.files?.[0])
          lines.push(`首张文件：${listing.files[0].name}`);
        view.setFolderDiag(lines.join('\n'));
      }
      return { ok: !listing.missing, listing };
    } catch (err) {
      view.setFolderDiag(`检测失败：${err.message}`);
      return { ok: false, error: err };
    }
  }

  function toggleAutoNextOptionsRow() {
    const checked = Boolean(getElement('cfgAutoNextAfterGrade')?.checked);
    view.setAutoNextOptionsDisabled(!checked);
  }

  async function saveFolderSettings() {
    try {
      const values = view.readFolderFormValues();
      const scannerPatch = buildScannerPatch(values);
      if (values.folderPath) {
        await postJson('/api/folder/select', {
          folderPath: values.folderPath,
          sortOrder: values.sortOrder,
        });
      }
      await configClient.patch({ scanner: scannerPatch });
      if (!scannerPatch.autoNextAfterGrade) {
        hooks.cancelAutoNext?.({ silent: true });
      }
      render();
      hooks.renderPaperMetaStrip?.();
      await hooks.refreshFolderFiles?.({
        silent: false,
        autoOpenFirst: Boolean(hooks.isSourceKindNone?.()),
      });
      hooks.setStatus?.('扫描文件夹与识别设置已保存。', 'ok');
      return { ok: true };
    } catch (err) {
      hooks.alert?.(`保存失败：${err.message}`);
      return { ok: false, error: err };
    }
  }

  function bindEvents({ getElement: getEl = getElement } = {}) {
    const removers = [];
    const on = (el, ev, fn) => {
      if (!el) return;
      el.addEventListener(ev, fn);
      removers.push(() => el.removeEventListener?.(ev, fn));
    };

    on(getEl('cfgProviderActive'), 'change', () => onProviderSelectChange());
    on(getEl('cfgEnvFile'), 'change', (e) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      return importEnvFile(file);
    });
    on(getEl('btnClearGoogleKey'), 'click', () => clearGoogleKey());
    on(getEl('btnFetchCustomModels'), 'click', () => fetchCustomModels());
    on(getEl('btnUseSingleModel'), 'click', () => useSingleModelOnly());
    on(getEl('btnSaveProvider'), 'click', () => saveProvider());
    on(getEl('btnTestProvider'), 'click', () => testProvider());
    on(getEl('whaleTailEgg'), 'click', () => whaleTailClick());
    on(getEl('cfgAdvancedFold'), 'toggle', () => {
      if (view.syncAdvancedFoldToggle?.()) resetProbe();
    });
    const edited = () => {
      resetProbe();
      view.refreshPreviewFromForm?.();
    };
    for (const id of [
      'cfgCustomSingleModel',
      'cfgDeepSeekModel',
      'cfgCustomDecision',
      'cfgCustomReview',
      'cfgCustomCarbon',
      'cfgGoogleDecision',
      'cfgGoogleReview',
      'cfgGoogleCarbon',
      'cfgGoogleKey',
      'cfgCustomKey',
      'cfgCustomBase',
      'cfgProxyUrl',
    ]) {
      on(getEl(id), 'input', edited);
      on(getEl(id), 'change', edited);
    }
    on(getEl('cfgPolicyPreset'), 'change', () => syncPaperPreset(getEl, getEl('cfgPolicyPreset').value));
    for (const id of ['cfgMode', 'cfgCompareAll', 'cfgPolicyPause', 'cfgThreshold', 'cfgReviewThreshold', 'cfgPointComparison']) {
      on(getEl(id), 'input', () => syncPaperPreset(getEl));
      on(getEl(id), 'change', () => syncPaperPreset(getEl));
    }
    on(getEl('btnSavePolicy'), 'click', () => savePolicy());
    on(getEl('btnSettingsPickFolder'), 'click', () => pickFolder());
    on(getEl('btnCheckFolder'), 'click', () => checkFolder());
    on(getEl('cfgAutoNextAfterGrade'), 'change', () =>
      toggleAutoNextOptionsRow(),
    );
    on(getEl('btnSaveFolderSettings'), 'click', () => saveFolderSettings());

    return {
      dispose() {
        probeRevision++;
        for (const remove of removers.splice(0)) remove();
        if (whaleTimer !== null) {
          clearTimeout(whaleTimer);
          whaleTimer = null;
        }
        clearWhaleNoteTimer();
      },
    };
  }

  return {
    render,
    onProviderSelectChange,
    importEnvFile,
    clearGoogleKey,
    fetchCustomModels,
    saveProvider,
    useSingleModelOnly,
    testProvider,
    whaleTailClick,
    savePolicy,
    pickFolder,
    checkFolder,
    toggleAutoNextOptionsRow,
    saveFolderSettings,
    bindEvents,
  };
}
