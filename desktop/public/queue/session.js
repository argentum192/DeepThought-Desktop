// Queue & folder open-session validity manager.
// Owns directory epochs, page-open sequence numbers, serialized folder select/pick
// operations, stale-safe record hydration, and page-token validation.
// UI / overlay mutations are delegated through narrow `hooks`.

function parseTime(val) {
  const t = Date.parse(val || '');
  return Number.isFinite(t) ? t : null;
}

export function isLocalRecordAtLeastAsNew(localRec, serverRec) {
  const l = parseTime(localRec?.updatedAt);
  const s = parseTime(serverRec?.updatedAt);
  if (l !== null && s !== null) return l >= s;
  if (l !== null && s === null) return true;
  return false;
}

/**
 * Merge server-fetched grade records without clobbering newer local edits or unflushed writer entries.
 * pendingRecords (from recordWriter.pendingForFolder) always win.
 */
export function mergeFolderRecords(currentRecords = {}, fetchedRecords = {}, pendingRecords = {}) {
  const out = { ...(fetchedRecords || {}) };
  for (const [name, cur] of Object.entries(currentRecords || {})) {
    if (!cur || typeof cur !== 'object') continue;
    const disk = out[name];
    if (!disk || Object.prototype.hasOwnProperty.call(pendingRecords || {}, name) || isLocalRecordAtLeastAsNew(cur, disk)) {
      out[name] = cur;
    }
  }
  for (const [name, rec] of Object.entries(pendingRecords || {})) {
    if (rec && typeof rec === 'object') out[name] = rec;
  }
  return out;
}

export function createQueueSession({
  state,
  writer = null,
  fetchImpl = (...args) => fetch(...args),
  getJson,
  postJson,
  createBitmap = (blob) => createImageBitmap(blob),
  hooks = {},
} = {}) {
  if (!state) throw new Error('createQueueSession requires state');
  if (typeof getJson !== 'function' || typeof postJson !== 'function') {
    throw new Error('createQueueSession requires getJson and postJson');
  }

  let folderEpoch = 0;
  let openSeq = 0;
  let switchSeq = 0;
  let listingReqCounter = 0;
  let latestListingReqId = 0;
  let switchChain = Promise.resolve();
  let pageAbort = null;
  let sampleAbort = null;

  function enqueueSwitchTask(fn) {
    const next = switchChain.then(fn, fn);
    switchChain = next.then(() => {}, () => {});
    return next;
  }

  function abortActiveGrade() {
    if (typeof hooks.abortActiveGrade === 'function') {
      hooks.abortActiveGrade();
    } else {
      state.gradeAbort?.abort?.();
      state.gradeAbort = null;
      state.gradingBusy = false;
    }
  }

  function beginSwitchSideEffects({ clearRecords = true } = {}) {
    folderEpoch += 1;
    openSeq += 1;
    if (pageAbort) {
      pageAbort.abort();
      pageAbort = null;
    }
    if (sampleAbort) {
      sampleAbort.abort();
      sampleAbort = null;
    }
    hooks.cancelAutoNext?.({ silent: true });
    state.autoNextSuppressedForRun = false;
    abortActiveGrade();
    if (clearRecords) state.gradeRecords = {};
    state.pageNeedsRecheck = false;
    return folderEpoch;
  }

  function isOpenTokenValid(token) {
    if (!token) return false;
    if (token.folderEpoch !== folderEpoch || token.openSeq !== openSeq) return false;
    if (hooks.getActiveFolderKey() !== token.folderKey) return false;
    if (token.applied) {
      if (state.activeFileKey !== token.fileKey) return false;
      if (state.activeSourceKind !== token.sourceKind) return false;
      if (Number(state.activeFileMtime || 0) !== Number(token.mtimeMs || 0)) return false;
    }
    return true;
  }

  function makePageToken() {
    return {
      folderEpoch,
      openSeq,
      folderKey: hooks.getActiveFolderKey(),
      sourceKind: state.activeSourceKind,
      fileKey: state.activeFileKey,
      name: state.activeFileName,
      mtimeMs: state.activeFileMtime || 0,
      side: state.activeScanMeta?.matchedSide || '',
      paperNumber: state.activeScanMeta?.paperNumber ?? null,
      templateId: state.activeResolvedTemplateId || '',
      rotation: state.paperRotation || 0,
    };
  }

  function isPageTokenCurrent(token) {
    if (!token || token.folderEpoch !== folderEpoch || token.openSeq !== openSeq) return false;
    if (hooks.getActiveFolderKey() !== token.folderKey) return false;
    if (state.activeSourceKind !== token.sourceKind || state.activeFileKey !== token.fileKey) return false;
    if (state.activeFileName !== token.name || Number(state.activeFileMtime || 0) !== Number(token.mtimeMs || 0)) {
      return false;
    }
    const side = state.activeScanMeta?.matchedSide || '';
    const paper = state.activeScanMeta?.paperNumber ?? null;
    if (side !== token.side || paper !== token.paperNumber) return false;
    return true;
  }

  function invalidateCurrentPageToken() {
    openSeq += 1;
    if (pageAbort) {
      pageAbort.abort();
      pageAbort = null;
    }
  }

  async function hydrateFolderPersistentState(folderKey = hooks.getActiveFolderKey()) {
    const epoch = folderEpoch;
    try {
      const recRes = await getJson('/api/folder/records?folderKey=' + encodeURIComponent(folderKey));
      if (epoch !== folderEpoch || hooks.getActiveFolderKey() !== folderKey) return false;
      // Keep the revision with the exact server snapshot, never with unrelated
      // pending edits or an older visible page during a background refresh.
      for (const [name, version] of Object.entries(recRes?.versions || {})) {
        if (Object.hasOwn(recRes.records, name)) recRes.records[name].recordVersion = version;
      }
      const pending = writer?.pendingForFolder ? writer.pendingForFolder(folderKey) : {};
      state.gradeRecords = mergeFolderRecords(state.gradeRecords, recRes?.records || {}, pending);
      hooks.analyzeActivePaper?.();
      hooks.renderFolderQueue?.();
      hooks.renderPaperMetaStrip?.();
      hooks.updateAppStatusBadge?.();
      return true;
    } catch {
      // Non-blocking fallback (records already in memory / writer remain visible)
      return false;
    }
  }

  function checkActiveSourceShiftOnRefresh(previousMeta) {
    if (state.pageNeedsRecheck) return;
    if (state.activeSourceKind !== 'folder' || !state.activeFileName) return;
    const queue = hooks.getActiveQueueFiles();
    const freshItem = queue.find((f) => f.key === state.activeFileKey) || queue.find((f) => f.name === state.activeFileName);
    let reason = '';
    if (!freshItem) {
      reason = `当前文件“${state.activeFileName}”已不在扫描列表中，请重新选择页面并核对。`;
    } else if (Number(freshItem.mtimeMs || 0) !== Number(state.activeFileMtime || 0)) {
      reason = `当前页源图已在磁盘更新（${state.activeFileName}），已停止旧图在评任务；请重新点击该页载入并核对后再评分。`;
    } else if (previousMeta && hooks.getScanMetaForItem) {
      const meta = hooks.getScanMetaForItem(freshItem);
      const oldPair = previousMeta.pairing;
      if (
        meta &&
        (meta.matchedSide !== previousMeta.matchedSide ||
          meta.paperNumber !== previousMeta.paperNumber ||
          (oldPair?.partner && (oldPair.partner !== meta.pairing?.partner ||
            oldPair.partnerMtimeMs !== meta.pairing?.partnerMtimeMs)))
      ) {
        reason = `“${state.activeFileName}”的面次、序号或配对页已变化，已停止在评任务。请重新点击该页载入并核对。`;
      }
    }
    if (reason) {
      invalidateCurrentPageToken();
      hooks.cancelAutoNext?.({ silent: true });
      abortActiveGrade();
      state.pageNeedsRecheck = true;
      hooks.onPageNeedsRecheck?.(reason);
      hooks.renderFolderQueue?.();
      hooks.updatePreviewUi?.();
    }
  }

  async function applyFolderListing(
    listing,
    { autoOpenFirst = false, announceNew = false, expectedEpoch = folderEpoch, switchedAlready = false } = {},
  ) {
    if (!listing || expectedEpoch !== folderEpoch) return null;
    const prevNames = new Set(state.folder.files.map((f) => f.name));
    const prevConfigured = state.folder.configured;
    const prevPath = state.folder.folderPath;
    const previousMeta = state.activeScanMeta;
    const nextPath = listing.folderPath || '';

    const folderChanged = !prevConfigured || prevPath !== nextPath;
    if (folderChanged && !switchedAlready) {
      beginSwitchSideEffects({ clearRecords: true });
    }
    const epoch = folderEpoch;

    state.folder = {
      configured: Boolean(listing.configured),
      missing: Boolean(listing.missing),
      error: listing.error || '',
      folderPath: nextPath,
      displayPath: listing.displayPath || '',
      folderName: listing.folderName || '',
      sortOrder: listing.sortOrder || state.config?.scanner?.sortOrder || 'name-asc',
      unsupportedCount: Number(listing.unsupportedCount) || 0,
      files: Array.isArray(listing.files) ? listing.files : [],
    };

    hooks.onFolderListing?.(listing);
    if (state.folder.configured && !state.folder.missing) {
      state.localQueue = [];
      if (folderChanged || switchedAlready) hooks.prepareRealTemplates?.();
    }

    if (epoch !== folderEpoch) return null;
    if (state.folder.displayPath) hooks.setFolderInputValue?.(state.folder.displayPath);

    hooks.analyzeActivePaper?.();
    hooks.renderFolderQueue?.();
    hooks.updatePreviewUi?.();
    hooks.renderFolderDiagnostics?.();

    if (state.folder.configured && !state.folder.missing && (folderChanged || switchedAlready)) {
      // Explicit folder selections clear records even when reselecting the same path.
      const loaded = await hydrateFolderPersistentState(hooks.getActiveFolderKey());
      if (epoch !== folderEpoch) return null;
      if (!loaded) {
        hooks.onStatus?.('未能读取已保存的成绩，请重新选择目录后再阅卷。', 'error');
        return null;
      }
      hooks.renderFolderQueue?.();
      hooks.updatePreviewUi?.();
    }

    if (!folderChanged) {
      checkActiveSourceShiftOnRefresh(previousMeta);
    }

    const addedFiles =
      prevConfigured && prevPath === state.folder.folderPath
        ? state.folder.files.filter((f) => !prevNames.has(f.name))
        : [];

    if (announceNew && addedFiles.length > 0) {
      hooks.onStatus?.(
        `扫描文件夹新增 ${addedFiles.length} 页高清试卷（当前共 ${state.folder.files.length} 份）`,
        'ok',
      );
      if (state.activeSourceKind === 'none') {
        const target = hooks.getActiveQueueFiles().find((f) => f.name === addedFiles[0].name);
        if (target) {
          await openQueueItem(target);
          return epoch === folderEpoch ? listing : null;
        }
      }
    }

    if (autoOpenFirst && state.folder.files.length > 0 && epoch === folderEpoch) {
      const queue = hooks.getActiveQueueFiles();
      const firstUngraded = queue.find((f) => !hooks.getCachedEntryForQueueItem(f)) || queue[0];
      if (firstUngraded) {
        await openQueueItem(firstUngraded);
        if (epoch !== folderEpoch) return null;
      }
    }
    return epoch === folderEpoch ? listing : null;
  }

  async function refreshFolderFiles({ silent = false, autoOpenFirst = false } = {}) {
    const epoch = folderEpoch;
    const reqId = ++listingReqCounter;
    latestListingReqId = reqId;
    try {
      const sort = 'name-asc';
      const listing = await getJson(`/api/folder/files?sort=${encodeURIComponent(sort)}`);
      if (epoch !== folderEpoch || reqId !== latestListingReqId) return null;
      const applied = await applyFolderListing(listing, {
        autoOpenFirst,
        announceNew: silent,
        expectedEpoch: epoch,
      });
      if (!applied || epoch !== folderEpoch || reqId !== latestListingReqId) return null;
      if (!silent && listing.configured && !listing.missing) {
        hooks.onStatus?.(`已刷新扫描文件夹：共检测到 ${listing.totalCount ?? listing.files?.length ?? 0} 页高清试卷`, 'ok');
      }
      return applied;
    } catch (err) {
      if (!silent && epoch === folderEpoch && reqId === latestListingReqId) {
        hooks.onStatus?.(`读取扫描文件夹失败：${err.message}`, 'error');
      }
      return null;
    }
  }

  async function openFolderByPath(folderPath, { autoOpenFirst = true } = {}) {
    const trimmed = String(folderPath || '').trim();
    if (!trimmed) {
      hooks.onStatus?.('请输入或选择扫描仪输出文件夹路径', 'error');
      return false;
    }
    const intent = ++switchSeq;
    return enqueueSwitchTask(async () => {
      if (intent !== switchSeq) return false;
      hooks.onStatus?.('正在打开扫描文件夹…', 'busy');
      try {
        const res = await postJson('/api/folder/select', {
          folderPath: trimmed,
          sortOrder: state.config?.scanner?.sortOrder || 'name-asc',
        });
        if (intent !== switchSeq) return false;
        const epoch = beginSwitchSideEffects({ clearRecords: true });
        if (typeof hooks.acceptConfig === 'function') hooks.acceptConfig(res, { nested: true, source: 'folder-select' });
        else if (res.config) state.config = res.config;
        hooks.renderSettingsForm?.();
        const applied = await applyFolderListing(res.folder, { autoOpenFirst, switchedAlready: true, expectedEpoch: epoch });
        if (!applied || intent !== switchSeq || epoch !== folderEpoch) return false;
        const total = res.folder.totalCount ?? res.folder.files?.length ?? 0;
        hooks.onStatus?.(
          total > 0
            ? `已打开扫描文件夹“${res.folder.folderName}”，共 ${total} 页高清试卷`
            : `已打开扫描文件夹“${res.folder.folderName}”，当前为空，等待扫描仪输出图片…`,
          'ok',
        );
        return true;
      } catch (err) {
        if (intent === switchSeq) hooks.onStatus?.(`打开文件夹失败：${err.message}`, 'error');
        return false;
      }
    });
  }

  async function pickFolderViaDialog({ autoOpenFirst = true } = {}) {
    const intent = ++switchSeq;
    return enqueueSwitchTask(async () => {
      if (intent !== switchSeq) return false;
      hooks.onStatus?.('请在弹出的系统窗口中选择扫描仪输出文件夹…', 'busy');
      try {
        const res = await postJson('/api/folder/pick', {});
        if (intent !== switchSeq) return false;
        if (res.cancelled) {
          hooks.onStatus?.('已取消选择文件夹', 'info');
          return false;
        }
        const epoch = beginSwitchSideEffects({ clearRecords: true });
        if (typeof hooks.acceptConfig === 'function') hooks.acceptConfig(res, { nested: true, source: 'folder-select' });
        else if (res.config) state.config = res.config;
        hooks.renderSettingsForm?.();
        const applied = await applyFolderListing(res.folder, { autoOpenFirst, switchedAlready: true, expectedEpoch: epoch });
        if (!applied || intent !== switchSeq || epoch !== folderEpoch) return false;
        const total = res.folder.totalCount ?? res.folder.files?.length ?? 0;
        hooks.onStatus?.(
          total > 0
            ? `已连接扫描文件夹“${res.folder.folderName}”，共 ${total} 页高清试卷`
            : `已连接扫描文件夹“${res.folder.folderName}”，等待扫描仪写入高清试卷图片…`,
          'ok',
        );
        return true;
      } catch (err) {
        if (intent === switchSeq) hooks.onStatus?.(err.message, 'error');
        return false;
      }
    });
  }

  async function openQueueItem(item, { autoGrade = false } = {}) {
    if (!item) return false;
    sampleAbort?.abort();
    pageAbort?.abort();
    const ctrl = new AbortController();
    pageAbort = ctrl;

    hooks.cancelAutoNext?.({ silent: true });
    state.autoNextSuppressedForRun = false;
    abortActiveGrade();
    state.pageNeedsRecheck = false;

    const seq = ++openSeq;
    const token = {
      folderEpoch,
      openSeq: seq,
      folderKey: hooks.getActiveFolderKey(),
      sourceKind: item.sourceKind,
      fileKey: item.key || `${item.sourceKind}:${item.name}`,
      name: item.name,
      mtimeMs: item.mtimeMs || 0,
      applied: false,
    };

    try {
      hooks.onStatus?.(`正在读取高清扫描件：${item.name}…`, 'busy');
      let blob;
      if (item.sourceKind === 'folder') {
        const expected = new URLSearchParams({
          folder: token.folderKey,
          mtime: String(item.mtimeMs),
        });
        const sep = item.url.includes('?') ? '&' : '?';
        const res = await fetchImpl(item.url + sep + expected.toString(), { signal: ctrl.signal });
        if (!isOpenTokenValid(token)) return false;
        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          if (!isOpenTokenValid(token)) return false;
          throw new Error(errData.error || `读取图片失败 (HTTP ${res.status})`);
        }
        blob = await res.blob();
      } else if (item.file) {
        blob = item.file;
      } else {
        throw new Error('找不到图片数据');
      }

      if (!isOpenTokenValid(token)) return false;
      const bitmap = await createBitmap(blob);
      if (!isOpenTokenValid(token)) {
        bitmap?.close?.();
        return false;
      }

      const leavingSample = state.activeSourceKind === 'sample';
      if (leavingSample) hooks.prepareRealTemplates?.();
      hooks.setLoadedBitmap(bitmap, {
        sourceKind: item.sourceKind,
        key: token.fileKey,
        name: item.name,
        size: item.size || blob.size || 0,
        mtimeMs: item.mtimeMs,
      });
      token.applied = true;
      hooks.analyzeActivePaper?.();
      if (!isOpenTokenValid(token)) return false;

      const cached = hooks.getCachedEntryForQueueItem(item);
      hooks.renderFolderQueue?.();
      hooks.scrollActiveQueueIntoView?.();

      if (cached) {
        hooks.restoreCachedGrading(cached);
        return isOpenTokenValid(token);
      }

      hooks.setStageMode('preview');
      hooks.updatePreviewUi?.();

      if (autoGrade && !leavingSample && hooks.canAutoGrade?.() !== false && state.view === 'grade') {
        await hooks.gradeCurrentPaper?.();
        return isOpenTokenValid(token);
      }
      if (isOpenTokenValid(token)) {
        const tplStr = hooks.getAutoTemplateHint?.() || '';
        const w = state.paperCanvas?.width || 0;
        const h = state.paperCanvas?.height || 0;
        hooks.onStatus?.(
          `已载入高清原图：${item.name}${tplStr}（${w} × ${h}），按 Space 或点击“开始阅卷”。`,
          'ok',
        );
      }
      return isOpenTokenValid(token);
    } catch (err) {
      if (ctrl.signal.aborted || !isOpenTokenValid(token)) return false;
      hooks.onStatus?.(`加载试卷失败：${err.message}`, 'error');
      return false;
    }
  }

  async function loadLocalPaperFiles(fileList) {
    const files = Array.from(fileList || []).filter((f) => f && String(f.type || '').startsWith('image/'));
    if (!files.length) return false;
    switchSeq += 1;
    const epoch = beginSwitchSideEffects({ clearRecords: true });
    state.localQueue = files.map((file, idx) => ({
      id: `${Date.now().toString(36)}-${idx}`,
      name: file.name,
      file,
      size: file.size,
      mtimeMs: file.lastModified || Date.now(),
    }));
    state.folder.configured = false;
    state.folder.missing = false;
    state.folder.files = [];
    hooks.prepareRealTemplates?.();

    await hydrateFolderPersistentState('__local__');
    if (epoch !== folderEpoch) return false;
    hooks.renderFolderQueue?.();
    const queue = hooks.getActiveQueueFiles();
    if (queue[0]) return openQueueItem(queue[0]);
    return true;
  }

  async function loadSamplePaper() {
    const intent = ++switchSeq;
    // Immediately supersede in-flight page opens so they cannot overwrite the sample
    openSeq += 1;
    if (pageAbort) {
      pageAbort.abort();
      pageAbort = null;
    }
    sampleAbort?.abort();
    const ctrl = new AbortController();
    sampleAbort = ctrl;
    hooks.cancelAutoNext?.({ silent: true });

    try {
      hooks.onStatus?.('正在载入目录内置化学手写示例页…', 'busy');
      const res = await fetchImpl('/api/samples/chemistry-handwritten-page', { signal: ctrl.signal });
      if (!res.ok) throw new Error('无法读取示例卷图片');
      const blob = await res.blob();
      if (ctrl.signal.aborted || intent !== switchSeq) return false;
      const bitmap = await createBitmap(blob);
      if (ctrl.signal.aborted || intent !== switchSeq) {
        bitmap?.close?.();
        return false;
      }

      // The sample doesn't replace the queue. Keep its saved/manual grades.
      const epoch = beginSwitchSideEffects({ clearRecords: false });
      hooks.setLoadedBitmap(bitmap, {
        sourceKind: 'sample',
        key: 'sample:chemistry-handwritten-page',
        name: '示例卷·化学18(4).png',
        mtimeMs: 1,
        rotation: 0,
      });
      hooks.selectSampleTemplate?.();
      hooks.setStageMode('preview');
      hooks.updatePreviewUi?.();
      if (epoch !== folderEpoch || intent !== switchSeq) return false;
      hooks.onStatus?.('已加载化学 18(4) 示例卷。可离线查看；在线试批需要连接模型。', 'ok');
      return true;
    } catch (err) {
      if (ctrl.signal.aborted || intent !== switchSeq) return false;
      hooks.onStatus?.(err.message || '无法读取示例卷图片', 'error');
      return false;
    }
  }

  return {
    openQueueItem,
    applyFolderListing,
    refreshFolderFiles,
    openFolderByPath,
    pickFolderViaDialog,
    loadLocalPaperFiles,
    loadSamplePaper,
    hydrateFolderPersistentState,
    makePageToken,
    isPageTokenCurrent,
    isOpenTokenValid,
    invalidateCurrentPageToken,
    beginSwitchSideEffects,
    getFolderEpoch: () => folderEpoch,
    getDebugState: () => ({ folderEpoch, openSeq, switchSeq, listingReqCounter, latestListingReqId }),
  };
}
