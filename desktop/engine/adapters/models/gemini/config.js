export const DECISIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/decisions';
export const MODELS_BASE = 'https://generativelanguage.googleapis.com/v1beta/models/';
export const MODELS = Object.freeze({
  decision: Object.freeze({ id: 'gemini-decision-1', label: 'Decisions', timeoutMs: 25000 }),
  review: Object.freeze({ id: 'gemini-4-hydrogen', label: 'Hydrogen', timeoutMs: 60000 }),
  carbon: Object.freeze({
    id: 'gemini-4-carbon',
    label: 'Carbon',
    timeoutMs: 120000,
    problemReview: true,
  }),
});
export const DEFAULT_MODEL_IDS = Object.freeze(
  Object.fromEntries(Object.entries(MODELS).map(([stage, model]) => [stage, model.id])),
);
export const GOOGLE_SUGGESTED_MODELS = Object.freeze([
  'gemini-decision-1',
  'gemini-decision-2',
  'gemini-4-hydrogen',
  'gemini-4-carbon',
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
]);

export function normalizeGoogleModelId(value) {
  return String(value ?? '')
    .trim()
    .replace(/^models\//i, '');
}

export function isDecisionsModel(id) {
  return /^gemini-decision(?:-[\w.-]+)?$/i.test(normalizeGoogleModelId(id));
}

export function supportsThinkingLevel(id) {
  return /^gemini-(?:3|4)(?:\.\d+)?-/i.test(normalizeGoogleModelId(id));
}

export function supportsThinkingBudget(id) {
  return /^gemini-2\.5-(?:flash|pro)(?:-(?!image)[\w.-]+)?$/i.test(normalizeGoogleModelId(id));
}

export function validateGoogleModels(values = DEFAULT_MODEL_IDS) {
  return Object.fromEntries(
    Object.keys(MODELS).map((stage) => {
      const id = normalizeGoogleModelId(values?.[stage]);
      if (!id || !/^[\w.-]{1,200}$/.test(id)) throw new Error('请填写有效的 Google 模型 ID');
      return [stage, id];
    }),
  );
}
