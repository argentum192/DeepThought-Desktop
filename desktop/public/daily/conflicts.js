import { parseDecisionRules } from "./decision-rules.js";

export function openConflict(blank, rule) {
  const a = blank?.audit;
  return (
    !!rule &&
    blank.score === null &&
    !blank.scoreEdited &&
    a?.route === "human" &&
    a.reasonCode === "conflict" &&
    a.mode === "smart" &&
    !!a.reviewModel &&
    blank.max === rule.max &&
    Number.isFinite(a.candidateScore) &&
    a.reviewScore !== a.candidateScore &&
    Number.isFinite(a.reviewScore) &&
    a.reviewScore >= 0 &&
    a.reviewScore <= rule.max &&
    (!rule.scale || rule.scale.includes(a.reviewScore))
  );
}

export function planConflicts(pages, records, getRules, pageKey) {
  const bySide = new Map(),
    jobs = [];
  let count = 0;
  for (const page of pages) {
    const before = records.get(page.name);
    if (
      !before?.some(
        (b) => b.audit?.reasonCode === "conflict" && b.score === null,
      )
    )
      continue;
    if (!bySide.has(page.side)) {
      const rules = parseDecisionRules(getRules(page.side));
      bySide.set(page.side, new Map(rules.map((r) => [r.id, r])));
    }
    const rules = bySide.get(page.side);
    const eligible = new Map(
      before
        .filter((b) => openConflict(b, rules.get(b.id)))
        .map((b) => [b.id, JSON.stringify(b.audit)]),
    );
    if (!eligible.size) continue;
    count += eligible.size;
    jobs.push({
      name: page.name,
      key: pageKey(page),
      update(latest) {
        if (!Array.isArray(latest)) throw new Error("记录已变更，请刷新后重试");
        return latest.map((b) => {
          if (
            !eligible.has(b.id) ||
            !openConflict(b, rules.get(b.id)) ||
            JSON.stringify(b.audit) !== eligible.get(b.id)
          )
            return b;
          return {
            ...b,
            score: b.audit.reviewScore,
            audit: {
              ...b.audit,
              route: "review",
              reasonCode: "review_override",
              appliedLater: true,
            },
          };
        });
      },
    });
  }
  return { count, jobs };
}
