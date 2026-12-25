// Pure exam-code / region / layout-fingerprint metadata helpers (zero dependencies, isomorphic).
// Single source of truth re-exported by paper-analyzer.js for legacy importers.

export const DEFAULT_CODE_REGION = Object.freeze({
  x: 0,
  y: 0,
  w: 0.2,
  h: 0.17,
});
export const FINGERPRINT_VERSION = 1;
export const FP_WORK_W = 128;
export const FP_WORK_H = 90;
export const FP_GRID_W = 64;
export const FP_GRID_H = 45;
export const FP_COL_COUNT = 4;

export function normalizePaperCode(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  const digits = s.replace(/\D/g, "");
  if (!digits || digits.length > 3) return "";
  const num = Number(digits);
  if (!Number.isInteger(num) || num < 1 || num > 999) return "";
  return String(num).padStart(3, "0");
}

export function clampCodeRegion(region) {
  if (!region || typeof region !== "object") return { ...DEFAULT_CODE_REGION };
  const x = Math.max(0, Math.min(0.85, Number(region.x) || 0));
  const y = Math.max(0, Math.min(0.85, Number(region.y) || 0));
  const w = Math.max(
    0.08,
    Math.min(1 - x, Number(region.w) || DEFAULT_CODE_REGION.w),
  );
  const h = Math.max(
    0.06,
    Math.min(1 - y, Number(region.h) || DEFAULT_CODE_REGION.h),
  );
  return { x, y, w, h };
}

export function sanitizeLayoutFingerprint(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (raw.v !== FINGERPRINT_VERSION) return null;
  if (
    raw.gw !== FP_GRID_W ||
    raw.gh !== FP_GRID_H ||
    raw.ph !== FP_WORK_H ||
    raw.cols !== FP_COL_COUNT
  ) {
    return null;
  }
  if (
    typeof raw.gridB64 !== "string" ||
    typeof raw.edgeB64 !== "string" ||
    typeof raw.profB64 !== "string"
  ) {
    return null;
  }
  if (
    raw.gridB64.length > 6000 ||
    raw.edgeB64.length > 6000 ||
    raw.profB64.length > 1000
  ) {
    return null;
  }
  const ratio = Number(raw.aspectRatio);
  return {
    v: FINGERPRINT_VERSION,
    gw: FP_GRID_W,
    gh: FP_GRID_H,
    ph: FP_WORK_H,
    cols: FP_COL_COUNT,
    aspectRatio:
      Number.isFinite(ratio) && ratio > 0.2 && ratio < 4
        ? Math.round(ratio * 1000) / 1000
        : 1,
    gridB64: raw.gridB64,
    edgeB64: raw.edgeB64,
    profB64: raw.profB64,
  };
}
