// These are per-folder preferences, independent of the saved Decisions mode.
export const ADAPTIVE = 'adaptive';
export const TRANSCRIBE_FIRST = 'transcribe-first';
export const MAX_PAGE_SECTIONS = 4;
export const MAX_PAGE_SIDE = 3200;

export function normalizeVisionStrategy(value) {
  return value === TRANSCRIBE_FIRST ? TRANSCRIBE_FIRST : ADAPTIVE;
}

export function visionStrategyLabel(value) {
  return value === TRANSCRIBE_FIRST
    ? 'D+ 精简 · 先读出答案再给分'
    : 'D · 分区直接批阅';
}

export function shortStrategyLabel(value) {
  return value === TRANSCRIBE_FIRST ? 'D+ 精简' : 'D 分区批阅';
}
