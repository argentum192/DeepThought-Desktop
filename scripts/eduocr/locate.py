"""Locate printed answer lines without using answer text or a calibration sheet."""
import io
import numpy as np
import cv2
from PIL import Image, ImageOps


def scan(data, rotation=0):
    with Image.open(io.BytesIO(data), formats=("PNG", "JPEG", "BMP", "WEBP", "GIF")) as src:
        if src.width * src.height > 50_000_000:
            raise ValueError("scan too large")
        # Apply the size limit in *displayed* coordinates. A sideways scan
        # should not lose resolution just because the long edge arrived first.
        exif_swap = src.getexif().get(274) in (5, 6, 7, 8)
        swap = exif_swap != (rotation in (90, 270))
        src.thumbnail((4500, 3000) if swap else (3000, 4500), Image.Resampling.LANCZOS)
        image = ImageOps.exif_transpose(src).convert("RGB")
        return image.rotate(-rotation, expand=True) if rotation else image


def printed_row(mask, x, y, right, unit):
    """Reject strokes in the gap between printed rows, e.g. teacher underlining.

    An answer line normally crosses the bottom of the printed characters on
    either side. An isolated answer area has no such reference and is retained.
    """
    step = max(1, round(.003 * unit))
    if y < 6 * step or y + 4 * step > mask.shape[0]:
        return True
    strip = mask[y - 6*step:y + 4*step]
    margin = strip.shape[1] - (right - x)
    if margin < .20 * unit:
        return True
    density = (strip[:, :x].sum(axis=1) + strip[:, right:].sum(axis=1)) / margin
    body = density[3*step:5*step].mean()
    baseline = density[5*step:6*step].mean()
    below = density[7*step:9*step].mean()
    return not ((body > .032 and baseline < .40 * body) or (body < .015 and below > .08))


def detect(gray):
    h, w = gray.shape
    unit = min(w, h)
    if unit < 180:
        return []
    bw = (gray < 172).astype(np.uint8)
    # Allow gentle skew and broken pixels along the baseline.
    u = max(1, round(.001 * unit))
    joined = cv2.morphologyEx(bw, cv2.MORPH_CLOSE, np.ones((1, u+1), np.uint8))
    joined = cv2.dilate(joined, np.ones((u, 1), np.uint8))
    runs = cv2.morphologyEx(joined, cv2.MORPH_OPEN,
                            np.ones((1, round(.032 * unit) | 1), np.uint8))
    lines = []
    for x, y, width, height, _ in cv2.connectedComponentsWithStats(runs)[2][1:].tolist():
        peak = joined[y:y+height, x:x+width].sum(axis=1)
        center = y + round(np.where(peak >= peak.max() * .93)[0].mean())
        if center < 10*u or center >= h-10*u:
            continue
        above = bw[center-6*u:center-2*u, x:x+width].mean()
        below = bw[center+2*u:center+6*u, x:x+width].mean()
        solid = bw[center-2*u:center+2*u, x:x+width].max(axis=0).mean()
        weight = peak.max()/unit
        accept = (weight >= .035 and above < .58 and below < .47 and
                  u <= height < 11*u and solid > .96)
        if accept and printed_row(bw, x, center, x + width, unit):
            lines.append((x, center, x+width))
            if len(lines) > 512:  # Limit grouping work on a noisy scan.
                return []
    return sorted(lines, key=lambda line: line[1])


def registration(gray):
    # Use identical dimensions to absorb small differences in scanner margins.
    scaled = cv2.resize(gray, (768, 1024), interpolation=cv2.INTER_AREA)
    return cv2.subtract(196, scaled)


def offset(source, target):
    # Only pool sheets when the surrounding print itself agrees. A matching
    # page side, filename or number of lines does not establish a shared form.
    sim = cv2.matchTemplate(target, source[32:-32, 24:-24], cv2.TM_CCORR_NORMED)
    _, peak, _, (x, y) = cv2.minMaxLoc(sim)
    return ((x-24)/768, (y-32)/1024) if peak >= .48 else None


def project(lines, scale, shift):
    dx, dy = shift
    sx, sy = scale
    return [(round(l*sx+dx), round(y*sy+dy), round(r*sx+dx)) for l, y, r in lines]


def combine(sources, unit):
    # Each page has at most one vote per line. The median recovers lines
    # hidden by correction tape and rejects isolated strokes and crossings.
    groups = []
    for page, lines in enumerate(sources):
        for l, y, r in lines:
            for group in groups:
                a, b, c = next(iter(group.values()))
                if abs(y-b) < .010*unit and abs(l+r-a-c) < .042*unit:
                    if page not in group or r-l > group[page][2]-group[page][0]:
                        group[page] = (l, y, r)
                    break
            else:
                groups.append({page: (l, y, r)})
    stable = []
    for group in groups:
        if len(group) * 2 <= len(sources):
            continue
        line = np.median(list(group.values()), axis=0).round().astype(int).tolist()
        if 0 in group:
            line[1] = group[0][1]
        stable.append(line)
    return stable


def select(lines, region, shape):
    h, w = shape
    u = min(h, w)
    l, t, r, b, count, index = region
    inside = [(x, y, end) for x, y, end in lines if
              l*w <= (x+end)/2 <= r*w and t*h <= y-.006*u <= b*h and
              min(end,r*w)-max(x,l*w) >= .72*(end-x)]
    if len(inside) != count:
        return None
    rows = []
    for line in sorted(inside, key=lambda a: a[1]):
        if not rows or line[1]-rows[-1][0][1] > .012*u:
            rows.append([])
        rows[-1].append(line)
    return [line for row in rows for line in sorted(row)][index]


def locate(grays, areas, targets):
    lines = [detect(g) for g in grays]
    refs = [registration(g) for g in grays]
    result = {}
    for p in sorted({p for p, _ in targets}):
        gray = grays[p]
        h, w = gray.shape
        u = min(w, h)
        votes = [lines[p]]
        neighbors = {}
        for j, src in enumerate(grays):
            if j == p:
                continue
            sy, sx = src.shape
            if abs((sx/sy)/(w/h)-1) > .035:
                continue
            shift = offset(refs[j], refs[p])
            if shift is None:
                continue
            dx, dy = shift
            votes.append(project(lines[j], (w/sx, h/sy), (dx*w, dy*h)))
            neighbors[j] = (round(-dx*sx), round(-dy*sy))
        stable = combine(votes, u)
        local = combine(votes[:1], u) if len(votes) > 1 else stable
        by_line = {}
        for i, q in targets:
            if i != p:
                continue
            line = select(stable, areas[q], gray.shape)
            if line is None and local is not stable:
                # A second scan with an erased line should not invalidate an
                # otherwise complete set of lines visible on the target.
                line = select(local, areas[q], gray.shape)
            if line:
                by_line.setdefault(tuple(line), []).append(q)
        for (x, y, end), keys in by_line.items():
            if len(keys) != 1:  # a disputed crop must not be assigned twice
                continue
            # Allow handwriting beyond the printed line without taking the
            # beginning of the following blank on the same line.
            next_x = min((a for a, row, _ in stable if a >= end and abs(y-row) < .012*u),
                         default=w)
            bounds = tuple(round(n) for n in (
                max(0, x-.005*u), max(0, y-.044*u), min(next_x, end+.080*u), min(h, y+.012*u)))
            l, t, r, b = bounds
            if (r-l)*(b-t) <= 1_500_000 and min(r-l,b-t) >= 8:
                result[p, keys[0]] = (bounds, neighbors, end-l, y-t)
    return result


def writing_width(gray, end, baseline, unit):
    # Text printed immediately after a gap usually sits below this strip.
    # Follow tall handwriting only while strokes continue from the gap.
    band = gray[max(0, baseline-round(.032*unit)):max(0, baseline-round(.018*unit))]
    tall = np.flatnonzero((band < 158).sum(axis=0) >= max(2, round(.0015*unit)))
    right = end
    for col in tall[tall >= end]:
        if col-right > .014*unit:
            break
        right = int(col)
    margin = .012 if right > end+.003*unit else .004
    return min(gray.shape[1], round(right + margin*unit))
