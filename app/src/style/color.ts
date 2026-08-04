/**
 * Colour manipulation. Pure maths — see recipe.ts.
 *
 * Everything here takes and returns an `[r, g, b]` triple. Values are display-referred 0..1
 * (i.e. sRGB-encoded) unless a function's name says otherwise, because that is the space tone
 * curves and saturation are conventionally defined in and the space the eye judges.
 */

import { clamp01, lerp, linearToSrgb, luma, smoothstep, srgbToLinear } from './curves';
import { HUE_WHEEL_POINTS, type ColorModule, type SplitToneZone } from './recipe';

export type RGB = [number, number, number];

// --- space conversions ---

export function rgbToHsl(r: number, g: number, b: number): RGB {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;

  if (max === min) return [0, 0, l];

  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);

  let h: number;
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
  else if (max === g) h = ((b - r) / d + 2) / 6;
  else h = ((r - g) / d + 4) / 6;

  return [h * 360, s, l];
}

function hueToChannel(p: number, q: number, t: number): number {
  let x = t;
  if (x < 0) x += 1;
  if (x > 1) x -= 1;
  if (x < 1 / 6) return p + (q - p) * 6 * x;
  if (x < 1 / 2) return q;
  if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6;
  return p;
}

export function hslToRgb(h: number, s: number, l: number): RGB {
  if (s <= 0) return [l, l, l];

  const hn = (((h % 360) + 360) % 360) / 360;
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;

  return [hueToChannel(p, q, hn + 1 / 3), hueToChannel(p, q, hn), hueToChannel(p, q, hn - 1 / 3)];
}

// --- white balance ---

/**
 * Per-channel linear gains for a white balance nudge.
 *
 * Split out from the pixel loop because it is constant for a whole bake — recomputing three
 * divisions and a luma per photosite across a 65³ cube is a quarter of a million wasted
 * normalisations.
 *
 * The gains are renormalised against Rec.709 luma so that warming an image does not also
 * brighten it: temperature and exposure have to stay independent controls or neither is usable.
 */
export function whiteBalanceGains(temperature: number, tint: number): RGB {
  const t = temperature / 100;
  const g = tint / 100;

  const gr = 1 + 0.25 * t + 0.06 * g;
  const gg = 1 - 0.12 * g;
  const gb = 1 - 0.25 * t + 0.06 * g;

  const norm = luma(gr, gg, gb);
  return norm > 0 ? [gr / norm, gg / norm, gb / norm] : [gr, gg, gb];
}

/**
 * Apply precomputed gains in **linear** light, because that is where a change of illuminant
 * actually is a per-channel gain. Doing it on gamma-encoded values is the classic shortcut and it
 * produces the wrong hue shift in the shadows.
 */
export function applyWhiteBalanceGains(rgb: RGB, gains: RGB): RGB {
  return [
    clamp01(linearToSrgb(Math.max(0, srgbToLinear(rgb[0]) * gains[0]))),
    clamp01(linearToSrgb(Math.max(0, srgbToLinear(rgb[1]) * gains[1]))),
    clamp01(linearToSrgb(Math.max(0, srgbToLinear(rgb[2]) * gains[2]))),
  ];
}

/** Convenience wrapper. Fine for one-off use; the bake hoists the gains instead. */
export function applyWhiteBalance(rgb: RGB, temperature: number, tint: number): RGB {
  if (temperature === 0 && tint === 0) return rgb;
  return applyWhiteBalanceGains(rgb, whiteBalanceGains(temperature, tint));
}

/** Exposure in stops, applied in linear light. Kept out of the LUT — see recipe.ts. */
export function applyExposure(rgb: RGB, stops: number): RGB {
  if (stops === 0) return rgb;
  const gain = Math.pow(2, stops);
  return [
    clamp01(linearToSrgb(srgbToLinear(rgb[0]) * gain)),
    clamp01(linearToSrgb(srgbToLinear(rgb[1]) * gain)),
    clamp01(linearToSrgb(srgbToLinear(rgb[2]) * gain)),
  ];
}

// --- saturation ---

/** Luma-preserving saturation: pulls toward the pixel's own grey rather than toward mid-grey. */
export function applySaturation(rgb: RGB, amount: number): RGB {
  if (amount === 1) return rgb;
  const l = luma(rgb[0], rgb[1], rgb[2]);
  return [
    clamp01(lerp(l, rgb[0], amount)),
    clamp01(lerp(l, rgb[1], amount)),
    clamp01(lerp(l, rgb[2], amount)),
  ];
}

// --- hue wheels ---

const WHEEL_STEP = 360 / HUE_WHEEL_POINTS;

/**
 * Sample a 12-point wheel at an arbitrary hue, wrapping at 360°.
 *
 * Wrapping is the obvious subtlety: red sits at both ends of the wheel, so an implementation that
 * clamps instead of wraps puts a visible seam through every red object in the frame.
 *
 * The less obvious one is *smoothness*. Linear interpolation between spokes leaves a slope
 * discontinuity every 30°, and a hue wheel with twelve creases in it prints twelve faint contours
 * across any smooth colour gradient. Catmull-Rom is C¹ everywhere and costs three more
 * multiplies. Overshoot — the reason this spline is wrong for tone curves — is harmless here: a
 * saturation multiplier that briefly exceeds its neighbours is a nuance, not an inversion.
 */
export function sampleWheel(wheel: number[], hue: number): number {
  const h = (((hue % 360) + 360) % 360) / WHEEL_STEP;
  const i = Math.floor(h);
  const t = h - i;

  const at = (k: number) => wheel[((k % HUE_WHEEL_POINTS) + HUE_WHEEL_POINTS) % HUE_WHEEL_POINTS];
  const p0 = at(i - 1);
  const p1 = at(i);
  const p2 = at(i + 1);
  const p3 = at(i + 2);

  const t2 = t * t;
  const t3 = t2 * t;
  return (
    0.5 *
    (2 * p1 +
      (-p0 + p2) * t +
      (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
      (-p0 + 3 * p1 - 3 * p2 + p3) * t3)
  );
}

/**
 * How much this pixel counts as skin, 0..1.
 *
 * Skin occupies a narrow hue band (roughly 15–45°) at low-to-moderate saturation. The saturation
 * term matters as much as the hue: a fully saturated red is not skin, and protecting it would
 * make every hue-wheel control feel broken on exactly the colours people push hardest.
 */
export function skinWeight(hue: number, saturation: number): number {
  const h = ((hue % 360) + 360) % 360;
  const hueTerm = smoothstep(5, 18, h) * (1 - smoothstep(42, 60, h));
  const satTerm = 1 - smoothstep(0.45, 0.8, saturation);
  return hueTerm * satTerm;
}

// --- Colour Chrome Effect ---

/** Width of the soft knee above the saturation threshold, in saturation units. */
const CHROME_KNEE = 0.2;
/** Width of the luma gate's ramp. */
const CHROME_GATE_RAMP = 0.15;
/**
 * How much luma is lost where compression is fully applied.
 *
 * Small, and doing the whole job: without it the effect is only "less saturated", and *deeper* is
 * what it is supposed to read as. The depth comes from here, not from the saturation change.
 */
const CHROME_LUMA_DROP = 0.06;

/**
 * Compress saturation where the pixel is already both bright and saturated.
 *
 * The problem this solves: a global saturation push has nowhere to go once a channel is at 1.0,
 * so vivid reds and sunsets stop gaining colour and start losing *detail* — they flatten into
 * shapes. Backing saturation off precisely in that region keeps the texture.
 *
 * Both gates are ramps rather than the hard `if (s > threshold)` the parameters imply. A hard cut
 * is continuous in value but not in slope, and a slope discontinuity partway up a saturation
 * gradient prints as a visible contour along one colour — the same failure the highlight rolloff
 * knee had, and the same fix.
 *
 * Lightness here is HSL's, not Rec.709 luma. They disagree, but the round trip through HSL is
 * already paid for by the saturation change, and a second conversion to buy a slightly different
 * definition of "bright" would not be visible in an effect this subtle.
 */
export function applyChromeEffect(rgb: RGB, chrome: ColorModule['chromeEffect']): RGB {
  if (chrome.compression <= 0 || chrome.threshold >= 1) return rgb;

  const [h, s, l] = rgbToHsl(rgb[0], rgb[1], rgb[2]);
  const satGate = smoothstep(chrome.threshold, Math.min(1, chrome.threshold + CHROME_KNEE), s);
  if (satGate <= 0) return rgb;

  const lumaGate = smoothstep(chrome.lumaGate, chrome.lumaGate + CHROME_GATE_RAMP, l);
  if (lumaGate <= 0) return rgb;

  const applied = chrome.compression * satGate * lumaGate;
  return hslToRgb(
    h,
    clamp01(chrome.threshold + (s - chrome.threshold) * (1 - applied)),
    clamp01(l * (1 - CHROME_LUMA_DROP * applied))
  );
}

// --- Colour Chrome FX Blue ---

/** The band FX Blue acts on, in degrees, and the width of the falloff either side of it. */
const BLUE_RANGE: readonly [number, number] = [200, 260];
const BLUE_FALLOFF = 20;

/**
 * Saturation below which a pixel does not count as blue at all.
 *
 * Set high, and measured rather than guessed. A real sky sits at HSL saturation around 0.58 at
 * every lightness from deep zenith blue to near-white haze, so a gate that closes below 0.55 costs
 * nothing this effect is for. What it buys is two things:
 *
 * **The obvious one.** `rgbToHsl` reports hue 0 for a true grey, but a *nearly* grey pixel carries
 * whatever hue its noise points at, and any real frame is full of faintly blue near-greys.
 * Darkening a random subset of them reads as mottling on overcast sky and white walls.
 *
 * **The one that was actually measured.** Near the achromatic axis, hue moves absurdly fast — 15°
 * between adjacent nodes of the colour cube at (0.87, 0.88, 0.93) — so a hue-gated effect there is
 * not something a trilinear lookup can reconstruct. At the original 0.05–0.2 gate this was the
 * single largest source of LUT error in the whole pipeline, 6.4/255 on Classic Chrome against 1.4
 * for everything else combined, and it landed on pale near-white blues: skies and walls, which is
 * exactly where banding is most visible. Widening the gate removed it outright.
 *
 * The general lesson, which applies to the hue wheels too: a hue-gated effect must fade out before
 * hue stops being well-defined, or it cannot be tabulated.
 */
const BLUE_SATURATION_GATE: readonly [number, number] = [0.3, 0.55];

/** How much this pixel counts as "blue", 0..1. */
export function blueWeight(hue: number, saturation: number): number {
  const h = ((hue % 360) + 360) % 360;
  const [lo, hi] = BLUE_RANGE;
  const band = smoothstep(lo - BLUE_FALLOFF, lo, h) * (1 - smoothstep(hi, hi + BLUE_FALLOFF, h));
  return band * smoothstep(BLUE_SATURATION_GATE[0], BLUE_SATURATION_GATE[1], saturation);
}

/**
 * Blue-only, and mostly a luminance change.
 *
 * The counterintuitive part is that the effect people describe as "more contrast in the sky" is
 * achieved by making blue *darker*, not more saturated. Saturation is already near its ceiling in
 * a deep sky; luminance is where the separation is still available.
 */
export function applyChromeFxBlue(rgb: RGB, fx: ColorModule['chromeFxBlue']): RGB {
  if (fx.lumaScale === 1 && fx.satBoost === 1) return rgb;

  const [h, s, l] = rgbToHsl(rgb[0], rgb[1], rgb[2]);
  const w = blueWeight(h, s);
  if (w <= 0) return rgb;

  return hslToRgb(h, clamp01(s * lerp(1, fx.satBoost, w)), clamp01(l * lerp(1, fx.lumaScale, w)));
}

// --- split toning ---

/**
 * The three tint directions and their strengths, resolved once per recipe.
 *
 * Each zone's colour is a constant, so computing it inside the pixel loop — as the obvious
 * implementation does — means three HSL conversions per sample that always return the same
 * answer. Across a 65³ bake that is 800k pointless conversions.
 */
export interface SplitToneTints {
  shadows: RGB;
  midtones: RGB;
  highlights: RGB;
  active: boolean;
}

export function splitToneTints(split: ColorModule['splitTone']): SplitToneTints {
  return {
    shadows: hslToRgb(split.shadows.hue, 1, 0.5),
    midtones: hslToRgb(split.midtones.hue, 1, 0.5),
    highlights: hslToRgb(split.highlights.hue, 1, 0.5),
    active:
      split.shadows.strength > 0 || split.midtones.strength > 0 || split.highlights.strength > 0,
  };
}

function zoneTint(zone: SplitToneZone, tint: RGB, weight: number, rgb: RGB): RGB {
  if (zone.strength <= 0 || weight <= 0) return rgb;
  const k = zone.strength * weight * 0.5;
  return [
    clamp01(rgb[0] + (tint[0] - 0.5) * k),
    clamp01(rgb[1] + (tint[1] - 0.5) * k),
    clamp01(rgb[2] + (tint[2] - 0.5) * k),
  ];
}

/**
 * Independent colour casts for shadows, midtones and highlights.
 *
 * The three luminance windows overlap deliberately. Hard-edged zones produce a visible contour
 * wherever the image crosses a boundary, which is the one artefact split toning must not have.
 */
export function applySplitTone(
  rgb: RGB,
  split: ColorModule['splitTone'],
  tints: SplitToneTints
): RGB {
  const l = luma(rgb[0], rgb[1], rgb[2]);

  const shadowW = 1 - smoothstep(0, 0.5, l);
  const highlightW = smoothstep(0.5, 1, l);
  const midW = 1 - shadowW - highlightW;

  let out = zoneTint(split.shadows, tints.shadows, shadowW, rgb);
  out = zoneTint(split.midtones, tints.midtones, Math.max(0, midW), out);
  out = zoneTint(split.highlights, tints.highlights, highlightW, out);
  return out;
}
