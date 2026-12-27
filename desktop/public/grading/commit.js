// Commit coordinator between whole-paper runs, manual overrides and recordWriter.
// Ensures failed regrades never delete or overwrite committed records, and successful
// regrades replace atomically with merged draft manual edits.

function clone(value) {
  return value === undefined || value === null ? value ?? null : structuredClone(value);
}

function manualCountFromRecord(record, cacheEntry) {
  if (Array.isArray(record?.questions)) {
    return record.questions.filter((q) => Number.isFinite(q.manualScore)).length;
  }
  if (cacheEntry?.manualScoresById) {
    return Object.values(cacheEntry.manualScoresById).filter((v) => Number.isFinite(v)).length;
  }
  return 0;
}

export function computeTotalsFromQuestions(questions = []) {
  let earned = 0;
  let max = 0;
  let unresolved = 0;
  let fullCount = 0;
  let partialCount = 0;
  let zeroCount = 0;
  let manualCount = 0;
  for (const q of questions) {
    const m = Number(q.maxScore) || 0;
    max += m;
    if (Number.isFinite(q.manualScore)) manualCount += 1;
    const eff = Number.isFinite(q.manualScore) ? q.manualScore : Number.isFinite(q.score) ? q.score : null;
    if (Number.isFinite(eff)) {
      earned += eff;
      if (eff >= m) fullCount += 1;
      else if (eff === 0) zeroCount += 1;
      else partialCount += 1;
    } else {
      unresolved += 1;
    }
  }
  const earnedR = Math.round(earned * 10) / 10;
  const maxR = Math.round(max * 10) / 10;
  return {
    earned: earnedR,
    max: maxR,
    rate: maxR > 0 && unresolved === 0 ? Math.round((earnedR / maxR) * 1000) / 10 : null,
    totalCount: questions.length,
    doneCount: questions.length,
    unresolved,
    fullCount,
    partialCount,
    zeroCount,
    manualCount,
  };
}

export function createCommitCoordinator({
  writer,
  getContextIdentity,
  isPageTokenCurrent,
  getCommitted,
  fetchServerRecord,
  fetchRegradeSnapshot,
  hooks = {},
} = {}) {
  if (!writer) throw new Error('createCommitCoordinator requires writer');
  let activeDraft = null;
  const draftsByRun = new Map();
  const dirtyByKey = new Map(); // key -> { record, reason, conflict }
  let preparing = false;

  const keyOf = (folderKey, fileName) => `${folderKey}\0${fileName}`;

  function markDirty(folderKey, fileName, record, reason, conflict = false) {
    dirtyByKey.set(keyOf(folderKey, fileName), { folderKey, fileName, record: clone(record), reason, conflict });
    hooks.onDirtyChange?.(true);
  }

  function clearDirtyForFile(folderKey, fileName) {
    dirtyByKey.delete(keyOf(folderKey, fileName));
    hooks.onDirtyChange?.(dirtyByKey.size > 0 || writer.hasPending());
  }

  function isDraftActive() {
    return Boolean(activeDraft && activeDraft.active);
  }

  async function prepareRegrade() {
    if (preparing) return { ok: false, reason: 'busy' };
    preparing = true;
    try {
      const identity = getContextIdentity();
      const flushOk = await writer.flush().catch(() => false);
      if (flushOk !== true) {
        hooks.setStatus?.('旧评分记录尚未保存成功，已取消重评并停留在本页（旧成绩保留）。', 'error');
        return { ok: false, reason: 'save_failed' };
      }
      if (isPageTokenCurrent && !isPageTokenCurrent(identity.pageToken)) {
        return { ok: false, reason: 'context_changed' };
      }

      // The folder may have been reselected or edited by another window.
      // Authorize only the revision observed after our pending writes drained.
      let snapshot;
      if (identity.fileName && fetchRegradeSnapshot) {
        const writerVersion = writer.version?.();
        try {
          snapshot = await fetchRegradeSnapshot(identity.folderKey, identity.fileName);
          if (!snapshot?.version || !Object.hasOwn(snapshot, 'record')) throw new Error('快照不可用');
        } catch {
          hooks.setStatus?.('无法核对已保存的成绩，已取消本次阅卷。请检查本地存储或重启阅卷服务后重试。', 'error');
          return { ok: false, reason: 'read_failed' };
        }
        const current = getContextIdentity();
        if (
          (isPageTokenCurrent && !isPageTokenCurrent(identity.pageToken)) ||
          identity.templateChoice !== current.templateChoice || identity.rotation !== current.rotation ||
          writer.version?.() !== writerVersion || writer.hasPending?.()
        ) {
          hooks.setStatus?.('核对期间页面或成绩已变化，请重新开始阅卷。', 'info');
          return { ok: false, reason: 'context_changed' };
        }
      }
      const committed = getCommitted() || {};
      const previousRecord = clone(snapshot ? snapshot.record : committed.record);
      let previousCacheEntry = clone(committed.cacheEntry);
      if (snapshot && JSON.stringify(previousRecord) !== JSON.stringify(committed.record)) {
        previousCacheEntry = previousRecord?.questions?.length &&
          (!previousRecord.mtimeMs || previousRecord.mtimeMs === identity.mtimeMs)
          ? {
              fromPersistedRecord: true, record: { ...previousRecord, recordVersion: snapshot.version }, name: identity.fileName,
              mtimeMs: identity.mtimeMs, templateId: previousRecord.templateId,
              templateName: previousRecord.templateName, totalMs: previousRecord.totalMs,
            }
          : null;
      }
      const manualCount = manualCountFromRecord(previousRecord, previousCacheEntry);
      if (manualCount > 0) {
        const confirmed = await hooks.confirmManualOverwrite?.(manualCount);
        if (!confirmed) return { ok: false, reason: 'cancelled' };
        if (isPageTokenCurrent && !isPageTokenCurrent(identity.pageToken)) {
          return { ok: false, reason: 'context_changed' };
        }
      }

      const draft = {
        identity,
        ...(snapshot ? { recordGuard: { version: snapshot.version, confirmManualOverwrite: manualCount > 0 } } : {}),
        previousCacheEntry,
        previousRecord,
        manualEdits: new Map(),
        editCounter: 0,
        active: true,
        dirty: false,
        startedAtIso: new Date().toISOString(),
        runSeq: null,
      };
      activeDraft = draft;
      return { ok: true, draft };
    } finally {
      preparing = false;
    }
  }

  function bindRunDraft(run, draft) {
    if (!draft) return;
    draft.runSeq = run.runSeq;
    if (draft.recordGuard) run.recordGuard = draft.recordGuard;
    draft.active = true;
    draftsByRun.set(run.runSeq, draft);
    activeDraft = draft;
  }

  function handleManualOverride(qId, manualScore) {
    if (activeDraft && activeDraft.active) {
      const draft = activeDraft;
      draft.editCounter += 1;
      draft.manualEdits.set(qId, {
        value: Number.isFinite(manualScore) ? manualScore : null,
        version: draft.editCounter,
      });
      draft.dirty = true;
      return { draft: true };
    }
    return { draft: false };
  }

  function buildMergedRecord(run, draft) {
    const edits = draft?.manualEdits || new Map();
    const questions = run.questions.map((q) => {
      const r = run.resultsById?.[q.id];
      const edit = edits.get(q.id);
      const manualScore = edit && Number.isFinite(edit.value) ? edit.value : null;
      return {
        id: q.id,
        question: q.question,
        title: q.title || '',
        maxScore: Number(q.maxScore) || 0,
        scoreStep: Number(q.scoreStep || 1),
        box: q.box ? { ...q.box } : null,
        score: Number.isFinite(r?.score) ? r.score : null,
        manualScore,
        status: r?.status || (Number.isFinite(manualScore) ? 'manual' : 'needs_review'),
        shortReason: r?.shortReason || '',
        fullReason: r?.fullReason || '',
        transcription: r?.transcription || '',
        route: r?.route || '',
        pointSummary: r?.pointComparison?.summary || '',
      };
    });

    return {
      fileName: run.fileName,
      mtimeMs: run.mtimeMs || 0,
      pageSide: run.pageSide || '',
      ...(run.pairing ? { pairing: run.pairing } : {}),
      templateId: run.templateId || '',
      templateName: run.templateName || 'AI 自动切分试卷',
      totalMs: run.totalMs || null,
      questions,
    };
  }

  function buildCacheForRun(run, record) {
    const manualScoresById = {};
    for (const q of record.questions) {
      if (Number.isFinite(q.manualScore)) manualScoresById[q.id] = q.manualScore;
    }
    return {
      name: run.fileName,
      mtimeMs: run.mtimeMs || 0,
      templateId: record.templateId || '',
      pageSide: record.pageSide,
      templateName: record.templateName || '',
      questions: record.questions.map((q) => ({ ...q, box: q.box ? { ...q.box } : q.box })),
      items: run.items || record.questions,
      resultsById: { ...(run.resultsById || {}) },
      manualScoresById,
      totals: computeTotalsFromQuestions(record.questions),
      totalMs: record.totalMs || null,
    };
  }

  function publishCommitted(run, record, cacheEntry, { includeServerTimestamp = false } = {}) {
    const finalRecord = includeServerTimestamp ? record : { ...record, updatedAt: new Date().toISOString() };
    const cacheKey = hooks.buildCacheKey
      ? hooks.buildCacheKey(run)
      : `${run.folderKey}:${run.sourceKind}:${run.fileName}:${run.mtimeMs}:${run.templateChoice || run.templateId}`;
    hooks.setCacheEntry?.(cacheKey, cacheEntry);
    hooks.setMemoryRecord?.(run.folderKey, run.fileName, finalRecord);
  }

  function hasForeignManualScores(serverRec, localRecord) {
    if (!Array.isArray(serverRec?.questions)) return false;
    const localById = new Map(localRecord.questions.map((q) => [String(q.id), q.manualScore]));
    for (const sq of serverRec.questions) {
      if (!Number.isFinite(sq.manualScore)) continue;
      const localVal = localById.get(String(sq.id));
      if (localVal !== sq.manualScore) return true;
    }
    return false;
  }

  async function safeFetchServerRecord(folderKey, fileName) {
    if (typeof fetchServerRecord !== 'function') return null;
    try {
      return await fetchServerRecord(folderKey, fileName);
    } catch {
      return null;
    }
  }

  async function handleWholeRunComplete(run, completeEvent, { viewMatches = true } = {}) {
    void viewMatches;
    const draft = draftsByRun.get(run.runSeq) || activeDraft;
    draftsByRun.delete(run.runSeq);
    if (activeDraft === draft) activeDraft = null;
    if (draft) draft.active = false;

    const draftEditsCount = draft?.manualEdits.size || 0;
    const record = buildMergedRecord(run, draft);
    record.totalMs = completeEvent?.summary?.totalMs ?? record.totalMs ?? null;
    const cacheEntry = buildCacheForRun(run, record);
    const serverPersisted = completeEvent?.persisted === true && !completeEvent?.persistError;

    if (serverPersisted && draftEditsCount === 0) {
      writer.bindSavedVersion?.(run.folderKey, run.fileName, completeEvent.recordVersion);
      publishCommitted(run, record, cacheEntry);
      clearDirtyForFile(run.folderKey, run.fileName);
      return { committed: true, extraPost: false, mode: 'server_persisted' };
    }

    // Server did not confirm save OR draft has manual overrides: coordinate read-back before write.
    const needReadBack = !serverPersisted;
    const serverRec = needReadBack ? await safeFetchServerRecord(run.folderKey, run.fileName) : null;

    if (serverRec && draft) {
      const serverTime = Date.parse(serverRec.updatedAt || '');
      const startTime = Date.parse(draft.startedAtIso || '');
      const serverNewerThanRun = Number.isFinite(serverTime) && Number.isFinite(startTime) && serverTime > startTime;
      if (serverNewerThanRun && hasForeignManualScores(serverRec, record)) {
        // Ambiguous version conflict (old server lacks request versions): keep local draft, never auto-overwrite.
        publishCommitted(run, record, cacheEntry);
        markDirty(run.folderKey, run.fileName, record, 'ambiguous_conflict', true);
        hooks.setStatus?.(
          '检测到服务端记录在本轮期间更新且无法确认版本归属，本地草稿已保留在页面内存，请核对后再确认保存。',
          'error',
        );
        return { committed: false, dirty: true, conflict: true };
      }
    }

    // An in-flight manual edit needs a second save. Guard it against edits
    // after the service commit, or against the original revision on retry.
    const guard = serverPersisted && completeEvent.recordVersion
      ? { version: completeEvent.recordVersion }
      : draft?.recordGuard;
    writer.enqueue(run.folderKey, {
      ...record, updatedAt: new Date().toISOString(),
      ...(guard ? { recordGuard: guard } : {}),
    });
    const ok = await writer.flush().catch(() => false);
    if (ok === true) {
      publishCommitted(run, record, cacheEntry);
      clearDirtyForFile(run.folderKey, run.fileName);
      return { committed: true, extraPost: true, mode: 'client_flushed' };
    }

    publishCommitted(run, record, cacheEntry);
    if (writer.hasConflict?.(run.folderKey, run.fileName)) {
      markDirty(run.folderKey, run.fileName, record, 'record_changed', true);
      hooks.setStatus?.('其他窗口已修改本页，补写未保存。请记下本次改分，刷新页面核对后重新录入。', 'error');
      return { committed: false, dirty: true, conflict: true };
    }
    markDirty(run.folderKey, run.fileName, record, 'write_failed', false);
    hooks.setStatus?.('成绩尚未保存，请重试（最新草稿已保留在页面内存与待写队列中）。', 'error');
    return { committed: false, dirty: true, conflict: false };
  }

  async function handleWholeRunFailed(run, { reason = 'error' } = {}) {
    const draft = draftsByRun.get(run.runSeq) || activeDraft;
    draftsByRun.delete(run.runSeq);
    if (activeDraft === draft) activeDraft = null;
    if (draft) draft.active = false;

    const pageToken = run.pageToken || draft?.identity?.pageToken;
    const samePage = pageToken && isPageTokenCurrent ? isPageTokenCurrent(pageToken) : true;
    if (!samePage) return { restored: false, reason: 'stale_page' };

    if (run.failureCode === 'GRADE_RECORD_CHANGED') {
      hooks.restorePreviewMode?.();
    } else if (draft?.previousCacheEntry) {
      hooks.restoreSnapshot?.(clone(draft.previousCacheEntry), { reason, readOnly: true });
    } else {
      hooks.restorePreviewMode?.();
    }
    const labels = {
      error: '请求或定位失败',
      incomplete: '评分流提前结束',
      stream_error: '评分流返回错误',
      no_questions: '未识别到题目',
      stale: '页面或旋转状态已变化',
    };
    hooks.setStatus?.(run.failureMessage || `重评未完成（${labels[reason] || reason}），已保留上次已提交成绩与人工分。`, 'error');
    return { restored: true };
  }

  async function retryPendingSave() {
    const ok = await writer.flush().catch(() => false);
    if (ok === true && !writer.hasPending()) {
      dirtyByKey.clear();
      hooks.onDirtyChange?.(false);
      return true;
    }
    return false;
  }

  async function forceSaveLocalDraft(folderKey, fileName) {
    const entry = dirtyByKey.get(keyOf(folderKey, fileName));
    if (!entry?.record) return retryPendingSave();
    writer.enqueue(folderKey, entry.record);
    const ok = await writer.flush().catch(() => false);
    if (ok === true) {
      dirtyByKey.delete(keyOf(folderKey, fileName));
      hooks.onDirtyChange?.(dirtyByKey.size > 0 || writer.hasPending());
      return true;
    }
    return false;
  }

  return {
    prepareRegrade,
    bindRunDraft,
    handleManualOverride,
    handleWholeRunComplete,
    handleWholeRunFailed,
    retryPendingSave,
    forceSaveLocalDraft,
    isDraftActive,
    isUncommittedDraftActive: isDraftActive,
    isDirty: (folderKey, fileName) => dirtyByKey.has(keyOf(folderKey, fileName)),
  };
}
