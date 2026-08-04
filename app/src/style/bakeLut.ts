/**
 * The optimisation this whole pipeline is built around.
 *
 * White balance, levels, every tone curve, highlight rolloff, shadow lift, saturation, both hue
 * wheels, skin protection, the chrome effect and split toning are each a *stateless function of
 * RGB alone*. Composed, they are still one function of RGB. So instead of running twenty
 * operations per pixel per frame, we evaluate that one function across a grid whenever a
 * parameter changes and hand the GPU a lookup table.
 *
 * The result: the entire colour and tone layer costs **one texture fetch per pixel**, no matter
 * how many parameters are turned on. Adding a new colour control from the reference doc adds
 * nothing to the frame budget — it only has to be implemented in `applyRecipeCpu` below.
 *
 * What cannot live here: anything that needs a neighbouring pixel (sharpen, blur, halation) or
 * the pixel's position (grain, vignette). Those stay in the shader.
 */

import {
  applyChromeEffect,
  applyChromeFxBlue,
  applySaturation,
  applySplitTone,
  applyWhiteBalanceGains,
  hslToRgb,
  rgbToHsl,
  sampleWheel,
  skinWeight,
  splitToneTints,
  whiteBalanceGains,
  type RGB,
  type SplitToneTints,
} from './color';
import {
  applyHighlightRolloff,
  applyLevels,
  applyShadowLift,
  buildCurveLut,
  clamp01,
  isLinearCurve,
  lerp,
  sampleCurveLut,
} from './curves';
import type { Recipe } from './recipe';

/**
 * Cube resolution.
 *
 * 33 is the film-industry default and it is **not enough here**, which is worth recording because
 * it is counter-intuitive. Measured against the reference implementation at inter-node midpoints,
 * a 33³ cube reconstructs the Velvia preset with up to 8/255 of error — visible as blotching in
 * smooth gradients. Not because any one operation is unstable, but because saturation, both hue
 * wheels, the chrome effect and split toning each contribute curvature and they compound.
 * Tetrahedral interpolation only brought that to 5.5/255, and moving the per-channel work into a
 * separate 1D shaper barely moved it at all — the residue is genuinely three-dimensional.
 *
 * At 65 the error is 0.5/255, which is the 8-bit storage floor: exact, as far as the texture can
 * represent. The cost is 1.07 MB of GPU memory, which is nothing, and a slower bake, which is
 * addressed by hoisting everything constant out of the loop below.
 */
export const LUT_SIZE = 65;

/**
 * Slices are tiled in a grid rather than laid end to end.
 *
 * A single row would be 65 × 65 = 4225 texels wide, past the 4096 limit that older mobile GPUs
 * guarantee — the texture would fail to allocate on exactly the cheap hardware most likely to be
 * running this. A 9 × 8 grid is 585 × 520 and safe everywhere.
 */
export const LUT_TILES_X = Math.ceil(Math.sqrt(LUT_SIZE));
export const LUT_TILES_Y = Math.ceil(LUT_SIZE / LUT_TILES_X);
export const LUT_TEXTURE_WIDTH = LUT_TILES_X * LUT_SIZE;
export const LUT_TEXTURE_HEIGHT = LUT_TILES_Y * LUT_SIZE;

export interface BakedLut {
  /** RGBA8888, `LUT_TEXTURE_WIDTH × LUT_TEXTURE_HEIGHT`. */
  data: Uint8Array;
  /**
   * True when the recipe's colour and tone modules amount to a no-op. The renderer bypasses the
   * lookup entirely in that case, so a neutral preset is bit-for-bit the untouched frame rather
   * than the frame round-tripped through an 8-bit cube.
   */
  identity: boolean;
}

/**
 * Everything about a recipe that is constant across the bake.
 *
 * This exists purely for speed, and it is worth the indirection: the naive version recomputes the
 * white balance normalisation and all three split-tone colours for every one of 274,625 samples.
 * The `has*` flags let whole stages — each of which costs an HSL round trip — be skipped outright
 * when a recipe does not use them.
 */
export interface Prepared {
  recipe: Recipe;
  master: Float64Array | null;
  r: Float64Array | null;
  g: Float64Array | null;
  b: Float64Array | null;
  wbGains: RGB | null;
  splitTints: SplitToneTints;
  hasLevels: boolean;
  hasSkin: boolean;
  hasSaturation: boolean;
  hasWheel: boolean;
  hasChrome: boolean;
  hasFxBlue: boolean;
}

export function prepare(recipe: Recipe): Prepared {
  const t = recipe.tone;
  const c = recipe.color;
  const toneOn = t.enabled;
  const colorOn = c.enabled;

  return {
    recipe,
    master: toneOn && !isLinearCurve(t.curve) ? buildCurveLut(t.curve) : null,
    r: toneOn && !isLinearCurve(t.curveR) ? buildCurveLut(t.curveR) : null,
    g: toneOn && !isLinearCurve(t.curveG) ? buildCurveLut(t.curveG) : null,
    b: toneOn && !isLinearCurve(t.curveB) ? buildCurveLut(t.curveB) : null,
    wbGains:
      colorOn && (c.temperature !== 0 || c.tint !== 0)
        ? whiteBalanceGains(c.temperature, c.tint)
        : null,
    splitTints: splitToneTints(c.splitTone),
    hasLevels: toneOn && (t.blackPoint !== 0 || t.whitePoint !== 1),
    hasSkin: colorOn && c.skinProtect > 0,
    hasSaturation: colorOn && c.saturation !== 1,
    hasWheel: colorOn && (c.hueSaturation.some((v) => v !== 1) || c.hueShift.some((v) => v !== 0)),
    hasChrome: colorOn && c.chromeEffect.compression > 0 && c.chromeEffect.threshold < 1,
    hasFxBlue: colorOn && (c.chromeFxBlue.lumaScale !== 1 || c.chromeFxBlue.satBoost !== 1),
  };
}

/**
 * The look, evaluated directly. This is the reference implementation: the baked LUT must agree
 * with it, and so must the shader. When something looks wrong, this is the definition of right.
 *
 * Exposure is **not** here. It is applied in linear light before the lookup so that dragging an
 * exposure slider costs a uniform update rather than a rebake.
 *
 * Order is not arbitrary — it follows a real ISP: balance the light first, then set the range it
 * occupies, then shape contrast, then work on colour, and only then tint by zone.
 */
export function applyRecipeCpu(input: RGB, recipe: Recipe, prepared?: Prepared): RGB {
  const p = prepared ?? prepare(recipe);
  const { color, tone } = recipe;

  let out: RGB = [clamp01(input[0]), clamp01(input[1]), clamp01(input[2])];

  if (p.wbGains) out = applyWhiteBalanceGains(out, p.wbGains);

  if (tone.enabled) {
    if (p.hasLevels) {
      out = [
        applyLevels(out[0], tone.blackPoint, tone.whitePoint),
        applyLevels(out[1], tone.blackPoint, tone.whitePoint),
        applyLevels(out[2], tone.blackPoint, tone.whitePoint),
      ];
    }

    // Per-channel before master: the channel curves define the *colour* of the contrast, and the
    // master then shapes the result as a whole. Reversing them makes the channel curves fight
    // whatever the master just did.
    if (p.r) out[0] = sampleCurveLut(p.r, out[0]);
    if (p.g) out[1] = sampleCurveLut(p.g, out[1]);
    if (p.b) out[2] = sampleCurveLut(p.b, out[2]);

    if (p.master) {
      out = [
        sampleCurveLut(p.master, out[0]),
        sampleCurveLut(p.master, out[1]),
        sampleCurveLut(p.master, out[2]),
      ];
    }

    if (tone.highlightRolloff > 0) {
      out = [
        applyHighlightRolloff(out[0], tone.highlightRolloff),
        applyHighlightRolloff(out[1], tone.highlightRolloff),
        applyHighlightRolloff(out[2], tone.highlightRolloff),
      ];
    }

    if (tone.shadowLift > 0) {
      out = [
        applyShadowLift(out[0], tone.shadowLift),
        applyShadowLift(out[1], tone.shadowLift),
        applyShadowLift(out[2], tone.shadowLift),
      ];
    }
  }

  if (color.enabled) {
    // Skin is measured *before* anything moves it, so the protection does not itself drift as the
    // wheels push the hue around.
    let skin = 0;
    if (p.hasSkin) {
      const [h0, s0] = rgbToHsl(out[0], out[1], out[2]);
      skin = color.skinProtect * skinWeight(h0, s0);
    }

    if (p.hasSaturation) out = applySaturation(out, lerp(color.saturation, 1, skin));

    if (p.hasWheel) {
      const [h1, s1, l1] = rgbToHsl(out[0], out[1], out[2]);
      const wheelSat = lerp(sampleWheel(color.hueSaturation, h1), 1, skin);
      const wheelRot = sampleWheel(color.hueShift, h1) * (1 - skin);
      if (wheelSat !== 1 || wheelRot !== 0) {
        out = hslToRgb(h1 + wheelRot, clamp01(s1 * wheelSat), l1);
      }
    }

    // Both chrome effects act on the graded colour, after the wheels have put it where the look
    // wants it — they are corrections to the *result*, not inputs to it.
    if (p.hasChrome) out = applyChromeEffect(out, color.chromeEffect);
    if (p.hasFxBlue) out = applyChromeFxBlue(out, color.chromeFxBlue);
    if (p.splitTints.active) out = applySplitTone(out, color.splitTone, p.splitTints);
  }

  return [clamp01(out[0]), clamp01(out[1]), clamp01(out[2])];
}

/**
 * Whether the colour and tone modules leave the image alone. Used to bypass the lookup entirely,
 * which is what makes the Neutral preset a true no-op instead of a very good approximation.
 */
export function isColorToneNeutral(recipe: Recipe): boolean {
  const { color, tone } = recipe;

  if (color.enabled) {
    if (color.temperature !== 0 || color.tint !== 0) return false;
    if (color.saturation !== 1) return false;
    if (color.hueSaturation.some((v) => v !== 1)) return false;
    if (color.hueShift.some((v) => v !== 0)) return false;
    if (color.chromeEffect.compression !== 0 && color.chromeEffect.threshold < 1) return false;
    if (color.chromeFxBlue.lumaScale !== 1 || color.chromeFxBlue.satBoost !== 1) return false;
    const s = color.splitTone;
    if (s.shadows.strength !== 0 || s.midtones.strength !== 0 || s.highlights.strength !== 0) {
      return false;
    }
  }

  if (tone.enabled) {
    if (tone.blackPoint !== 0 || tone.whitePoint !== 1) return false;
    if (tone.highlightRolloff !== 0 || tone.shadowLift !== 0) return false;
    if (![tone.curve, tone.curveR, tone.curveG, tone.curveB].every(isLinearCurve)) return false;
  }

  return true;
}

/** Where slice `b` of the cube starts in the tiled texture. */
export function sliceOrigin(b: number): { x: number; y: number } {
  return { x: (b % LUT_TILES_X) * LUT_SIZE, y: Math.floor(b / LUT_TILES_X) * LUT_SIZE };
}

/**
 * Evaluate the recipe across the cube.
 *
 * Blue selects a tile, red runs along x within it, green runs down y. SkSL runtime effects have
 * no 3D sampler, so the third axis is a manual lerp between two tiles — see shader.ts.
 *
 * ~275k evaluations. This runs when a recipe changes, never on the frame path.
 */
export function bakeLut(recipe: Recipe): BakedLut {
  const data = new Uint8Array(LUT_TEXTURE_WIDTH * LUT_TEXTURE_HEIGHT * 4);
  // Opaque everywhere, including the tiles past slice 64 that the grid leaves over. Those are
  // never sampled, but an image with transparent regions invites the renderer to premultiply and
  // quietly zero the colour channels it reads back.
  for (let i = 3; i < data.length; i += 4) data[i] = 255;

  const identity = isColorToneNeutral(recipe);
  const prepared = prepare(recipe);
  const last = LUT_SIZE - 1;
  const probe: RGB = [0, 0, 0];

  for (let b = 0; b < LUT_SIZE; b++) {
    const origin = sliceOrigin(b);
    probe[2] = b / last;

    for (let g = 0; g < LUT_SIZE; g++) {
      const rowOffset = ((origin.y + g) * LUT_TEXTURE_WIDTH + origin.x) * 4;
      probe[1] = g / last;

      for (let r = 0; r < LUT_SIZE; r++) {
        probe[0] = r / last;
        const out = applyRecipeCpu(probe, recipe, prepared);
        const i = rowOffset + r * 4;
        data[i] = Math.round(out[0] * 255);
        data[i + 1] = Math.round(out[1] * 255);
        data[i + 2] = Math.round(out[2] * 255);
        data[i + 3] = 255;
      }
    }
  }

  return { data, identity };
}

/**
 * Sample a baked cube the way the shader does — bilinear across red/green within a tile, then a
 * linear blend between the two blue tiles.
 *
 * Exists so the LUT can be checked against `applyRecipeCpu` in Node, on the laptop, before any of
 * this reaches a phone. Numeric colour bugs are close to undebuggable through a viewfinder.
 */
export function sampleLut(data: Uint8Array, input: RGB): RGB {
  const last = LUT_SIZE - 1;
  const r = clamp01(input[0]) * last;
  const g = clamp01(input[1]) * last;
  const b = clamp01(input[2]) * last;

  const r0 = Math.floor(r);
  const g0 = Math.floor(g);
  const b0 = Math.floor(b);
  const r1 = Math.min(r0 + 1, last);
  const g1 = Math.min(g0 + 1, last);
  const b1 = Math.min(b0 + 1, last);
  const fr = r - r0;
  const fg = g - g0;
  const fb = b - b0;

  const at = (ri: number, gi: number, bi: number, c: number) => {
    const o = sliceOrigin(bi);
    return data[((o.y + gi) * LUT_TEXTURE_WIDTH + o.x + ri) * 4 + c] / 255;
  };

  const out: RGB = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const c00 = lerp(at(r0, g0, b0, c), at(r1, g0, b0, c), fr);
    const c10 = lerp(at(r0, g1, b0, c), at(r1, g1, b0, c), fr);
    const c01 = lerp(at(r0, g0, b1, c), at(r1, g0, b1, c), fr);
    const c11 = lerp(at(r0, g1, b1, c), at(r1, g1, b1, c), fr);
    out[c] = lerp(lerp(c00, c10, fg), lerp(c01, c11, fg), fb);
  }
  return out;
}
