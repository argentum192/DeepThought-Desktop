import { createDailyController } from "../daily.js";
import { createNavigation } from "./navigation.js";

// The scan folder outlives the regular desk's temporary sample/local-image queue.
// Both views use the same public config and template catalog, but not score stores.
export function createWorkspaces(deps) {
  const {
    getElement: $,
    state,
    configClient,
    switchView,
    getQueueController,
    analyzeActivePaper,
    renderFolderQueue,
    updateAppStatusBadge,
  } = deps;
  let daily, navigation;
  function syncDaily() {
    if (daily && state.scanListing)
      return daily.sync(state.scanListing, state.templates);
  }
  function acceptListing(listing) {
    const previous = state.scanListing;
    const changed =
      previous &&
      (previous.folderPath !== listing.folderPath ||
        previous.displayPath !== listing.displayPath ||
        listing.missing);
    if (changed && $("reviewDeskDialog")?.open) $("reviewDeskDialog").close();
    // A different folder can be selected from either workspace. Never leave
    // the old bitmap available for grading when the new folder is empty.
    if (changed && state.activeSourceKind === "folder") {
      deps.paperView.clear();
      Object.assign(state, {
        activeSourceKind: "none",
        activeFileKey: "",
        activeFileName: "",
        activeFileSize: 0,
        activeFileMtime: 0,
        activeScanMeta: null,
        activeResolvedTemplateId: "",
      });
      deps.setStageMode("preview");
    }
    state.scanListing = listing;
    if (
      state.view === "daily" ||
      state.dailyBusy ||
      (state.view === "settings" && !$("batchSettings").hidden)
    )
      syncDaily();
  }
  async function changeFolder(path) {
    if (state.gradingBusy)
      return { message: "请先等待阅卷台完成当前评分，再切换目录。" };
    const queue = getQueueController();
    const ok =
      path === undefined ? await queue.pick() : await queue.select(path);
    if (!ok) return { message: $("statusMessage").textContent };
    return { listing: state.scanListing };
  }
  function setBusy(value) {
    state.dailyBusy = value;
    $("navDaily").toggleAttribute("data-running", value);
    // Navigation remains available while the daily worker is saving. Do not
    // replace its source directory or model between two pages of the same run.
    for (const id of [
      "btnPickFolder",
      "btnReviewDesk",
      "btnEmptyPickFolder",
      "btnEmptyOpenPath",
      "emptyFolderPathInput",
      "btnSettingsPickFolder",
      "btnSaveFolderSettings",
      "btnSaveProvider",
      "btnClearGoogleKey",
      "btnSavePolicy",
      "scanFirstSide",
    ]) {
      $(id).inert = value;
    }
    $("dailyRunning").hidden = !value;
  }
  function bind(win, doc) {
    daily = createDailyController({
      getElement: $,
      configClient,
      changeFolder,
      setBusy,
      navigate: (...args) => navigation.navigate(...args),
    });
    navigation = createNavigation({
      getElement: $,
      state,
      switchView,
      daily,
      syncDaily,
      refreshGrade() {
        analyzeActivePaper();
        renderFolderQueue();
        updateAppStatusBadge();
      },
    });
    const dispose = navigation.bind(win, doc);
    return () => {
      dispose();
      daily.dispose();
      daily = null;
      setBusy(false);
    };
  }
  return {
    bind, acceptListing,
    getDailyReviewState: () => daily?.getReviewState(),
    openDailyReviewItem: (...args) => daily.openReviewItem(...args),
    navigate: (...args) => navigation.navigate(...args),
    start: () => navigation.start(),
  };
}
