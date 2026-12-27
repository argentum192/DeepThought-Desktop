// Queue business controller: composes A03 queue/session, owns filter/fold/view-mode,
// navigation policy and the 3s polling lifecycle (with disposable interval).

export function createQueueController({
  state,
  session,
  getActiveQueueFiles,
  getCachedEntryForQueueItem,
  clock = {
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (id) => clearInterval(id),
  },
  isDocumentHidden = () => Boolean(globalThis.document?.hidden),
  watchIntervalMs = 3000,
  hooks = {},
} = {}) {
  if (!state || !session) throw new Error('createQueueController requires state and session');

  let watchTimer = null;
  let watchBusy = false;
  let disposed = false;

  function setFilter(filter) {
    state.queueFilter = ['graded', 'ungraded', 'pending', 'finalized'].includes(filter) ? filter : 'all';
    hooks.renderQueue?.();
    return state.queueFilter;
  }

  function setViewMode(mode, { persist = true } = {}) {
    const next = mode === 'flat' ? 'flat' : 'grouped';
    state.queueViewMode = next;
    hooks.renderQueue?.();
    if (!persist || typeof hooks.persistViewMode !== 'function') return Promise.resolve(next);
    return Promise.resolve(hooks.persistViewMode(next)).then(() => next, () => next);
  }

  function syncQueueViewModeFromConfig(mode) {
    state.queueViewMode = mode === 'flat' ? 'flat' : 'grouped';
  }

  function toggleCollapsed() {
    state.queuePaneUserSet = true;
    state.queueCollapsed = !state.queueCollapsed;
    hooks.syncPaneUi?.();
    return state.queueCollapsed;
  }

  async function navigateByOffset(delta, { preferUngraded = false, autoGrade = false } = {}) {
    const queue = getActiveQueueFiles();
    if (!queue.length) return false;

    const curIdx = queue.findIndex((f) => f.key === state.activeFileKey);
    if (preferUngraded && delta > 0) {
      for (let step = 1; step <= queue.length; step++) {
        const idx = (curIdx + step) % queue.length;
        if (!getCachedEntryForQueueItem(queue[idx])) {
          await open(queue[idx], { autoGrade });
          return true;
        }
      }

      if (state.folder.configured) {
        await refresh({ silent: true });
        const refreshed = getActiveQueueFiles();
        const freshUngraded = refreshed.find((f) => !getCachedEntryForQueueItem(f));
        if (freshUngraded) {
          await open(freshUngraded, { autoGrade });
          return true;
        }
      }
      const current = getActiveQueueFiles();
      const pending = current.filter((f) => getCachedEntryForQueueItem(f)?.totals?.unresolved > 0).length;
      hooks.setStatus?.(
        pending
          ? `已评 ${current.length} 页，仍有 ${pending} 页待核。点击“下一处待核”继续核分。`
          : `当前列表 ${current.length} 页均已批阅完成。可等待新扫描件或更换扫描文件夹。`,
        pending ? 'info' : 'ok',
      );
      return false;
    }

    const nextIdx = curIdx < 0 ? 0 : Math.max(0, Math.min(queue.length - 1, curIdx + delta));
    if (nextIdx === curIdx && curIdx >= 0) return false;
    await open(queue[nextIdx], { autoGrade });
    return true;
  }

  async function nextPaper() {
    hooks.cancelAutoNext?.({ silent: true });
    if (typeof hooks.abortActiveGrade === 'function') hooks.abortActiveGrade();
    else {
      if (state.gradeAbort) state.gradeAbort.abort();
      state.gradingBusy = false;
    }

    const queue = getActiveQueueFiles();
    if (queue.length > 0) {
      const autoGrade = Boolean(hooks.getAutoGradeOnOpen?.());
      await navigateByOffset(1, { preferUngraded: true, autoGrade });
      return;
    }

    state.paperIndex++;
    hooks.updatePaperCounter?.();
    hooks.setStageMode?.('preview');
    hooks.updatePreviewUi?.();
    hooks.setStatus?.(`已就绪第 ${state.paperIndex} 份：请导入或拖入下一张高清试卷图片。`, 'ok');
  }

  function select(folderPath, opts = {}) {
    return session.openFolderByPath(folderPath, opts);
  }
  function pick(opts = {}) {
    return session.pickFolderViaDialog(opts);
  }
  function refresh(opts = {}) {
    return session.refreshFolderFiles(opts);
  }
  function open(item, opts = {}) {
    return session.openQueueItem(item, opts);
  }
  function openLocalFiles(fileList) {
    return session.loadLocalPaperFiles(fileList);
  }
  function openSample() {
    return session.loadSamplePaper();
  }
  function hydrate(folderKey) {
    return session.hydrateFolderPersistentState(folderKey);
  }
  function applyListing(listing, opts = {}) {
    return session.applyFolderListing(listing, opts);
  }

  async function tickWatch() {
    if (
      watchBusy ||
      isDocumentHidden() ||
      !state.folder.configured ||
      hooks.getAutoWatch?.() === false
    ) {
      return false;
    }
    watchBusy = true;
    try {
      await refresh({ silent: true, autoOpenFirst: false });
      return true;
    } finally {
      watchBusy = false;
    }
  }

  function startWatch() {
    if (disposed || watchTimer !== null) return false;
    watchTimer = clock.setInterval(() => {
      tickWatch().catch(() => {});
    }, watchIntervalMs);
    return true;
  }

  function stopWatch() {
    if (watchTimer !== null) {
      clock.clearInterval(watchTimer);
      watchTimer = null;
    }
  }

  function dispose() {
    disposed = true;
    stopWatch();
  }

  return {
    select,
    pick,
    refresh,
    open,
    navigate: navigateByOffset,
    navigateByOffset,
    nextPaper,
    openLocalFiles,
    openSample,
    hydrate,
    applyListing,
    makePageToken: () => session.makePageToken(),
    isPageTokenCurrent: (token) => session.isPageTokenCurrent(token),
    setFilter,
    setViewMode,
    syncQueueViewModeFromConfig,
    toggleCollapsed,
    startWatch,
    stopWatch,
    tickWatch,
    dispose,
    getDebugState: () => ({ watchActive: watchTimer !== null, watchBusy, disposed }),
  };
}
