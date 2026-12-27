// Settings form & provider panel view: renders config and reads raw form values.
// Never persists config or touches network directly; form -> patch mapping lives in controller.

import {
  DEFAULT_AUTO_NEXT_DELAY_SEC,
  normalizeAutoNextDelaySec,
} from '../auto-switch.js';
import {
  DEEPSEEK_DEFAULT_MODEL,
  DEEPSEEK_OFFICIAL_BASE,
  DEEPSEEK_VISION_OPTIONS,
  buildExecutionPlan,
  isDeepSeekOfficialBase,
} from '../shared/execution-plan.js';
import { providerStatus } from './provider-status.js';

import { showPaddingPercent } from '../app/workbench-controls.js';
import { syncPaperPreset } from '../shared/strategy-presets.js';

export function createSettingsView({
  getElement,
  callbacks = {},
  doc = null,
} = {}) {
  const getDoc = () => doc || globalThis.document;
  const el = (id) => getElement(id);
  const val = (id) => el(id)?.value ?? '';
  const trimVal = (id) => String(val(id)).trim();
  const setVal = (id, v) => {
    const e = el(id);
    if (e) e.value = v;
  };
  const setChecked = (id, v) => {
    const e = el(id);
    if (e) e.checked = Boolean(v);
  };
  const setText = (id, t) => {
    const e = el(id);
    if (e) e.textContent = t;
  };

  // Explicit user toggles of simple/advanced mode per select value (not persisted until save).
  const modeOverrides = new Map();

  function findProfile(cfg, selectedValue) {
    if (
      !selectedValue ||
      selectedValue === 'google' ||
      selectedValue === '__new_custom__'
    )
      return null;
    return (
      (cfg?.provider?.customProfiles || []).find(
        (p) => p.base === selectedValue,
      ) ||
      (isDeepSeekOfficialBase(selectedValue)
        ? { name: 'DeepSeek 官方', base: selectedValue, models: null }
        : null)
    );
  }

  function getSettingsMode(
    cfg = callbacks.getConfig?.(),
    selectedValue = null,
  ) {
    const sel =
      selectedValue ??
      val('cfgProviderActive') ??
      cfg?.provider?.active ??
      'google';
    if (modeOverrides.has(sel)) return modeOverrides.get(sel);
    const profile = findProfile(cfg, sel);
    if (
      profile?.settingsMode === 'simple' ||
      profile?.settingsMode === 'advanced'
    ) {
      return profile.settingsMode;
    }
    if (profile?.singleModel === true) return 'simple';
    const filled = ['decision', 'review', 'carbon']
      .map((s) => String(profile?.models?.[s] || '').trim())
      .filter(Boolean);
    const distinct = new Set(filled);
    if (distinct.size >= 2) return 'advanced';
    return 'simple';
  }

  function showModelFields(mode) {
    const advanced = mode === 'advanced';
    const row = el('cfgCustomSimpleModelRow');
    if (row) row.hidden = advanced;
    const fold = el('cfgAdvancedFold');
    if (fold && fold.open !== advanced) fold.open = advanced;
  }

  function setSettingsMode(mode, cfg = callbacks.getConfig?.()) {
    const sel = val('cfgProviderActive');
    if (sel && sel !== 'google') {
      modeOverrides.set(sel, mode === 'advanced' ? 'advanced' : 'simple');
      // Expanding a section must not reload the saved profile over the unsaved form.
      showModelFields(mode);
      refreshPreviewFromForm(cfg);
    }
  }

  function renderCapabilitySummary(cfg, providerOverride = null) {
    const provider = providerOverride || cfg?.provider || {};
    const plan = buildExecutionPlan(provider, { selectedDailyMode: 'detail' });
    if (el('cfgCapabilityBox')) el('cfgCapabilityBox').hidden = false;
    const localKeyTip = '（请填写服务密钥，或导入已保存的 .env 文件）';
    const cleanSummary = (s) =>
      String(s || '').replace(
        '（可在设置中导入 .env 或填写密钥）',
        localKeyTip,
      );
    setText('cfgDailySummary', cleanSummary(plan.badgeLines[0]));
    setText('cfgPaperSummary', cleanSummary(plan.badgeLines[1]));
    const badgeText = plan.badgeLines.join(' ');
    const notes = [];
    if (plan.legacySameModelNotice) notes.push(plan.legacySameModelNotice);
    if (plan.paper?.reason && !badgeText.includes(plan.paper.reason)) {
      notes.push(plan.paper.reason);
    }
    const noteText = [...new Set(notes)].join(' ');
    setText('cfgCapabilityNote', noteText);
    if (el('cfgCapabilityNote')) el('cfgCapabilityNote').hidden = !noteText;

    const draft = Boolean(trimVal(provider.active === 'google' ? 'cfgGoogleKey' : 'cfgCustomKey')) ||
      plan.configVersion !== buildExecutionPlan(cfg.provider).configVersion;
    const status = providerStatus(cfg);
    setText('cfgKeyBadge', draft ? '表单未保存' : status.label);
    if (el('cfgKeyBadge')) el('cfgKeyBadge').title = draft ? '保存后才会启用此配置' : status.detail;
    return plan;
  }

  // The scoring tab reflects the saved provider, not a draft in the connection tab.
  function renderPolicyCapabilities(cfg) {
    const { paper } = buildExecutionPlan(cfg.provider);
    const single = paper.strategy === 'single-model';
    const decisionsOnly = paper.strategy === 'decisions-only';
    const disabled = {
      cfgMode: paper.available && !paper.allowCarbonStage,
      cfgThreshold: single,
      cfgCompareAll: paper.available && !paper.allowReviewStage,
      cfgReviewThreshold: decisionsOnly,
    };
    for (const [id, inactive] of Object.entries(disabled)) {
      const input = el(id);
      if (input) input.disabled = inactive;
    }
    setText('cfgReviewThresholdLabel', single ? '主评通过门槛' : '复核通过门槛');
    const policyNote = single
      ? '当前只用一个模型，每题批一次。给分把握低于门槛，或答案看不清时，由你确认。灰色选项暂不生效，原设置会保留。'
      : decisionsOnly
        ? '当前只有快判模型。给分把握低于门槛时，题目会留给你确认。'
        : paper.strategy === 'multi-generative'
          ? `主评 ${paper.primaryModel}，复核 ${paper.reviewModel}，${paper.carbonModel ? '终审 ' + paper.carbonModel : '无独立终审，分歧交教师确认'}。`
          : paper.available && !paper.allowCarbonStage
            ? '未配置独立终审模型，分歧交教师确认。' : '';
    setText('cfgPolicyCapabilityNote', policyNote);
    if (el('cfgPolicyCapabilityNote'))
      el('cfgPolicyCapabilityNote').hidden = !policyNote;
  }

  function renderProviderFields(cfg, selectedValue = null) {
    if (!cfg || !el('cfgProviderActive')) return;
    const valSel = selectedValue ?? el('cfgProviderActive').value ?? 'google';
    const isGoogle = valSel === 'google';
    el('cfgGooglePanel').hidden = !isGoogle;
    el('cfgCustomPanel').hidden = isGoogle;

    if (isGoogle) {
      setVal('cfgGoogleDecision', cfg.provider.googleModels.decision);
      setVal('cfgGoogleReview', cfg.provider.googleModels.review);
      setVal('cfgGoogleCarbon', cfg.provider.googleModels.carbon);
      setVal('cfgGoogleKey', '');
      refreshPreviewFromForm(cfg);
      return;
    }

    const profile =
      (cfg.provider.customProfiles || []).find((p) => p.base === valSel) ||
      null;
    const isDeepSeekEntry =
      valSel !== '__new_custom__' && isDeepSeekOfficialBase(valSel);
    const isOfficialNewBase = valSel === DEEPSEEK_OFFICIAL_BASE;

    setVal(
      'cfgCustomName',
      profile?.name || (isDeepSeekEntry ? 'DeepSeek 官方' : ''),
    );
    setVal('cfgCustomBase', profile?.base || (isDeepSeekEntry ? valSel : ''));
    setVal('cfgCustomKey', '');

    const dsSel = el('cfgDeepSeekModel');
    if (dsSel) {
      dsSel.replaceChildren();
      const d = getDoc();
      const opts = [...DEEPSEEK_VISION_OPTIONS];
      const profModels = profile?.models || {};
      const existingModel = String(
        profModels.review || profModels.decision || '',
      ).trim();
      if (
        existingModel &&
        isDeepSeekEntry &&
        !opts.some((o) => o.id === existingModel) &&
        /^deepseek-/i.test(existingModel) &&
        !/^deepseek-(?:v4-pro|chat|reasoner)/i.test(existingModel)
      ) {
        opts.push({ id: existingModel, label: `${existingModel}（当前配置）` });
      }
      for (const item of opts) {
        const o = d.createElement('option');
        o.value = item.id;
        o.textContent = item.label;
        dsSel.appendChild(o);
      }
      dsSel.value =
        isDeepSeekEntry &&
        existingModel &&
        !/^deepseek-(?:v4-pro|chat|reasoner)/i.test(existingModel)
          ? existingModel
          : DEEPSEEK_DEFAULT_MODEL;
    }

    const stageVals = {
      decision:
        profile?.models?.decision ||
        (isDeepSeekEntry ? DEEPSEEK_DEFAULT_MODEL : ''),
      review:
        profile?.models?.review ||
        (isDeepSeekEntry ? DEEPSEEK_DEFAULT_MODEL : ''),
      carbon:
        profile?.models?.carbon ||
        (isDeepSeekEntry ? DEEPSEEK_DEFAULT_MODEL : ''),
    };
    setVal('cfgCustomDecision', stageVals.decision);
    setVal('cfgCustomReview', stageVals.review);
    setVal('cfgCustomCarbon', stageVals.carbon);

    const singleId = profile?.singleModel
      ? stageVals.review || stageVals.decision
      : stageVals.review || stageVals.decision || stageVals.carbon;
    setVal('cfgCustomSingleModel', profile ? singleId : '');

    if (el('cfgCustomNameLabel'))
      el('cfgCustomNameLabel').hidden = isDeepSeekEntry;
    if (el('cfgCustomBaseLabel'))
      el('cfgCustomBaseLabel').hidden = isDeepSeekEntry;
    if (el('cfgDeepSeekModelLabel'))
      el('cfgDeepSeekModelLabel').hidden = !isDeepSeekEntry;
    if (el('cfgCustomSingleModelLabel'))
      el('cfgCustomSingleModelLabel').hidden = isDeepSeekEntry;
    showModelFields(getSettingsMode(cfg, valSel));

    if (el('cfgDeepSeekBaseNote')) {
      el('cfgDeepSeekBaseNote').hidden = !isDeepSeekEntry;
      setText(
        'cfgDeepSeekBaseNote',
        isOfficialNewBase
          ? `官方地址 ${DEEPSEEK_OFFICIAL_BASE}，无需在末尾添加 /v1。`
          : `旧版地址 ${valSel} 单独保存了密钥。要换用新地址，请在上方选「DeepSeek 官方」，再填写密钥。`,
      );
    }
    setText(
      'cfgRoleHint',
      isDeepSeekEntry
        ? '批阅需要能看图的模型，如 deepseek-flash。填同一个模型时，每题只批一次。'
        : '只用一个模型就能批阅。填写多个模型时，逐空精细批阅、自动切题和生成评分表优先用「复核模型」，请选能看图的模型。',
    );

    refreshPreviewFromForm(cfg);
  }

  function refreshPreviewFromForm(cfg = callbacks.getConfig?.()) {
    if (!cfg) return;
    const valSel = val('cfgProviderActive') || cfg.provider.active || 'google';
    if (valSel === 'google') {
      const models = {
        decision:
          trimVal('cfgGoogleDecision') || cfg.provider.googleModels.decision,
        review: trimVal('cfgGoogleReview') || cfg.provider.googleModels.review,
        carbon: trimVal('cfgGoogleCarbon') || cfg.provider.googleModels.carbon,
      };
      renderCapabilitySummary(cfg, {
        active: 'google',
        googleModels: models,
        hasGoogleApiKey:
          Boolean(cfg.provider.hasGoogleApiKey) ||
          Boolean(trimVal('cfgGoogleKey')),
        modelChecks: cfg.provider.modelChecks || {},
      });
      return;
    }
    const isDeepSeekEntry =
      valSel !== '__new_custom__' && isDeepSeekOfficialBase(valSel);
    const isSimple = getSettingsMode(cfg, valSel) === 'simple';
    const stageVals = {
      decision: trimVal('cfgCustomDecision'),
      review: trimVal('cfgCustomReview'),
      carbon: trimVal('cfgCustomCarbon'),
    };
    const effectiveBase = isDeepSeekEntry ? valSel :
      trimVal('cfgCustomBase') || 'https://unsaved.local/v1';
    const previewModels =
      isSimple && isDeepSeekEntry
        ? (() => {
            const m = el('cfgDeepSeekModel')?.value || DEEPSEEK_DEFAULT_MODEL;
            return { decision: m, review: m, carbon: m };
          })()
        : isSimple
          ? (() => {
              const m = trimVal('cfgCustomSingleModel');
              return { decision: m, review: m, carbon: m };
            })()
          : stageVals;
    const hasTypedKey = Boolean(trimVal('cfgCustomKey'));
    const baseKeyPresent = (cfg.provider.customKeyBases || []).includes(
      effectiveBase,
    );
    const previewProvider = {
      active: effectiveBase,
      customProfiles: [
        {
          name:
            trimVal('cfgCustomName') ||
            (isDeepSeekEntry ? 'DeepSeek 官方' : '自定义'),
          base: effectiveBase,
          models: previewModels,
          singleModel: isSimple,
        },
      ],
      customKeyBases: baseKeyPresent || hasTypedKey ? [effectiveBase] : [],
      modelChecks: cfg.provider.modelChecks || {},
    };
    renderCapabilitySummary(cfg, previewProvider);
  }

  function renderForm(cfg) {
    if (!cfg) return;
    const sel = el('cfgProviderActive');
    sel.replaceChildren();
    const d = getDoc();
    const addOpt = (v, label) => {
      const o = d.createElement('option');
      o.value = v;
      o.textContent = label;
      sel.appendChild(o);
    };
    addOpt('google', 'Google AI Studio');
    addOpt(DEEPSEEK_OFFICIAL_BASE, 'DeepSeek 官方');
    const seenBases = new Set([DEEPSEEK_OFFICIAL_BASE]);
    for (const p of cfg.provider.customProfiles || []) {
      if (!p?.base || seenBases.has(p.base)) continue;
      seenBases.add(p.base);
      addOpt(
        p.base,
        isDeepSeekOfficialBase(p.base)
          ? `DeepSeek（旧 ${p.base.replace(DEEPSEEK_OFFICIAL_BASE, '')} 配置 · 密钥独立）`
          : `自定义 · ${p.name}`,
      );
    }
    addOpt('__new_custom__', '＋ 添加自定义 OpenAI 兼容供应商');
    sel.value = cfg.provider.active || 'google';
    // Guard against active pointing to a missing custom profile.
    if (
      sel.value !== cfg.provider.active &&
      cfg.provider.active !== '__new_custom__'
    ) {
      sel.value = 'google';
    }
    renderProviderFields(cfg, sel.value);
    renderPolicyCapabilities(cfg);

    setVal('cfgMode', cfg.grading.mode || 'AUTO');
    setVal('cfgConcurrency', cfg.grading.concurrency ?? 3);
    setVal('cfgThreshold', cfg.grading.threshold ?? 0.8);
    setVal('cfgReviewThreshold', cfg.grading.reviewThreshold ?? 0.8);
    setChecked(
      'cfgPointComparison',
      cfg.grading.pointComparisonEnabled !== false,
    );
    if (el('cfgCompareAll'))
      setChecked('cfgCompareAll', Boolean(cfg.grading.compareAll));
    setVal('cfgCropPadding', cfg.scanner?.cropPadding ?? 0.012);
    if (el('cfgPolicyPause')) setChecked('cfgPolicyPause', cfg.scanner?.autoNextPauseOnUnresolved !== false);
    syncPaperPreset(el);
    showPaddingPercent(el);

    setVal('cfgFolderPath', cfg.scanner?.folderPath || '');
    setVal('cfgSortOrder', 'name-asc');
    setVal('cfgRotation', String(cfg.scanner?.rotation ?? 0));
    setChecked('cfgAutoWatch', cfg.scanner?.autoWatch !== false);
    setChecked('cfgAutoGradeOnOpen', Boolean(cfg.scanner?.autoGradeOnOpen));
    setChecked('chkAutoGradeOnOpen', Boolean(cfg.scanner?.autoGradeOnOpen));
    if (el('cfgAutoNextAfterGrade'))
      setChecked(
        'cfgAutoNextAfterGrade',
        Boolean(cfg.scanner?.autoNextAfterGrade),
      );
    if (el('cfgAutoNextDelaySec')) {
      setVal(
        'cfgAutoNextDelaySec',
        String(
          normalizeAutoNextDelaySec(
            cfg.scanner?.autoNextDelaySec,
            DEFAULT_AUTO_NEXT_DELAY_SEC,
          ),
        ),
      );
    }
    if (el('cfgAutoNextPauseOnUnresolved')) {
      setChecked(
        'cfgAutoNextPauseOnUnresolved',
        Boolean(cfg.scanner?.autoNextPauseOnUnresolved),
      );
    }
    el('cfgAutoNextOptionsRow')?.classList.toggle(
      'is-disabled',
      !Boolean(cfg.scanner?.autoNextAfterGrade),
    );
    callbacks.onQueueViewMode?.(cfg.scanner?.queueViewMode);
    callbacks.onSyncAutoNextUi?.();

    if (el('cfgProxyUrl')) {
      setVal('cfgProxyUrl', cfg.network?.proxyUrl || '');
      const eff = cfg.network?.effectiveProxy;
      const src = cfg.network?.effectiveProxySource;
      const srcLabel =
        src === 'manual'
          ? '手动配置'
          : src === 'env'
            ? '环境变量自动识别'
            : src === 'windows-system'
              ? 'Windows 系统代理自动识别'
              : src === 'manual-direct'
                ? '按你的设置直接连接'
                : src === 'invalid-config'
                  ? '已保存代理地址无效，请修改后保存'
                  : '直接连接（未发现系统代理）';
      setText(
        'cfgProxyDetected',
        eff
          ? `当前生效代理：${eff}（${srcLabel}）`
          : `当前网络模式：${srcLabel}`,
      );
    }
  }

  function readProviderFormValues() {
    const active = val('cfgProviderActive');
    return {
      active,
      googleModels: {
        decision: trimVal('cfgGoogleDecision'),
        review: trimVal('cfgGoogleReview'),
        carbon: trimVal('cfgGoogleCarbon'),
      },
      googleApiKey: trimVal('cfgGoogleKey'),
      customName: trimVal('cfgCustomName'),
      customBase: trimVal('cfgCustomBase'),
      customModels: {
        decision: trimVal('cfgCustomDecision'),
        review: trimVal('cfgCustomReview'),
        carbon: trimVal('cfgCustomCarbon'),
      },
      customSingleModel: trimVal('cfgCustomSingleModel'),
      deepSeekModel: String(el('cfgDeepSeekModel')?.value || '').trim(),
      settingsMode:
        active && active !== 'google'
          ? getSettingsMode(undefined, active)
          : undefined,
      customApiKey: trimVal('cfgCustomKey'),
      proxyUrl: trimVal('cfgProxyUrl'),
    };
  }

  function readPolicyFormValues() {
    return {
      mode: val('cfgMode'),
      concurrency: val('cfgConcurrency'),
      threshold: val('cfgThreshold'),
      reviewThreshold: val('cfgReviewThreshold'),
      pointComparisonEnabled: Boolean(el('cfgPointComparison')?.checked),
      compareAll: Boolean(el('cfgCompareAll')?.checked),
      cropPadding: val('cfgCropPadding'),
    };
  }

  function readFolderFormValues() {
    const rawDelayEl = el('cfgAutoNextDelaySec');
    return {
      folderPath: trimVal('cfgFolderPath'),
      sortOrder: val('cfgSortOrder'),
      rotation: val('cfgRotation'),
      autoWatch: Boolean(el('cfgAutoWatch')?.checked),
      autoGradeOnOpen: Boolean(el('cfgAutoGradeOnOpen')?.checked),
      autoNextAfterGrade: el('cfgAutoNextAfterGrade')
        ? Boolean(el('cfgAutoNextAfterGrade').checked)
        : false,
      autoNextDelaySec: rawDelayEl ? String(rawDelayEl.value).trim() : '',
      autoNextPauseOnUnresolved: el('cfgAutoNextPauseOnUnresolved')
        ? Boolean(el('cfgAutoNextPauseOnUnresolved').checked)
        : false,
    };
  }

  function renderModelDatalist(models = []) {
    const dl = el('cfgModelDatalist');
    if (!dl) return;
    const d = getDoc();
    dl.replaceChildren(
      ...models.map((id) => {
        const opt = d.createElement('option');
        opt.value = id;
        return opt;
      }),
    );
  }

  function setProviderLog(text) {
    const log = el('providerTestLog');
    if (!log) return;
    log.hidden = !text;
    log.textContent = text;
  }

  function setTestStatus(text, ok = true) {
    setText('providerTestStatusText', text || '');
    const whale = el('whaleTailEgg');
    if (whale) {
      // Caller controls visibility of whale-tail easter egg for DeepSeek pass.
      if (!ok) whale.hidden = true;
    }
  }

  function setWhaleVisible(visible) {
    const whale = el('whaleTailEgg');
    if (whale) whale.hidden = !visible;
    if (!visible) {
      const note = el('whaleTailNote');
      if (note) note.hidden = true;
      whale?.classList?.remove?.('whale-flip');
    }
  }

  function setFolderDiag(text) {
    setText('folderDiagLog', text);
  }

  function setAutoNextOptionsDisabled(disabled) {
    el('cfgAutoNextOptionsRow')?.classList.toggle(
      'is-disabled',
      Boolean(disabled),
    );
  }

  function renderFolderDiagnostics(folder = {}) {
    if (!folder.configured) {
      setFolderDiag(
        '尚未设置扫描仪输出文件夹。可点击“浏览…”选择，或粘贴路径后保存。',
      );
      return;
    }
    if (folder.missing) {
      setFolderDiag(
        `状态：目录不可访问\n路径：${folder.displayPath || folder.folderPath}\n原因：${folder.error || '目录不存在'}`,
      );
      return;
    }
    const lines = [
      '状态：已连接扫描文件夹',
      `路径：${folder.displayPath}`,
      `可用高清图片：${(folder.files || []).length} 张（JPG / PNG / WebP / BMP）`,
    ];
    if (folder.unsupportedCount > 0) {
      lines.push(
        `提示：另检测到 ${folder.unsupportedCount} 个 TIFF / PDF 文件，建议将扫描仪输出格式设为 JPG 或 PNG 以便直接原图阅卷。`,
      );
    }
    if ((folder.files || []).length > 0) {
      lines.push(`首张文件：${folder.files[0].name}`);
    }
    setFolderDiag(lines.join('\n'));
  }

  return {
    renderForm,
    renderProviderFields,
    renderPolicyCapabilities,
    readProviderFormValues,
    readPolicyFormValues,
    readFolderFormValues,
    renderModelDatalist,
    setProviderLog,
    setTestStatus,
    setWhaleVisible,
    setFolderDiag,
    setAutoNextOptionsDisabled,
    renderFolderDiagnostics,
    renderCapabilitySummary,
    refreshPreviewFromForm,
    getSettingsMode,
    setSettingsMode,
    syncAdvancedFoldToggle: () => {
      const fold = el('cfgAdvancedFold');
      if (!fold) return;
      const sel = val('cfgProviderActive');
      if (!sel || sel === 'google') return;
      const mode = fold.open ? 'advanced' : 'simple';
      if (mode === getSettingsMode()) return false;
      setSettingsMode(mode);
      return true;
    },
    setText,
  };
}
