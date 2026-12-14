/**
 * Minimal, zero-dependency 2D parametric vector geometry DSL.
 *
 * Designed specifically for Brand-as-Code: every bilateral shape is authored
 * once on the left half and mathematically mirrored across the symmetry axis.
 */

export type Pt = readonly [x: number, y: number];

export interface BoundingBox {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly width: number;
  readonly height: number;
}

/** Round to 2 decimal places so SVG output stays compact and deterministic. */
export function round2(value: number): number {
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/** Format a number cleanly without trailing zeros. */
export function fmt(value: number): string {
  return String(round2(value));
}

/** Mirror a single point horizontally across `axisX`. */
export function mirrorPt(pt: Pt, axisX: number): Pt {
  return [round2(2 * axisX - pt[0]), round2(pt[1])];
}

/**
 * Mirror a polygon across `axisX` and reverse winding order to preserve
 * consistent clockwise/counter-clockwise orientation.
 */
export function mirrorPoly(pts: readonly Pt[], axisX: number): readonly Pt[] {
  const out: Pt[] = [];
  for (let i = pts.length - 1; i >= 0; i -= 1) {
    const p = pts[i];
    if (p) {
      out.push(mirrorPt(p, axisX));
    }
  }
  return out;
}

/**
 * Construct a vertically symmetric closed polygon from its left-half spine.
 *
 * `leftHalf` must begin at the top-center vertex `(axisX, yTop)` and end at
 * the bottom-center vertex `(axisX, yBottom)`. All intermediate vertices are
 * automatically mirrored onto the right half.
 */
export function symPoly(leftHalf: readonly Pt[], axisX: number): readonly Pt[] {
  const out: Pt[] = [...leftHalf];
  for (let i = leftHalf.length - 2; i >= 1; i -= 1) {
    const p = leftHalf[i];
    if (p) {
      out.push(mirrorPt(p, axisX));
    }
  }
  return out;
}

/** Convert a polygon vertex list into an SVG `points` attribute string. */
export function polyPoints(pts: readonly Pt[]): string {
  return pts.map(([x, y]) => `${fmt(x)},${fmt(y)}`).join(" ");
}

/** Convert a polygon vertex list into a closed SVG path (`M ... L ... Z`). */
export function polyPath(pts: readonly Pt[]): string {
  if (pts.length === 0) return "";
  const [first, ...rest] = pts;
  if (!first) return "";
  const segments = rest.map(([x, y]) => `L ${fmt(x)},${fmt(y)}`).join(" ");
  return `M ${fmt(first[0])},${fmt(first[1])} ${segments} Z`;
}

/**
 * Compute exact intersection points between a circle `(cx, cy, r)` and a line
 * `y = slope * x + intercept`, ordered left-to-right.
 */
export function lineCircleIntersections(
  cx: number,
  cy: number,
  r: number,
  slope: number,
  intercept: number,
): readonly [left: Pt, right: Pt] {
  const d = intercept - cy;
  const a = 1 + slope * slope;
  const b = 2 * (slope * d - cx);
  const c = cx * cx + d * d - r * r;
  const discriminant = Math.max(0, b * b - 4 * a * c);
  const root = Math.sqrt(discriminant);
  const x1 = (-b - root) / (2 * a);
  const x2 = (-b + root) / (2 * a);
  return [
    [round2(x1), round2(slope * x1 + intercept)],
    [round2(x2), round2(slope * x2 + intercept)],
  ];
}

/** Compute the axis-aligned bounding box of a collection of points. */
export function computeBounds(pts: readonly Pt[]): BoundingBox {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const [x, y] of pts) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return {
    minX: round2(minX),
    minY: round2(minY),
    maxX: round2(maxX),
    maxY: round2(maxY),
    width: round2(maxX - minX),
    height: round2(maxY - minY),
  };
}
