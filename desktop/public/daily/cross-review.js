import {
  mergeReviewDecision,
  parseDecisionRules,
  REVIEW_BATCH_SIZE,
} from "./decision-rules.js";
import { buildPageKey } from "./repository.js";

// Leave room for JSON and the rubric below the desktop service's 45 MiB limit.
const MAX_IMAGE_CHARS = 36 * 1024 * 1024;

export function isQueued(blank) {
  return (
    blank?.audit?.route === "pending" &&
    blank.score === null &&
    !blank.scoreEdited
  );
}

export function pendingCount(records) {
  let n = 0;
  for (const blanks of records.values())
    for (const b of blanks) if (isQueued(b)) n++;
  return n;
}

export function validBox(box) {
  return (
    box &&
    [box.x, box.y, box.w, box.h].every(Number.isFinite) &&
    box.x >= 0 &&
    box.y >= 0 &&
    box.w > 0 &&
    box.h > 0 &&
    box.x + box.w <= 1.000001 &&
    box.y + box.h <= 1.000001
  );
}

export function checkMapping(plan, rulesText, side) {
  for (const rule of parseDecisionRules(rulesText)) {
    if (!validBox(plan.boxes.get(rule.id))) {
      throw new Error(
        (side === "front" ? "正面" : "背面") +
          "第 " +
          rule.id +
          " 空未匹配题框，请检查跨卷复核设置",
      );
    }
  }
}

export function markPending(blanks, plan) {
  return blanks.map((b) =>
    !isQueued(b)
      ? b
      : {
          ...b,
          pendingReview: {
            id: "R" + crypto.randomUUID().replaceAll("-", "").slice(0, 12),
            box: { ...plan.boxes.get(b.id) },
            padding: plan.padding,
          },
        },
  );
}

function validatedResults(res, tasks, rule) {
  const list = res?.results;
  const fail = () => {
    throw new Error("复核编号或分数异常，本组未回填");
  };
  if (!res?.reviewModel || !Array.isArray(list) || list.length !== tasks.length)
    fail();
  const byId = new Map(list.map((b) => [b?.id, b]));
  if (byId.size !== tasks.length) fail();
  return tasks.map((t) => {
    const b = byId.get(t.crop.id);
    if (
      !b ||
      typeof b.reason !== "string" ||
      typeof b.transcription !== "string" ||
      !(
        b.score === null ||
        (Number.isFinite(b.score) && b.score >= 0 && b.score <= rule.max)
      )
    )
      fail();
    return b;
  });
}

export function applyReview(blanks, id, token, entry, result, reviewModel, receipt, policy = "review") {
  // Re-read within the write transaction: another tab may have changed the score,
  // moved a mark or fully regraded this page since the crop was sent.
  if (!Array.isArray(blanks)) throw new Error("复核记录已丢失，请重新打开目录");
  return blanks.map((b) => {
    if (b.id !== id || !isQueued(b) || b.pendingReview?.id !== token) return b;
    const { pendingReview, ...rest } = b;
    const { score, route, reasonCode } = mergeReviewDecision(
      {
        candidateScore: b.audit.candidateScore,
        entry,
      },
      result,
      policy,
    );
    return {
      ...rest,
      score,
      reason: result.reason,
      transcription: result.transcription,
      audit: {
        ...b.audit,
        route,
        reasonCode,
        reviewModel,
        reviewScore: result.score,
        crossPaper: true,
        ...(receipt && { receipt, cropId: token }),
      },
    };
  });
}

// One bounded review worker can overlap Decisions. Keep only references in the
// queue. Page records themselves are the durable queue; never persist crop images.
export function createCrossReview({
  pages,
  records,
  rules,
  folder,
  repository,
  loadCrop,
  requestReview,
  isStopRequested,
  usage,
  onProgress,
  conflictPolicy = "review",
}) {
  const groups = new Map();
  const parsed = new Map();
  let active;
  let failure;
  let cancelled = false;
  function enqueue(page) {
    const side = page.side;
    for (const b of records.get(page.name) || []) {
      if (!isQueued(b)) continue;
      if (!parsed.has(side))
        parsed.set(
          side,
          new Map(parseDecisionRules(rules[side]).map((r) => [r.id, r])),
        );
      const rule = parsed.get(side).get(b.id);
      const crop = b.pendingReview;
      if (!rule || rule.max !== b.max || !crop?.id || !validBox(crop.box)) {
        throw new Error(
          "待复核记录不完整，请核对 " + page.name + " 第 " + b.id + " 空",
        );
      }
      const group = side + ":" + rule.id;
      if (!groups.has(group)) groups.set(group, []);
      groups
        .get(group)
        .push({
          page,
          rule,
          crop,
          key: buildPageKey(folder, page, rules[side]),
        });
    }
  }

  async function submit(tasks, items) {
    const { page, rule } = tasks[0];
    usage.reviewCalls++;
    usage.reviewRequested += items.length;
    onProgress(usage, page.side, rule.id, tasks.length);
    const res = await requestReview({
      side: page.side,
      rule: rule.line,
      items,
    });
    const checked = validatedResults(res, tasks, rule);
    const saved = await repository.updateRecords(
      tasks.map((t, i) => ({
        key: t.key,
        update: (blanks) =>
          applyReview(
            blanks,
            rule.id,
            t.crop.id,
            rule,
            checked[i],
            res.reviewModel,
            res.receipt,
            conflictPolicy,
          ),
      })),
    );
    tasks.forEach((t, i) => records.set(t.page.name, saved[i]));
    onProgress(usage);
  }

  async function review(tasks) {
    let items = [];
    let chars = 0;
    let start = 0;
    for (const t of tasks) {
      if (cancelled || isStopRequested()) return;
      const image = await loadCrop(t.page, t.crop);
      if (cancelled || isStopRequested()) return;
      if (image.length > MAX_IMAGE_CHARS)
        throw new Error("单张裁片过大，请检查题框");
      if (chars + image.length > MAX_IMAGE_CHARS) {
        await submit(tasks.slice(start, start + items.length), items);
        if (cancelled || isStopRequested()) return;
        start += items.length;
        items = [];
        chars = 0;
      }
      chars += image.length;
      items.push({ id: t.crop.id, image });
    }
    await submit(tasks.slice(start), items);
  }

  async function drain(flush) {
    while (!cancelled && !isStopRequested()) {
      const group = [...groups.values()].find(
        (g) => g.length >= (flush ? 1 : REVIEW_BATCH_SIZE),
      );
      if (!group) break;
      await review(group.splice(0, REVIEW_BATCH_SIZE));
    }
  }
  function check() {
    if (failure) throw failure;
  }
  function pump() {
    check();
    if (
      !active &&
      [...groups.values()].some((g) => g.length >= REVIEW_BATCH_SIZE)
    ) {
      active = drain(false)
        .catch((e) => {
          failure = e;
        })
        .finally(() => {
          active = null;
        });
    }
  }
  for (const page of pages) enqueue(page);
  return {
    pump,
    enqueue,
    check,
    async finish(flush) {
      cancelled = !flush;
      await active;
      check();
      if (flush) await drain(true);
    },
  };
}
