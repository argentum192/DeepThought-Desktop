const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

export function normalizeScanMode(mode) {
  return ['front', 'back', 'single', 'single-back'].includes(mode) ? mode : 'front';
}

// Keep the physical side for rules, crop templates, print offsets and saved page keys.
export function singleScanSide(mode) {
  return mode === 'single' ? 'front' : mode === 'single-back' ? 'back' : null;
}

export function scanSides(mode, scope = 'both') {
  const side = singleScanSide(mode) || (['front','back'].includes(scope) ? scope : null);
  return side ? [side] : ['front', 'back'];
}

// Always pair the full duplex input first. A side-only run retains its source page
// and student numbers and uses the same saved records as the full run.
export function dailyScanPages(files, mode, scope) {
  const pages = scanOrder(files, mode);
  if (singleScanSide(mode) || !['front', 'back'].includes(scope)) return pages;
  return pages.filter(p => p.side === scope).map(p => ({ ...p, sideOnly: true }));
}

export function scanOrder(files, firstSide = 'front') {
  const single = singleScanSide(firstSide);
  const startsFront = normalizeScanMode(firstSide) === 'front';
  return [...files].sort((a, b) => collator.compare(a.name, b.name) ||
    (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).map((file, i) => ({
    ...file,
    pageNumber: i + 1,
    paperNumber: single ? i + 1 : Math.floor(i / 2) + 1,
    side: single || ((i % 2 === 0) === startsFront ? 'front' : 'back'),
    ...(single ? { singleSided: true } : {}),
  }));
}

