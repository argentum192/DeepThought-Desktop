import {
  getActiveFolderKey as selectActiveFolderKey,
  isAutoMatchSelected as selectIsAutoMatch,
  inferTemplateSide as selectInferTemplateSide,
  formatSideTag as selectFormatSideTag,
  resolveActiveTemplate,
  resolveActiveTemplateKey,
  hasConfiguredProviderKey as selectHasProviderKey,
  buildCacheKey as buildSelectorCacheKey,
  buildQueueFiles,
  sequenceMeta as selectSequenceMeta,
  getScanMetaForFile as selectScanMetaForFile,
  getCachedEntryForQueueItem as selectCachedEntryForItem,
} from "../queue/selectors.js";

export function createAppSelectors({ state, getElement }) {
  const $ = getElement;

  function getSelectedTemplateValue() {
    return $("activeTemplateSelect")?.value || "__ai_auto__";
  }

  function getActiveFolderKey() {
    return selectActiveFolderKey({
      localQueue: state.localQueue,
      folder: state.folder,
    });
  }

  function isAutoMatchSelected() {
    return selectIsAutoMatch(getSelectedTemplateValue());
  }

  function inferTemplateSide(tpl) {
    return selectInferTemplateSide(tpl, state.config?.scanner);
  }

  function formatSideTag(side) {
    return selectFormatSideTag(side);
  }

  function getActiveTemplate() {
    return resolveActiveTemplate({
      selectedTemplateId: getSelectedTemplateValue(),
      templates: state.templates,
      activeScanMeta: state.activeScanMeta,
      activeResolvedTemplateId: state.activeResolvedTemplateId,
    });
  }

  function getActiveTemplateKey() {
    return resolveActiveTemplateKey({
      selectedTemplateId: getSelectedTemplateValue(),
      activeScanMeta: state.activeScanMeta,
      activeResolvedTemplateId: state.activeResolvedTemplateId,
    });
  }

  function hasConfiguredProviderKey(cfg = state.config) {
    return selectHasProviderKey(cfg);
  }

  function buildCacheKey(
    sourceKind,
    name,
    mtimeMs,
    templateKey = getActiveTemplateKey(),
  ) {
    return buildSelectorCacheKey(
      getActiveFolderKey(),
      sourceKind,
      name,
      mtimeMs,
      templateKey,
    );
  }

  function getActiveQueueFiles() {
    return buildQueueFiles({
      folder: state.folder,
      localQueue: state.localQueue,
      firstSide: state.config?.scanner?.firstSide || "front",
    });
  }

  function getCachedEntryForQueueItem(item) {
    return selectCachedEntryForItem(item, {
      selectedTemplateId: getSelectedTemplateValue(),
      activeFolderKey: getActiveFolderKey(),
      gradeRecords: state.gradeRecords,
      gradedCache: state.gradedCache,
      scanner: state.config?.scanner,
    });
  }

  function sequenceMeta(item) {
    return selectSequenceMeta(item, state.config?.scanner);
  }

  function getScanMetaForFile(name) {
    return selectScanMetaForFile(name, {
      queueFiles: getActiveQueueFiles(),
      scanner: state.config?.scanner,
    });
  }

  return {
    getSelectedTemplateValue,
    getActiveFolderKey,
    isAutoMatchSelected,
    inferTemplateSide,
    formatSideTag,
    getActiveTemplate,
    getActiveTemplateKey,
    hasConfiguredProviderKey,
    buildCacheKey,
    getActiveQueueFiles,
    getCachedEntryForQueueItem,
    sequenceMeta,
    getScanMetaForFile,
  };
}
