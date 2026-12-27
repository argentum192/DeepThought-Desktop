// Coordinates on the scan are normalized, but both axes of a rotation must
// use the same unit. Positive angles turn clockwise on the physical sheet.
export const isPoint = (p) =>
  Array.isArray(p) &&
  p.length === 2 &&
  p.every((v) => Number.isFinite(v) && v >= 0 && v <= 1);

const validPaper = ({ width, height }) =>
  [width, height].every((v) => Number.isFinite(v) && v >= 50 && v <= 1200);
const validAdjustment = ({ dx, dy, angle }) =>
  [dx, dy].every((v) => Number.isFinite(v) && Math.abs(v) <= 50) &&
  Number.isFinite(angle) &&
  Math.abs(angle) <= 10;

function checkAdjustment(values) {
  if (!validPaper(values)) throw new Error('请先核对套印纸张尺寸。');
  if (!validAdjustment(values))
    throw new Error(
      '本页偏移须在 ±50 mm 内，转角在 ±10° 内。请核对原图和选点顺序。',
    );
}

export function transformPoint([x, y], { width, height, dx, dy, angle }) {
  const theta = (angle * Math.PI) / 180;
  const c = Math.cos(theta),
    s = Math.sin(theta);
  const u = (x - 0.5) * width,
    v = (y - 0.5) * height;
  return [
    (u * c - v * s + dx) / width + 0.5,
    (u * s + v * c + dy) / height + 0.5,
  ];
}

export function anchorOptions(rows, { width, height }) {
  const eligible = rows.filter((row) => !row.moved && isPoint([row.x, row.y]));
  let first = eligible[0],
    second = eligible[1],
    span = 0;
  for (let i = 0; i < eligible.length; i++) {
    const a = eligible[i];
    for (let j = i + 1; j < eligible.length; j++) {
      const b = eligible[j];
      const distance = Math.hypot((a.x - b.x) * width, (a.y - b.y) * height);
      if (distance > span) {
        span = distance;
        first = a;
        second = b;
      }
    }
  }
  return { eligible, first, second };
}

// Two clicks solve a rigid transform, never a scale or a perspective warp.
// A mismatched length is measurable even without a third control point.
export function fitAnchorPair(from, to, { width, height }) {
  if (!validPaper({ width, height })) throw new Error('请先核对套印纸张尺寸。');
  if (from.length !== 2 || to.length !== 2 || ![...from, ...to].every(isPoint))
    throw new Error('请按顺序选择两个不同的落笔位置。');
  const vector = ([a, b]) => [(b[0] - a[0]) * width, (b[1] - a[1]) * height];
  const a = vector(from),
    b = vector(to);
  const span = Math.hypot(...a);
  const drift = Math.abs(span - Math.hypot(...b));
  if (span < Math.max(20, Math.min(width, height) * 0.2))
    throw new Error('参照点间距太短，请选择相隔更远的两空，或手动输入偏移。');
  if (drift > Math.min(3, span * 0.025))
    throw new Error(
      '两点间距变化过大，可能选错位置或扫描比例不同。请重新取点或手动校准。',
    );
  const angle =
    (Math.atan2(a[0] * b[1] - a[1] * b[0], a[0] * b[0] + a[1] * b[1]) * 180) /
    Math.PI;
  const midpoint = ([p, q]) => [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
  const [x, y] = transformPoint(midpoint(from), {
    width,
    height,
    angle,
    dx: 0,
    dy: 0,
  });
  const [u, v] = midpoint(to);
  const dx = (u - x) * width,
    dy = (v - y) * height;
  checkAdjustment({ width, height, dx, dy, angle });
  return { dx, dy, angle, residual: drift / 2 };
}

// Snapshot the base points for this page only. Later updates to a side's
// shared preset must not compound, distort or invalidate a verified fit.
export function makeRegistration(rows, { width, height }, { dx, dy, angle }) {
  checkAdjustment({ width, height, dx, dy, angle });
  const points = Object.fromEntries(
    rows
      .filter((b) => !b.moved && isPoint([b.x, b.y]))
      .map((b) => [b.id, [b.x, b.y]]),
  );
  if (!Object.keys(points).length)
    throw new Error(
      '本页没有可校准的原始位置。请先复用同面位置，手动调整的空将保持不变。',
    );
  return { version: 1, width, height, dx, dy, angle, points };
}

export function applyRegistration(rows, registration, baseline) {
  if (!registration) return rows;
  const valid =
    registration.version === 1 &&
    validPaper(registration) &&
    validAdjustment(registration) &&
    registration.points &&
    typeof registration.points === 'object' &&
    !Array.isArray(registration.points);
  return rows.map((b) => {
    if (b.moved) return b;
    if (!valid) return { ...b, x: null, y: null };
    const point = Object.hasOwn(registration.points, b.id)
      ? registration.points[b.id]
      : [b.x, b.y];
    if (!isPoint(point)) return { ...b, x: null, y: null };
    const [x, y] = baseline ? point : transformPoint(point, registration);
    return { ...b, x, y };
  });
}

export function withRegistration(rows, value) {
  if (!rows?.length) throw new Error('本页尚未批阅。');
  const [{ pageRegistration: previous, ...head }, ...tail] = rows;
  if (value) head.pageRegistration = value;
  return [head, ...tail];
}
