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

// Capture the original physical relationship, independent of later renumbering.
export function scanPairing(ordered, index) {
  const page = ordered[index];
  if (!page) return null;
  const other = page.singleSided ? null : ordered[index ^ 1];
  return {
    side: page.side,
    single: Boolean(page.singleSided),
    partner: other?.name || '',
    partnerMtimeMs: other?.mtimeMs || 0,
  };
}

// Always pair the full duplex input first. A side-only run retains its source page
// and student numbers and uses the same saved records as the full run.
export function dailyScanPages(files, mode, scope) {
  const pages = scanOrder(files, mode).map((page, i, ordered) => ({
    ...page,
    pairing: {
      ...scanPairing(ordered, i),
      partnerSize: page.singleSided ? 0 : ordered[i ^ 1]?.size ?? 0,
    },
  }));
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

