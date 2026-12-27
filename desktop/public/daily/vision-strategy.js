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
    ? 'D+ 精简 · 先转录再判分'
    : 'D · 自适应分区';
}

export function shortStrategyLabel(value) {
  return value === TRANSCRIBE_FIRST ? 'D+ 精简' : 'D 自适应';
}
