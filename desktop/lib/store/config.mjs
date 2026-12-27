import { VALID_SORT_ORDERS, normalizeSortOrder } from '../folder-service.mjs';
import { normalizeScanMode } from '../../public/scan-order.js';
import {
  AUTO_NEXT_DELAY_MAX,
  AUTO_NEXT_DELAY_MIN,
  DEFAULT_AUTO_NEXT_DELAY_SEC,
  normalizeAutoNextDelaySec,
} from '../../public/auto-switch.js';
import {
  DEFAULT_MODEL_IDS,
  validateGoogleModels,
} from '../../engine/adapters/models/gemini/config.js';
import { validateProfile } from '../../engine/adapters/models/chat-compatible.js';
import { normalizeProxyUrl } from '../proxy-fetch.mjs';
import {
  VALID_DETAIL_FILTERS,
  VALID_AUTO_MATCH_MODES,
  VALID_QUEUE_VIEWS,
  normalizeRotation,
} from './normalize.mjs';

function normalizeModelChecks(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof k !== 'string' || k.length > 320 || !v || typeof v !== 'object')
      continue;
    const code = ['ok', 'auth', 'no_vision', 'format'].includes(v.code)
      ? v.code
      : 'format';
    out[k] = {
      ok: v.ok === true,
      code: v.ok === true ? 'ok' : code,
      at: Number.isFinite(Number(v.at)) ? Number(v.at) : 0,
    };
  }
  return out;
}

export function createDefaultConfig() {
  return {
    provider: {
      active: 'google',
      googleApiKey: '',
      googleModels: { ...DEFAULT_MODEL_IDS },
      customProfiles: [],
      customKeys: {},
      modelChecks: {},
    },
    grading: {
      mode: 'AUTO',
      threshold: 0.8,
      reviewThreshold: 0.8,
      pointComparisonEnabled: true,
      compareAll: false,
      concurrency: 3,
      defaultRubricForAuto:
        '按试卷印制题干、标准学科逻辑与学生最终书写内容评分。清楚白卷判 0 分，字迹模糊或无法判断选择 review。',
    },
    scanner: {
      folderPath: '',
      sortOrder: 'name-asc',
      autoWatch: true,
      autoGradeOnOpen: false,
      autoNextAfterGrade: false,
      autoNextDelaySec: DEFAULT_AUTO_NEXT_DELAY_SEC,
      autoNextPauseOnUnresolved: true,
      rotation: 0,
      cropPadding: 0.012,
      autoMatchMode: 'pair',
      frontTemplateId: '',
      backTemplateId: '',
      firstSide: 'front',
      enableCodeScan: false,
      sideFallbackToAi: false,
      queueViewMode: 'grouped',
    },
    network: {
      proxyUrl: '',
    },
    ui: {
      detailFilter: 'all',
    },
    activeTemplateId: '',
  };
}

function isValidActiveProvider(active, customProfiles) {
  if (active === 'google') return true;
  if (typeof active !== 'string' || !active) return false;
  return (
    Array.isArray(customProfiles) &&
    customProfiles.some((p) => p && typeof p.base === 'string' && p.base === active)
  );
}

export function mergeConfig(saved) {
  const def = createDefaultConfig();
  if (!saved || typeof saved !== 'object') return def;
  const savedScanner =
    saved.scanner && typeof saved.scanner === 'object' ? saved.scanner : {};
  const rawPadding = Number(savedScanner.cropPadding);
  const cropPadding = Number.isFinite(rawPadding)
    ? Math.max(0, Math.min(0.06, Math.round(rawPadding * 10000) / 10000))
    : def.scanner.cropPadding;

  return {
    provider: {
      ...def.provider,
      ...(saved.provider && typeof saved.provider === 'object' ? saved.provider : {}),
      active: isValidActiveProvider(saved.provider?.active, saved.provider?.customProfiles)
        ? saved.provider.active
        : def.provider.active,
      googleModels: {
        ...def.provider.googleModels,
        ...(saved.provider?.googleModels || {}),
      },
      customProfiles: Array.isArray(saved.provider?.customProfiles)
        ? saved.provider.customProfiles
        : [],
      customKeys:
        saved.provider?.customKeys &&
        typeof saved.provider.customKeys === 'object'
          ? saved.provider.customKeys
          : {},
      modelChecks: normalizeModelChecks(saved.provider?.modelChecks),
    },
    grading: { ...def.grading, ...(saved.grading || {}) },
    scanner: {
      folderPath:
        typeof savedScanner.folderPath === 'string'
          ? savedScanner.folderPath.trim()
          : def.scanner.folderPath,
      firstSide: normalizeScanMode(savedScanner.firstSide),
      sortOrder: normalizeSortOrder(
        savedScanner.sortOrder,
        def.scanner.sortOrder,
      ),
      autoWatch:
        typeof savedScanner.autoWatch === 'boolean'
          ? savedScanner.autoWatch
          : def.scanner.autoWatch,
      autoGradeOnOpen:
        typeof savedScanner.autoGradeOnOpen === 'boolean'
          ? savedScanner.autoGradeOnOpen
          : def.scanner.autoGradeOnOpen,
      autoNextAfterGrade:
        typeof savedScanner.autoNextAfterGrade === 'boolean'
          ? savedScanner.autoNextAfterGrade
          : def.scanner.autoNextAfterGrade,
      autoNextDelaySec: normalizeAutoNextDelaySec(
        savedScanner.autoNextDelaySec,
        def.scanner.autoNextDelaySec,
      ),
      autoNextPauseOnUnresolved:
        typeof savedScanner.autoNextPauseOnUnresolved === 'boolean'
          ? savedScanner.autoNextPauseOnUnresolved
          : def.scanner.autoNextPauseOnUnresolved,
      rotation: normalizeRotation(savedScanner.rotation, def.scanner.rotation),
      cropPadding,
      autoMatchMode: VALID_AUTO_MATCH_MODES.includes(savedScanner.autoMatchMode)
        ? savedScanner.autoMatchMode
        : def.scanner.autoMatchMode,
      frontTemplateId:
        typeof savedScanner.frontTemplateId === 'string'
          ? savedScanner.frontTemplateId.trim()
          : def.scanner.frontTemplateId,
      backTemplateId:
        typeof savedScanner.backTemplateId === 'string'
          ? savedScanner.backTemplateId.trim()
          : def.scanner.backTemplateId,
      enableCodeScan:
        typeof savedScanner.enableCodeScan === 'boolean'
          ? savedScanner.enableCodeScan
          : def.scanner.enableCodeScan,
      sideFallbackToAi:
        typeof savedScanner.sideFallbackToAi === 'boolean'
          ? savedScanner.sideFallbackToAi
          : def.scanner.sideFallbackToAi,
      queueViewMode: VALID_QUEUE_VIEWS.includes(savedScanner.queueViewMode)
        ? savedScanner.queueViewMode
        : def.scanner.queueViewMode,
    },
    network: {
      proxyUrl:
        typeof saved.network?.proxyUrl === 'string'
          ? saved.network.proxyUrl
          : def.network.proxyUrl,
    },
    ui: {
      ...def.ui,
      ...(saved.ui && typeof saved.ui === 'object' ? saved.ui : {}),
      detailFilter: VALID_DETAIL_FILTERS.includes(saved.ui?.detailFilter)
        ? saved.ui.detailFilter
        : def.ui.detailFilter,
    },
    activeTemplateId:
      typeof saved.activeTemplateId === 'string'
        ? saved.activeTemplateId
        : def.activeTemplateId,
  };
}

/** Return config safe to send to frontend (mask secrets, keep boolean flags). */
export function publicConfig(config) {
  return {
    ...config,
    provider: {
      active: config.provider.active,
      hasGoogleApiKey: Boolean(config.provider.googleApiKey?.trim()),
      googleModels: config.provider.googleModels,
      customProfiles: config.provider.customProfiles,
      customKeyBases: Object.entries(config.provider.customKeys || {})
        .filter(([, v]) => Boolean(v?.trim()))
        .map(([k]) => k),
      modelChecks: normalizeModelChecks(config.provider.modelChecks),
    },
  };
}

export function createConfigStore({
  configFile,
  readJson,
  writeJson,
  withFileLock,
}) {
  // Internal unlocked read: only call while already holding withFileLock(configFile, ...).
  async function loadConfigUnlocked() {
    const saved = await readJson(configFile, null);
    return mergeConfig(saved);
  }

  return {
    async loadConfig() {
      return withFileLock(configFile, () => loadConfigUnlocked());
    },

    async saveConfig(change) {
      return withFileLock(configFile, async () => {
        // Compute read-modify-write patches against the latest data under this same lock.
        // A stale probe may return null to skip writing entirely.
        const current = await loadConfigUnlocked();
        const patch = typeof change === 'function' ? change(current) : change;
        if (patch === null) return current;
        if (
          patch?.ui &&
          typeof patch.ui === 'object' &&
          patch.ui.detailFilter !== undefined &&
          !VALID_DETAIL_FILTERS.includes(patch.ui.detailFilter)
        ) {
          throw Object.assign(new Error('详细打分单筛选项无效'), {
            statusCode: 400,
          });
        }
        if (
          patch?.scanner &&
          typeof patch.scanner === 'object' &&
          patch.scanner.sortOrder !== undefined &&
          !VALID_SORT_ORDERS.includes(patch.scanner.sortOrder)
        ) {
          throw Object.assign(new Error('扫描文件排序方式无效'), {
            statusCode: 400,
          });
        }
        if (
          patch?.scanner &&
          typeof patch.scanner === 'object' &&
          patch.scanner.autoNextDelaySec !== undefined
        ) {
          const rawDelay = patch.scanner.autoNextDelaySec;
          const parsedDelay = Number(rawDelay);
          if (
            rawDelay === '' ||
            rawDelay === null ||
            !Number.isFinite(parsedDelay) ||
            parsedDelay < AUTO_NEXT_DELAY_MIN ||
            parsedDelay > AUTO_NEXT_DELAY_MAX
          ) {
            throw Object.assign(
              new Error(
                `自动切换等待时间须在 ${AUTO_NEXT_DELAY_MIN} 至 ${AUTO_NEXT_DELAY_MAX} 秒之间`,
              ),
              { statusCode: 400 },
            );
          }
        }
        // Validate and normalize proxy before writing.
        let networkPatch;
        if (patch?.network !== undefined) {
          if (!patch.network || typeof patch.network !== 'object') {
            throw Object.assign(new Error('network 配置格式无效'), {
              statusCode: 400,
            });
          }
          networkPatch = {
            ...patch.network,
            proxyUrl: normalizeProxyUrl(patch.network.proxyUrl ?? ''),
          };
        }
        const next = mergeConfig({
          ...current,
          ...patch,
          provider: { ...current.provider, ...(patch.provider || {}) },
          grading: { ...current.grading, ...(patch.grading || {}) },
          scanner: { ...current.scanner, ...(patch.scanner || {}) },
          network: { ...current.network, ...(networkPatch || {}) },
          ui: {
            ...current.ui,
            ...(patch.ui && typeof patch.ui === 'object' ? patch.ui : {}),
          },
        });

        try {
          next.provider.googleModels = validateGoogleModels(
            next.provider.googleModels,
          );
          next.provider.customProfiles = next.provider.customProfiles.map((p) =>
            validateProfile(p),
          );
          const requestedActive =
            patch?.provider && Object.hasOwn(patch.provider, 'active')
              ? patch.provider.active
              : current.provider.active;
          if (
            !isValidActiveProvider(
              requestedActive,
              next.provider.customProfiles,
            )
          ) {
            throw new Error('供应商 active 不是有效的内置或已保存自定义供应商');
          }
          next.provider.active = requestedActive;
          if (!['AUTO', 'MANUAL'].includes(next.grading.mode)) {
            throw new Error('运行模式无效');
          }
          for (const k of ['threshold', 'reviewThreshold']) {
            const v = Number(next.grading[k]);
            if (!Number.isFinite(v) || v < 0.5 || v > 0.99) {
              throw new Error('判分阈值须在 0.50 至 0.99 之间');
            }
            next.grading[k] = v;
          }
          next.grading.concurrency = Math.max(
            1,
            Math.min(6, Math.round(Number(next.grading.concurrency) || 3)),
          );
        } catch (err) {
          if (!Number.isInteger(err?.statusCode)) err.statusCode = 400;
          throw err;
        }
        await writeJson(configFile, next);
        return next;
      });
    },

    publicConfig,
  };
}
