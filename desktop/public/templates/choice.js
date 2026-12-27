import { AUTO_MATCH_TEMPLATE } from '../queue/selectors.js';
import { scanSides } from '../scan-order.js';

export const SAMPLE_PAGE_TEMPLATE = 'tpl-chemistry-18-4-single';

export function isDemoTemplate(id) {
  return id === SAMPLE_PAGE_TEMPLATE || id === 'tpl-chemistry-18-sample';
}

export function usesDemoTemplate(id, scanner = {}) {
  if (id !== AUTO_MATCH_TEMPLATE) return isDemoTemplate(id);
  return scanSides(scanner.firstSide).some((side) => isDemoTemplate(scanner[side + 'TemplateId']));
}

// Older installations stored the chemistry demo as the global default.
// Explicit selections are valid for the checked queue only.
export function realTemplatePreference(id, scanner) {
  return usesDemoTemplate(id, scanner) ? '' : id || '';
}
