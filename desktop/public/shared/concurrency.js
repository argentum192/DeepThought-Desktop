// Shared by the browser and the local service. Each run owns its own workers.
export function normalizeConcurrency(value) {
  const n = Number(value);
  if (value == null || value === '' || !Number.isFinite(n)) return 3;
  return Math.min(6, Math.max(1, Math.round(n)));
}

// Pull work lazily. A failed worker stops new assignments, but callers keep
// ownership of the batch until every already-started job has settled.
export async function runConcurrent(
  items,
  limit,
  processItem,
  { shouldStop = () => false } = {},
) {
  const length = Math.min(normalizeConcurrency(limit), items.length);
  let next = 0;
  let failed = false;
  let firstError;
  async function worker() {
    try {
      while (!failed && next < items.length && !shouldStop()) {
        const index = next++;
        await processItem(items[index], index);
      }
    } catch (error) {
      if (!failed) firstError = error;
      failed = true;
    }
  }
  await Promise.all(Array.from({ length }, worker));
  if (failed) throw firstError;
}

// Share a fixed number of slots between independent producers (pages and
// review groups). Direct handoff keeps a waiting producer from starving.
export function createTaskLimiter(
  limit,
  { shouldStop = () => false, onError = () => {} } = {},
) {
  let available = normalizeConcurrency(limit);
  const waiting = [];
  return async function runLimited(task) {
    if (available > 0) available--;
    else await new Promise((resolve) => waiting.push(resolve));
    try {
      if (!shouldStop()) return await task();
    } catch (error) {
      onError(error);
      throw error;
    } finally {
      if (waiting.length) waiting.shift()();
      else available++;
    }
  };
}
