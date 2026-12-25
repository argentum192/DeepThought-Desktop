export function createAppBoot(deps) {
  const {
    apiJson,
    applyFolderListing,
    configClient,
    getQueueController,
    renderSettingsForm,
    renderTemplateSelectors,
    scoreOverlay,
    setStatus,
    startFolderWatchLoop,
    state,
    navigation,
    templatesController,
    updatePreviewUi,
  } = deps;
  const $ = deps.getElement;

  async function bootApp(ctx) {
    try {
      const [config, tplRes, packRes, folderListing] = await Promise.all([
        configClient.load(),
        apiJson("/api/templates"),
        apiJson("/api/task-packs"),
        apiJson("/api/folder/files?sort=name-asc"),
      ]);
      if (ctx?.isDisposed?.()) return;
      getQueueController().syncQueueViewModeFromConfig(
        config.scanner?.queueViewMode,
      );
      templatesController.acceptTemplates(tplRes.templates);
      state.taskPacks = packRes.taskPacks || [];

      if (
        !configClient.isUserDetailFilterChanged() &&
        config?.ui?.detailFilter
      ) {
        scoreOverlay.setFilter(config.ui.detailFilter, {
          persist: true,
          notify: false,
        });
      }

      const packSel = $("qTaskPackSelect");
      while (packSel.options.length > 1) packSel.remove(1);
      for (const p of state.taskPacks) {
        const opt = document.createElement("option");
        opt.value = p.id;
        opt.textContent = p.label;
        packSel.appendChild(opt);
      }

      renderTemplateSelectors();
      renderSettingsForm();
      await applyFolderListing(folderListing, { autoOpenFirst: true });
      if (ctx?.isDisposed?.()) return;
      updatePreviewUi();
      startFolderWatchLoop();
    } catch (err) {
      if (!ctx?.isDisposed?.())
        setStatus(`初始化失败：${err.message}`, "error");
    } finally {
      if (!ctx?.isDisposed?.()) navigation.start();
    }
  }

  return bootApp;
}
