/**
 * Tone shaping. Pure maths, no dependencies — see recipe.ts for why that matters.
 */

import type { CurvePoint } from './recipe';

export function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge0 === edge1) return x < edge0 ? 0 : 1;
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

/** sRGB transfer function. Tone curves are display-referred; white balance is not. */
export function srgbToLinearExact(v: number): number {
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

export function linearToSrgbExact(v: number): number {
  return v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
}

/**
 * Table-backed transfer functions.
 *
 * A white-balanced bake calls these six times per sample, which across a 65³ cube is 1.6 million
 * `Math.pow` calls — measured at 150ms of a 282ms bake, more than half the total. Interpolating a
 * 4096-entry table costs a multiply and an add, and its worst error is around 2e-5: five decimal
 * places below the 1/255 the result is quantised to anyway.
 *
 * Built on first use so the tables cost nothing in a process that never bakes.
 */
const TRANSFER_TABLE_SIZE = 4096;
let toLinearTable: Float64Array | null = null;
let toSrgbTable: Float64Array | null = null;

function buildTransferTables(): void {
  toLinearTable = new Float64Array(TRANSFER_TABLE_SIZE);
  toSrgbTable = new Float64Array(TRANSFER_TABLE_SIZE);
  for (let i = 0; i < TRANSFER_TABLE_SIZE; i++) {
    const v = i / (TRANSFER_TABLE_SIZE - 1);
    toLinearTable[i] = srgbToLinearExact(v);
    toSrgbTable[i] = linearToSrgbExact(v);
  }
}

function sampleTransfer(table: Float64Array, v: number): number {
  const f = clamp01(v) * (TRANSFER_TABLE_SIZE - 1);
  const i = Math.floor(f);
  if (i >= TRANSFER_TABLE_SIZE - 1) return table[TRANSFER_TABLE_SIZE - 1];
  return lerp(table[i], table[i + 1], f - i);
}

export function srgbToLinear(v: number): number {
  if (!toLinearTable) buildTransferTables();
  return sampleTransfer(toLinearTable!, v);
}

export function linearToSrgb(v: number): number {
  if (!toSrgbTable) buildTransferTables();
  return sampleTransfer(toSrgbTable!, v);
}

/** Rec.709 luma. Used everywhere a "brightness" is needed, so it is defined exactly once. */
export function luma(r: number, g: number, b: number): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * Monotone cubic interpolation (Fritsch–Carlson) through the control points.
 *
 * Not Catmull-Rom, which is the obvious choice and the wrong one: Catmull-Rom overshoots between
 * points, and an overshooting *tone* curve is not a wobble — it is a region where increasing
 * scene brightness makes the output darker. That shows up as posterised halos around highlights.
 * Monotonicity is a correctness requirement here, not a smoothness preference.
 */
export function evalCurve(points: CurvePoint[], x: number): number {
  const n = points.length;
  if (n === 0) return x;
  if (n === 1) return points[0].y;

  if (x <= points[0].x) return points[0].y;
  if (x >= points[n - 1].x) return points[n - 1].y;

  let i = 0;
  while (i < n - 2 && x > points[i + 1].x) i++;

  const p0 = points[i];
  const p1 = points[i + 1];
  const h = p1.x - p0.x;
  if (h <= 0) return p1.y;

  // Secants either side of each knot; the tangent is a harmonic mean of them, which is what
  // forces the result to stay monotone.
  const secant = (a: CurvePoint, b: CurvePoint) => (b.y - a.y) / (b.x - a.x);
  const d1 = secant(p0, p1);
  const d0 = i > 0 ? secant(points[i - 1], p0) : d1;
  const d2 = i + 2 < n ? secant(p1, points[i + 2]) : d1;

  const tangent = (a: number, b: number) => (a * b <= 0 ? 0 : (2 * a * b) / (a + b));
  const m0 = tangent(d0, d1);
  const m1 = tangent(d1, d2);

  const t = (x - p0.x) / h;
  const t2 = t * t;
  const t3 = t2 * t;

  return (
    (2 * t3 - 3 * t2 + 1) * p0.y +
    (t3 - 2 * t2 + t) * h * m0 +
    (-2 * t3 + 3 * t2) * p1.y +
    (t3 - t2) * h * m1
  );
}

/**
 * Force a control-point list to be non-decreasing in y.
 *
 * `evalCurve` guarantees a monotone *interpolant*, which is not the same guarantee: give it points
 * that already descend and it will faithfully descend between them. A descending tone curve is a
 * region where a brighter scene produces a darker pixel, which prints as posterised banding.
 *
 * That cannot happen to a hand-drawn curve, so nothing needed this until now. It happens readily
 * to a *computed* one — push Fuji's Highlight to +4 and Shadow to +4 on an already-steep base and
 * the 0.25 anchor can end up above the 0.5 anchor. The clamp is deliberately one-directional
 * (each point may not fall below the one before it) rather than a redistribution, so the anchors
 * that did not conflict keep exactly the values that were asked for.
 */
export function resolveMonotonic(points: CurvePoint[]): CurvePoint[] {
  const out = points.map((p) => ({ x: p.x, y: clamp01(p.y) }));
  for (let i = 1; i < out.length; i++) {
    if (out[i].y < out[i - 1].y) out[i].y = out[i - 1].y;
  }
  return out;
}

/**
 * Where Fuji's Highlight and Shadow controls act on the master curve.
 *
 * Two anchors per end, the outer one at 60% of the inner one's shift, so the adjustment tapers
 * toward black and white rather than stopping abruptly and leaving a kink mid-gradient.
 */
const HIGHLIGHT_ANCHORS: ReadonlyArray<readonly [number, number]> = [
  [0.75, 1],
  [0.9, 0.6],
];
const SHADOW_ANCHORS: ReadonlyArray<readonly [number, number]> = [
  [0.25, 1],
  [0.1, 0.6],
];

/** Output shift at the primary anchor per unit of Fuji's Highlight setting. [FIT] */
export const HIGHLIGHT_STEP = 0.022;
/** Output shift at the primary anchor per unit of Fuji's Shadow setting. [FIT] */
export const SHADOW_STEP = 0.02;

/**
 * Fuji's Highlight and Shadow settings, as offsets on a base curve.
 *
 * **The sign convention is counterintuitive and is the thing to get right.** Positive means *more*
 * contrast at that end, at both ends: +1 Highlight makes highlights brighter, and +1 Shadow makes
 * shadows *darker*. Negative flattens. Read as "positive steepens" it is consistent; read as
 * "positive brightens" — the obvious guess — the shadow control comes out backwards, which is the
 * single most common way this gets implemented wrong.
 *
 * Anchors are inserted into the base curve rather than replacing it, so a simulation's own tone
 * curve survives the adjustment instead of being overwritten by it.
 */
export function applyToneOffsets(
  base: CurvePoint[],
  highlight: number,
  shadow: number
): CurvePoint[] {
  if (highlight === 0 && shadow === 0) return base;

  const shifts = new Map<number, number>();
  for (const [x, weight] of HIGHLIGHT_ANCHORS) {
    shifts.set(x, HIGHLIGHT_STEP * highlight * weight);
  }
  for (const [x, weight] of SHADOW_ANCHORS) {
    // Negated: positive Shadow darkens, which is a downward shift of the curve at that end.
    shifts.set(x, -SHADOW_STEP * shadow * weight);
  }

  const xs = new Set([...base.map((p) => p.x), ...shifts.keys()]);
  const points = [...xs]
    .sort((a, b) => a - b)
    .map((x) => ({ x, y: evalCurve(base, x) + (shifts.get(x) ?? 0) }));

  return resolveMonotonic(points);
}

/** True when a curve is the identity, so the bake can skip it entirely. */
export function isLinearCurve(points: CurvePoint[]): boolean {
  return points.every((p) => Math.abs(p.x - p.y) < 1e-9);
}

const CURVE_LUT_SIZE = 1024;

/**
 * Precomputed curve, because the bake evaluates each curve 36k times and the spline search is the
 * expensive part. Linear interpolation between 1024 samples is well below 8-bit quantisation.
 */
export function buildCurveLut(points: CurvePoint[]): Float64Array {
  const lut = new Float64Array(CURVE_LUT_SIZE);
  for (let i = 0; i < CURVE_LUT_SIZE; i++) {
    lut[i] = evalCurve(points, i / (CURVE_LUT_SIZE - 1));
  }
  return lut;
}

export function sampleCurveLut(lut: Float64Array, x: number): number {
  const f = clamp01(x) * (CURVE_LUT_SIZE - 1);
  const i = Math.floor(f);
  if (i >= CURVE_LUT_SIZE - 1) return lut[CURVE_LUT_SIZE - 1];
  return lerp(lut[i], lut[i + 1], f - i);
}

/**
 * Pull the top of the range away from the clipping point.
 *
 * Distinct from the master curve on purpose: rolloff needs to act *only* where the signal is
 * approaching white, and folding that into the master curve would mean redrawing the whole curve
 * every time you wanted to protect a sky.
 *
 * The hyperbolic form is chosen so the slope is exactly 1 where it meets the untouched range —
 * the curve is C¹ across the knee. An earlier version rescaled the compressed segment so that
 * white stayed white, which put a *slope* discontinuity at the knee: invisible in a test that
 * checks monotonicity, plainly visible in a sky as a hard contour along one brightness, and
 * measurably the largest single contributor to LUT reconstruction error.
 *
 * The price is that white no longer maps to white — at amount 0.35, 1.0 lands near 0.955. That is
 * not a compromise, it *is* highlight rolloff: specular highlights become near-white with detail
 * instead of clipping flat. A concave curve cannot both keep unit slope at the knee and preserve
 * white; the two requirements are mutually exclusive, and this is the one worth keeping.
 */
export function applyHighlightRolloff(v: number, amount: number): number {
  if (amount <= 0) return v;
  const knee = lerp(1, 0.5, amount);
  if (v <= knee) return v;
  const over = (v - knee) / (1 - knee);
  return knee + (1 - knee) * (over / (1 + amount * over));
}

/**
 * Lift black off zero. This is most of what reads as "faded film", and it is destructive by
 * definition — there is no way back to true black once the shadows are compressed upward.
 */
export function applyShadowLift(v: number, amount: number): number {
  if (amount <= 0) return v;
  const floor = amount * 0.25;
  return floor + v * (1 - floor);
}

/** Input black/white points, remapped to the full range before any curve sees the value. */
export function applyLevels(v: number, black: number, white: number): number {
  if (white <= black) return v;
  return clamp01((v - black) / (white - black));
}
