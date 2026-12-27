import { createBindingCollector } from "../shell.js";

export function showPaddingPercent(getElement) {
  const value = getElement("cfgCropPadding")?.value;
  const output = getElement("cropPaddingPercent");
  if (!output) return;
  const ratio = Number(value);
  output.textContent = value !== "" && ratio >= 0 && ratio <= 0.06
    ? `（${Number((ratio * 100).toFixed(2))}%）`
    : "（请输入 0–0.06）";
}

export async function openNextPending(deps) {
  const {
    state, getActiveQueueFiles, getCachedEntryForQueueItem, getQueueController,
    scoreOverlay, syncDetailPaneUi, cancelAutoNext, setStatus,
  } = deps;
  if (state.gradingBusy || state.dailyBusy || state.view !== "grade") return;
  cancelAutoNext({ silent: true });
  const queue = getActiveQueueFiles();
  const start = queue.findIndex((item) => item.key === state.activeFileKey);
  for (let step = 1; step <= queue.length; step++) {
    const page = queue[(start + step) % queue.length];
    if (!(getCachedEntryForQueueItem(page)?.totals?.unresolved > 0)) continue;
    const same = page.key === state.activeFileKey && state.stageMode === "graded";
    if (!same && !(await getQueueController().open(page, { autoGrade: false }))) return;
    if (state.activeFileKey !== page.key || state.stageMode !== "graded" || state.view !== "grade") return;
    const pending = scoreOverlay.items.filter((item) => scoreOverlay.questionTone(item) === "warn");
    if (!pending.length) break;
    const index = same && scoreOverlay.filter === "unresolved"
      ? pending.findIndex((item) => item.questionDef.id === scoreOverlay.selectedId) : -1;
    const target = pending[(index + 1) % pending.length];
    state.detailPaneCollapsed = false;
    syncDetailPaneUi();
    scoreOverlay.setFilter("unresolved", { persist: false, notify: false });
    scoreOverlay.selectQuestion(target.questionDef.id, { scrollCard: true });
    setStatus(`${page.name} · 本页还有 ${pending.length} 题待核，请核对后定分。`, "info");
    return;
  }
  setStatus("当前列表没有待核页。", "info");
}

export function bindWorkbenchControls(deps, win) {
  const c = createBindingCollector();
  const { getElement: $, state, syncQueuePaneUi } = deps;
  const narrow = win?.matchMedia?.("(max-width: 1200px), (max-height: 680px)");
  const syncWidth = () => {
    if (!narrow || state.queuePaneUserSet) return;
    state.queueCollapsed = narrow.matches;
    syncQueuePaneUi();
  };
  syncWidth();
  if (narrow?.addEventListener) c.on(narrow, "change", syncWidth);
  c.on($("cfgCropPadding"), "input", () => showPaddingPercent($));
  c.on($("btnNextPending"), "click", () =>
    openNextPending(deps).catch((err) => deps.setStatus(err.message, "error")));
  return () => c.dispose();
}
