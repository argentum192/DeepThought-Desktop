import { createBindingCollector } from "../shell.js";
import { filterReviewRows, nextReviewIndex, reasonLabels } from "./review-rows.js";
import { openReviewTarget, reviewSnapshot } from "./review-target.js";

const pageSize = 40;

export function bindReviewDesk(deps, win) {
  const $ = deps.getElement;
  const dialog = $("reviewDeskDialog");
  if (!dialog) return;
  const c = createBindingCollector();
  const list = $("reviewDeskList"), status = $("reviewDeskStatus");
  const search = $("reviewDeskSearch"), side = $("reviewDeskSide"), reason = $("reviewDeskReason");
  const prev = $("reviewDeskPrev"), next = $("reviewDeskNext"), go = $("reviewDeskContinue");
  const close = $("reviewDeskClose"), clear = $("reviewDeskClear");
  const preferences = {};
  let snapshot, prefs, filtered, offset, continueAt, busy = false;

  function node(tag, text) {
    const el = dialog.ownerDocument.createElement(tag);
    el.textContent = text;
    return el;
  }
  function draw() {
    const end = Math.min(offset + pageSize, filtered.length);
    const index = nextReviewIndex(filtered, prefs.cursor);
    continueAt = index >= offset && index < end ? index : offset;
    list.replaceChildren();
    for (let i = offset; i < end; i++) {
      const row = filtered[i];
      const button = node("button", "");
      button.type = "button";
      button.dataset.reviewIndex = i;
      if (i === continueAt) button.setAttribute("aria-current", "true");
      button.append(node("span", row.location), node("strong", row.question),
        node("span", row.points), node("em", row.reason), node("small", row.basis));
      list.append(button);
    }
    list.scrollTop = 0;
    prev.disabled = offset === 0;
    next.disabled = end === filtered.length;
    go.disabled = !filtered.length;
    $("reviewDeskPage").textContent = filtered.length
      ? (offset + 1) + "–" + end + " / " + filtered.length : "0 项";
    const pages = new Set(filtered.map((r) => r.pageNumber)).size;
    const tip = reason.value === "ink" ? "请对照笔迹核对，分数会保留。"
      : reason.value === "position" ? "打开原卷后，点「设置位置」，再点要印勾叉的地方。"
      : "点一项回到原卷，不会重新评分。";
    status.textContent = !snapshot.rows.length ? "已批过的页面暂时没有需要核对的地方。" :
      !filtered.length ? "没找到符合条件的项目。试试「重置筛选」。" :
      "共 " + snapshot.rows.length + " 项，当前显示 " + pages + " 页中的 " + filtered.length +
      " 项。" + tip;
  }
  function filter(resume = false) {
    Object.assign(prefs, { search: search.value, side: side.value, reason: reason.value });
    if (!resume) prefs.cursor = null;
    filtered = filterReviewRows(snapshot.rows, prefs);
    const index = nextReviewIndex(filtered, prefs.cursor);
    offset = Math.floor(Math.max(index, 0) / pageSize) * pageSize;
    draw();
  }
  function open(view, onlyInk = false) {
    if (busy || dialog.open) return;
    try {
      snapshot = reviewSnapshot(deps, view);
    } catch (err) {
      if (view === "daily") $("notice").textContent = err.message;
      else deps.setStatus(err.message, "error");
      return;
    }
    deps.cancelAutoNext({ silent: true });
    for (const el of [search, side, reason, clear, close]) el.disabled = false;
    if (preferences[view]?.scope !== snapshot.scope) preferences[view] = { scope: snapshot.scope };
    prefs = preferences[view];
    $("reviewDeskTitle").textContent = "集中复核 · " + (view === "daily" ? "逐空批阅" : "阅卷台");
    reason.replaceChildren();
    const keys = view === "daily" ? ["score", "conflict", "queued", "position"] : ["score", "error"];
    if (snapshot.rows.some(row => row.reasons.includes("ink"))) keys.push("ink");
    if (onlyInk) Object.assign(prefs, { search: "", side: "", reason: "ink" });
    if (!keys.includes(prefs.reason)) prefs.reason = "";
    for (const key of ["", ...keys]) {
      const count = key && snapshot.rows.filter((row) => row.reasons.includes(key)).length;
      const option = node("option", key ? reasonLabels[key] + " (" + count + ")" : "全部原因");
      option.value = key;
      reason.append(option);
    }
    search.value = prefs.search || "";
    side.value = prefs.side || "";
    reason.value = prefs.reason || "";
    filter(true);
    dialog.showModal();
    search.focus();
  }
  async function jump(index) {
    const row = filtered?.[index];
    if (!row || busy || !dialog.open) return;
    busy = true;
    list.inert = true;
    for (const el of [search, side, reason, clear, prev, next, go, close]) el.disabled = true;
    status.textContent = "正在核对已保存的成绩…";
    try {
      await openReviewTarget(deps, snapshot, row, () => dialog.close());
      prefs.cursor = { pageNumber: row.pageNumber, index: row.index };
    } catch (err) {
      // A changed folder or external edit invalidates the whole displayed snapshot.
      list.replaceChildren();
      filtered = [];
      $("reviewDeskPage").textContent = "";
      status.textContent = err.message;
      if (!dialog.open) deps.setStatus(err.message, "error");
    } finally {
      busy = false;
      list.inert = false;
      close.disabled = false;
      if (dialog.open) close.focus();
    }
  }
  c.on($("btnReviewDesk"), "click", () => open("grade"));
  if ($("paperInkQueue")) c.on($("paperInkQueue"), "click", () => open("grade", true));
  c.on($("dailyReviewDesk"), "click", () => open("daily"));
  if ($("inkQueue")) c.on($("inkQueue"), "click", () => open("daily", true));
  c.on(search, "input", () => filter());
  for (const el of [side, reason]) c.on(el, "change", () => filter());
  c.on(clear, "click", () => {
    search.value = side.value = reason.value = "";
    filter();
  });
  c.on(prev, "click", () => { offset -= pageSize; draw(); });
  c.on(next, "click", () => { offset += pageSize; draw(); });
  c.on(go, "click", () => jump(continueAt));
  c.on(list, "click", (event) => {
    const button = event.target.closest("[data-review-index]");
    if (button) jump(Number(button.dataset.reviewIndex));
  });
  c.on(close, "click", () => dialog.close());
  c.on(win, "hashchange", () => { if (dialog.open) dialog.close(); });
  c.on(dialog, "cancel", (event) => { if (busy) event.preventDefault(); });
  c.on(dialog, "close", () => {
    if (dialog.open) return;
    list.replaceChildren();
    search.value = status.textContent = "";
    snapshot = filtered = null;
  });
  return () => c.dispose();
}
