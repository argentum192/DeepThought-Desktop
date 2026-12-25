// A snapshot of persisted results. A regrade or manual takeover may leave
// only part of a request visible. Never infer a batch from matching scores.
export function buildReviewLog(pages, records) {
  const batches = new Map();
  const withoutReceipt = [];
  for (const page of pages) {
    for (const blank of records.get(page.name) || []) {
      const audit = blank.audit;
      if (!audit?.crossPaper) continue;
      const row = {
        paperNumber: page.paperNumber,
        pageNumber: page.pageNumber,
        side: page.side,
        question: blank.id,
        candidateScore: audit.candidateScore ?? null,
        confidence: audit.confidence ?? null,
        reviewScore: audit.reviewScore ?? null,
        reasonCode: audit.reasonCode,
        currentScore: blank.score,
        scoreEdited: Boolean(blank.scoreEdited),
      };
      const r = audit.receipt;
      if (!r) {
        withoutReceipt.push(row);
        continue;
      }
      if (!batches.has(r.batchId)) {
        batches.set(r.batchId, {
          batchId: r.batchId,
          model: audit.reviewModel,
          imageCount: r.imageCount,
          inputTokens: r.inputTokens,
          outputTokens: r.outputTokens,
          totalTokens: r.totalTokens,
          requestIds: r.requestIds,
          responseIds: r.responseIds,
          saved: [],
        });
      }
      batches.get(r.batchId).saved.push({ cropId: audit.cropId, ...row });
    }
  }
  return {
    scope: "当前页面范围内已保存的跨卷复核结果，按请求去重。缺失的用量为 null。未含快判、失败或已被覆盖的记录。",
    batches: [...batches.values()],
    withoutReceipt,
  };
}
