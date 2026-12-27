import { checkSavesBeforeAction } from "../grading/save-check.js";
import { buildRestorePlan } from "../grading/record-codec.js";
import { dailyReviewRows, paperReviewRows } from "./review-rows.js";

const stale = () => new Error("目录、卷面或成绩已变化，请重新打开集中复核。");
const conflict = () => new Error("本页与已保存成绩不一致，请先记下未保存的改分，刷新页面核对。");

function checkReady(deps, view) {
  const { state, getElement: $ } = deps;
  if (state.view !== view) throw stale();
  if (state.gradingBusy || state.dailyBusy || deps.questionBusy || deps.gradingSession.getActiveRun() ||
      $("paperBatchDialog")?.open || $("firstPaperDialog")?.open)
    throw new Error("正在批阅或保存，请稍后再复核。");
  if (view === "grade" && state.stageMode === "inline-edit")
    throw new Error("请先完成或取消切分调整。");
}

function gradeScope(deps) {
  const scanner = deps.state.config?.scanner || {};
  return JSON.stringify([deps.getActiveFolderKey(), deps.getQueueController().makePageToken().folderEpoch,
    deps.getElement("activeTemplateSelect")?.value, scanner.firstSide, scanner.frontTemplateId,
    scanner.backTemplateId]);
}

export function reviewSnapshot(deps, view) {
  checkReady(deps, view);
  if (view === "daily") {
    const { pages, records, folder, revision, busy, inkHints } = deps.navigation.getDailyReviewState();
    if (busy) throw new Error("逐空批阅忙碌中，请稍后再复核。");
    return {
      view, scope: JSON.stringify([folder, revision]), revision,
      rows: pages.flatMap((page) => dailyReviewRows(page, records.get(page.name), inkHints?.get(page.name))),
    };
  }
  return {
    view, scope: gradeScope(deps),
    rows: deps.getActiveQueueFiles().flatMap((page) =>
      paperReviewRows(page, deps.getCachedEntryForQueueItem(page), deps.state.templates,
        deps.paperInk?.hints(page))),
  };
}

function sameRow(rows, target) {
  return rows.some((row) => row.index === target.index && row.name === target.name &&
    JSON.stringify(row) === JSON.stringify(target));
}

// A single page can have several template caches. A version alone describes the
// file, so also compare the entire set of scores before restoring its editor.
function matchesRecord(record, cached, templates) {
  if (!record || (record.templateId || "") !== (cached.templateId || "")) return false;
  const { questions, resultsById, manualScoresById } = buildRestorePlan(cached, { templates });
  return record.questions.length === questions.length && record.questions.every((q, i) => {
    const def = questions[i];
    return (!q.id || q.id === def.id) && Number(q.maxScore) === Number(def.maxScore) &&
      (q.score ?? null) === (resultsById[def.id]?.score ?? null) &&
      (q.manualScore ?? null) === (manualScoresById[def.id] ?? null);
  });
}

export async function openReviewTarget(deps, snapshot, target, close) {
  const { view, scope } = snapshot;
  checkReady(deps, view);
  if (view === "daily") {
    const current = reviewSnapshot(deps, view);
    if (current.scope !== scope || !sameRow(current.rows, target)) throw stale();
    return deps.navigation.openDailyReviewItem(target.name, target.id, snapshot.revision, () => {
      checkReady(deps, view);
      close();
    });
  }
  const { state, scoreOverlay, recordWriter: writer } = deps;
  const queue = deps.getQueueController();
  const folderKey = deps.getActiveFolderKey(), fileName = target.name;
  function currentPage() {
    checkReady(deps, view);
    if (scope !== gradeScope(deps)) throw stale();
    const matches = deps.getActiveQueueFiles().filter((page) => page.name === fileName);
    if (matches.length !== 1) throw stale();
    const page = matches[0];
    const cached = deps.getCachedEntryForQueueItem(page);
    if (!sameRow(paperReviewRows(page, cached, state.templates, deps.paperInk?.hints(page)), target)) throw stale();
    return { page, cached };
  }

  currentPage();
  if (writer.hasConflict(folderKey, fileName)) throw conflict();
  const check = await checkSavesBeforeAction({
    writer, getContext: () => ({ ...queue.makePageToken(), version: writer.version() }),
  });
  if (!check.ok) throw new Error("成绩尚未保存或页面已切换，请核对后重试。");
  currentPage();
  const { record, version } = await deps.apiJson(
    "/api/folder/records?" + new URLSearchParams({ folderKey, fileName }));
  if (!check.isStillCurrent()) throw stale();
  const { page, cached } = currentPage();
  const bound = cached.record?.recordVersion || writer.savedVersion(folderKey, fileName);
  if (!version || version !== bound || record?.fileName !== fileName ||
      record.mtimeMs !== Math.round(page.mtimeMs) || !matchesRecord(record, cached, state.templates))
    throw conflict();
  if (target.inkId && !sameRow(paperReviewRows(page,
    { fromPersistedRecord: true, record }, state.templates, deps.paperInk?.hints(page)), target))
    throw conflict();

  // Re-open even the current page when the queue has a fresher saved revision.
  const same = state.activeFileKey === page.key && state.stageMode === "graded" &&
    state.activeFileMtime === page.mtimeMs && !state.pageNeedsRecheck &&
    writer.savedVersion(folderKey, fileName) === version;
  if (!same && !(await queue.open(page, { autoGrade: false }))) throw stale();
  currentPage();
  const item = scoreOverlay.items[target.index];
  if (state.activeFileKey !== page.key || state.stageMode !== "graded" ||
      writer.savedVersion(folderKey, fileName) !== version || !item ||
      item.questionDef.id !== target.id ||
      scoreOverlay.questionTone(item) !== (target.inkId ? "full" : "warn") ||
      (target.inkId && (Number.isFinite(item.manualScore) ||
        item.result?.transcription !== record.questions[target.index].transcription))) throw stale();
  close();
  state.detailPaneCollapsed = false;
  deps.syncDetailPaneUi();
  scoreOverlay.setFilter(target.inkId ? "all" : "unresolved", { persist: false, notify: false });
  scoreOverlay.selectQuestion(target.id, { scrollCard: true });
  scoreOverlay.layerEl?.querySelector(".q-region.selected")?.scrollIntoView({ block: "center" });
  const card = scoreOverlay.detailListEl?.querySelector(".q-detail-card.selected");
  const note = target.inkId && card && [...card.querySelectorAll(".paper-ink-note")]
    .find(el => el.dataset.inkId === target.inkId);
  if (note) {
    note.scrollIntoView({ block: "center" });
    note.querySelector("button").focus({ preventScroll: true });
  } else if (card) {
    card.tabIndex = -1;
    card.focus({ preventScroll: true });
  }
  deps.setStatus(target.location + " · " + target.question +
    (target.inkId ? "，仅提示笔迹分歧，原分保留。" : "，定分后可从「集中复核」继续。"), "info");
}
