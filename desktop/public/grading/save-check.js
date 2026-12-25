// Shared save-before-action guard for summary, export download and auto-next.
// Pure ES module: depends only on injected writer / context readers.

export function defaultIsContextSame(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key) || !Object.is(a[key], b[key])) return false;
  }
  return true;
}

function refusal(reason, message) {
  return { ok: false, reason, message };
}

/**
 * Flushes pending records and verifies:
 *  1. flush succeeded (returns true);
 *  2. no unfinished whole-paper run (hasUnfinishedRun() false);
 *  3. current context matches the context captured before awaiting flush;
 *  4. writer version unchanged during flush and no pending entries left.
 *
 * Returns { ok: true, context, isStillCurrent } on success so callers can also
 * re-check context after their own network awaits before touching DOM or triggering actions.
 */
export async function checkSavesBeforeAction({
  writer,
  getContext,
  isContextSame = defaultIsContextSame,
  hasUnfinishedRun = () => false,
} = {}) {
  if (!writer || typeof writer.flush !== 'function') {
    return refusal('invalid_writer', '保存组件未就绪。');
  }
  const captured = getContext ? getContext() : {};
  const startVersion = typeof writer.version === 'function' ? writer.version() : null;

  let flushOk = false;
  try {
    flushOk = (await writer.flush()) === true;
  } catch {
    flushOk = false;
  }
  if (!flushOk) {
    return refusal('save_failed', '成绩尚未保存，请重试（已取消本次操作，未展示旧汇总或下载旧成绩）。');
  }
  if (hasUnfinishedRun && hasUnfinishedRun()) {
    return refusal('grading_busy', '整卷评分尚未完成，暂不执行该操作。');
  }
  const nowContext = getContext ? getContext() : {};
  if (!isContextSame(captured, nowContext)) {
    return refusal('context_changed', '目录或页面状态已变化，已放弃过期操作。');
  }
  const endVersion = typeof writer.version === 'function' ? writer.version() : null;
  if (startVersion !== null && endVersion !== startVersion) {
    return refusal('version_changed', '保存期间有新的改分记录，请再次执行该操作。');
  }
  if (typeof writer.hasPending === 'function' && writer.hasPending()) {
    return refusal('pending_remaining', '仍有评分记录未写入磁盘，暂不执行该操作。');
  }

  return {
    ok: true,
    context: captured,
    isStillCurrent() {
      if (hasUnfinishedRun && hasUnfinishedRun()) return false;
      return isContextSame(captured, getContext ? getContext() : {});
    },
  };
}

export async function runAfterSaveCheck(options, onReady) {
  const check = await checkSavesBeforeAction(options);
  if (!check.ok) return { executed: false, reason: check.reason, message: check.message };
  const result = await onReady(check);
  return { executed: true, result, check };
}
