import { createSettingsView } from '../settings/view.js';
import { createSettingsController } from '../settings/controller.js';

export function createSettingsWiring(deps) {
  const {
    apiJson,
    cancelAutoNext,
    configClient,
    getQueueController,
    pickFolderViaDialog,
    refreshFolderFiles,
    renderFolderDiagnostics,
    renderPaperMetaStrip,
    setStatus,
    state,
    syncAutoNextControlsUi,
    updateAppStatusBadge,
  } = deps;
  const $ = deps.getElement;

  const settingsView = createSettingsView({
    getElement: $,
    doc: document,
    callbacks: {
      getConfig: () => configClient.get(),
      onQueueViewMode: (mode) =>
        getQueueController()?.syncQueueViewModeFromConfig(mode),
      onSyncAutoNextUi: () => syncAutoNextControlsUi(),
    },
  });

  const settingsController = createSettingsController({
    configClient,
    view: settingsView,
    getElement: $,
    postJson: (url, body) =>
      apiJson(url, { method: 'POST', body: JSON.stringify(body) }),
    getJson: (url) => apiJson(url),
    hooks: {
      alert: (m) => alert(m),
      setStatus,
      updateAppStatusBadge: () => updateAppStatusBadge(),
      cancelAutoNext: (opts) => cancelAutoNext(opts),
      renderPaperMetaStrip: () => renderPaperMetaStrip(),
      refreshFolderFiles: (opts) => getQueueController().refresh(opts),
      pickFolderViaDialog: (opts) => getQueueController().pick(opts),
      isSourceKindNone: () => state.activeSourceKind === 'none',
    },
  });

  function renderSettingsForm() {
    return settingsController.render();
  }

  return {
    settingsView,
    settingsController,
    renderSettingsForm,
    renderFolderDiagnostics: (folder) =>
      settingsView.renderFolderDiagnostics(folder),
  };
}
