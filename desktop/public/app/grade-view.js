import { buildRestorePlan } from "../grading/record-codec.js";
import { formatScore, resolvePointBreakdown } from "../overlay.js";

export function createGradeView(deps) {
  const {
    cancelAutoNext,
    getGradingController,
    getScanMetaForFile,
    paperView,
    scoreOverlay,
    setStageMode,
    setStatus,
    state,
    syncDetailPaneUi,
  } = deps;
  const $ = deps.getElement;

  function setLoadedBitmap(
    bitmap,
    { sourceKind, key, name, size = 0, mtimeMs = 0, rotation = null } = {},
  ) {
    state.activeSourceKind = sourceKind;
    state.activeFileKey = key || `${sourceKind}:${name}`;
    state.activeFileName = name || "未命名试卷";
    state.activeFileSize = size || 0;
    state.activeFileMtime = mtimeMs || 0;
    state.activeScanMeta = getScanMetaForFile(state.activeFileName);
    state.activeResolvedTemplateId =
      state.activeScanMeta?.matchedTemplateId || "";
    paperView.setBitmap(bitmap, {
      rotation,
      defaultRotation: state.config?.scanner?.rotation ?? 0,
    });
  }

  function restoreCachedGrading(cached) {
    cached = getGradingController().getRestorableCacheEntry(cached) || cached;
    const { items, resultsById, manualScoresById } = buildRestorePlan(cached, {
      templates: state.templates,
      paperCanvas: state.paperCanvas,
      cropPadding: Number(state.config?.scanner?.cropPadding ?? 0.012),
      cropImage: (canvas, box, opts) =>
        paperView.cropQuestion(box, { padding: opts?.padding, canvas }),
    });

    setStageMode("graded");

    scoreOverlay.restoreBatch({
      items,
      resultsById,
      manualScoresById,
      paperMeta: {
        templateId: cached.record?.templateId ?? cached.templateId ?? "",
        pageSide: cached.record?.pageSide || cached.pageSide,
        templateName: cached.templateName,
        sourceFile: `${state.activeFileName || ""}`,
        paperIndex: state.paperIndex,
        totalMs: cached.totalMs,
      },
    });
    updateTotalsBar();
    const sec = cached.totalMs ? (cached.totalMs / 1000).toFixed(1) : "—";
    $("latencySummary").textContent = `已缓存 · 耗时 ${sec}s`;
    setStatus(
      `已载入“${state.activeFileName}”的批改记录（可查看依据、改分或点击“重评本张”）。`,
      "ok",
    );
  }

  function updateTotalsBar() {
    const t = scoreOverlay.computeTotals();
    const finalized = t.totalCount > 0 && t.doneCount === t.totalCount && !t.unresolved;
    const label = $("totalScoreLabel");
    if (label) label.textContent = finalized ? "本页得分" : "已得";
    $("totalScoreValue").textContent =
      t.doneCount > t.unresolved ? String(t.earned) : "--";
    $("totalScoreMax").textContent = finalized ? `/ ${t.max} 分` : "分";
    const rateEl = $("totalScoreRate");
    if (rateEl) {
      if (finalized && t.rate !== null) {
        rateEl.hidden = false;
        rateEl.textContent = `${t.rate.toFixed(0)}%`;
      } else {
        rateEl.hidden = true;
        rateEl.textContent = "";
      }
    }
    const card = $("totalScoreValue").closest(".total-score-card");
    card?.classList.toggle(
      "is-full",
      t.doneCount === t.totalCount && t.unresolved === 0 && t.earned >= t.max,
    );

    if (t.doneCount < t.totalCount) {
      $("gradeProgressPill").textContent =
        `评分中 ${t.doneCount} / ${t.totalCount}`;
    } else if (t.unresolved > 0) {
      $("gradeProgressPill").textContent = `${t.unresolved} 题待核`;
    } else {
      $("gradeProgressPill").textContent = `${t.totalCount} 题已定分`;
    }

    const strip = $("gradeStatsStrip");
    if (strip) {
      if (t.doneCount === 0) {
        strip.hidden = true;
        strip.replaceChildren();
      } else {
        strip.hidden = false;
        const pills = [
          {
            label: `满分 ${t.fullCount}`,
            cls: "tone-full",
            filter: "all",
            show: t.fullCount > 0,
          },
          {
            label: `部分 ${t.partialCount}`,
            cls: "tone-partial",
            filter: "attention",
            show: t.partialCount > 0,
          },
          {
            label: `零分 ${t.zeroCount}`,
            cls: "tone-zero",
            filter: "attention",
            show: t.zeroCount > 0,
          },
          {
            label: `待核 ${t.unresolved}`,
            cls: "tone-warn",
            filter: "unresolved",
            show: t.unresolved > 0,
          },
          {
            label: `已改 ${t.manualCount}`,
            cls: "tone-manual",
            filter: "all",
            show: t.manualCount > 0,
          },
        ].filter((p) => p.show);
        strip.replaceChildren(
          ...pills.map((p) => {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = `stat-mini-pill ${p.cls}`;
            btn.textContent = p.label;
            btn.title = "点击在右侧详细打分单中筛选";
            btn.addEventListener("click", () => {
              if (state.detailPaneCollapsed) {
                state.detailPaneCollapsed = false;
                syncDetailPaneUi();
              }
              scoreOverlay.setFilter(p.filter);
            });
            return btn;
          }),
        );
      }
    }
  }

  function openCropPreviewDialog(item) {
    cancelAutoNext({ reason: "正在放大核对题目原图，已取消本张自动切换。" });
    const dlg = $("cropPreviewDialog");
    if (!dlg || !item?.cropPng) return;
    const r = item.result;
    const eff = scoreOverlay.effectiveScore(item);
    const max = Number(item.questionDef.maxScore);
    const scoreTxt = Number.isFinite(eff)
      ? `${formatScore(eff)} / ${formatScore(max)} 分`
      : `待核 / ${formatScore(max)} 分`;

    $("cropDialogTitle").textContent =
      `第 ${item.questionDef.question} 题${item.questionDef.title ? ` · ${item.questionDef.title}` : ""}`;
    $("cropDialogSub").textContent =
      `当前得分：${scoreTxt}${r?.resolution ? ` · ${r.resolution}` : ""}`;
    $("cropDialogImg").src = item.cropPng;
    $("cropZoomSelect").value = "1";
    $("cropDialogImg").style.width = "100%";

    const captionLines = [];
    const breakdown = resolvePointBreakdown(item);
    if (breakdown.length) {
      captionLines.push(
        "得分点：" +
          breakdown
            .map((pt) => {
              const sym =
                pt.status === "earned"
                  ? "✓"
                  : pt.status === "missed"
                    ? "✗"
                    : pt.status === "disputed"
                      ? "!"
                      : "?";
              return `${sym} ${pt.label}${pt.note ? `（${pt.note}）` : ""}`;
            })
            .join("；"),
      );
    }
    if (r?.transcription) captionLines.push(`识别内容：${r.transcription}`);
    if (r?.fullReason) captionLines.push(`判分依据：${r.fullReason}`);
    $("cropDialogCaption").textContent =
      captionLines.join("\n") || "查看送入模型判分的原始题目切图。";

    if (typeof dlg.showModal === "function") {
      if (!dlg.open) dlg.showModal();
    }
    dlg.querySelector(".crop-dialog-body")?.scrollTo(0, 0);
  }

  return {
    setLoadedBitmap,
    restoreCachedGrading,
    updateTotalsBar,
    openCropPreviewDialog,
  };
}
