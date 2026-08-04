/**
 * The looks that ship.
 *
 * Two, deliberately. `Neutral` is the control case — it must be bit-for-bit identical to no
 * pipeline at all, and if it is not then every other measurement in this directory is suspect.
 * `Classic Chrome` is the one that has to justify the whole milestone.
 *
 * The earlier Velvia/Classic/Mono set was hand-tuned by eye and is gone. Not because it looked
 * bad, but because "tuned by eye" is a dead end: there is no way to tell whether a change made it
 * more like the film or just more like something. Building against a written parameter reference
 * means every value has a source and a confidence tag, and a wrong one is a wrong *number* that
 * can be corrected rather than a matter of taste.
 *
 * See fuji.ts for the translation and for what the numbers are worth.
 */

import { simulationRecipe } from './fuji';
import { neutralRecipe, type Recipe } from './recipe';

/** The control case. Must render bit-for-bit identical to no pipeline at all. */
export const NEUTRAL = neutralRecipe('Neutral');

/**
 * Muted, cool, documentary.
 *
 * Its conventional settings — Color +1, Highlight +1, Shadow +1, NR −3, Chrome Strong, FX Blue
 * Weak, weak/small grain — are the ones published recipes converge on rather than anything Fuji
 * states, so they are a starting point rather than a target.
 */
export const CLASSIC_CHROME = simulationRecipe('Classic Chrome', 'classicChrome', {
  /*
   * The one deviation from the conventional settings, and it is a resolution problem rather than
   * a taste one.
   *
   * That row calls for weak/small grain. Fuji's grain is roughly pixel-scale on a 40MP file, so
   * matching it as a fraction of the frame lands at **0.25px** on a 1280-wide preview — below what
   * a pixel can represent. The shader floors the cell at one pixel, which turns a fine emulsion
   * texture into one-pixel coloured noise at 35% strength. That does not read as film; it reads as
   * a bad sensor, and it is louder than Fuji's grain rather than quieter.
   *
   * Off is closer to the target than a wrong-scale approximation of it. Fuji's weak/small grain is
   * nearly invisible anyway — showing nothing is a smaller error than showing noise.
   *
   * Turn this back on the day the frame is large enough to hold it. Nothing else changes: the size
   * is already a fraction of the frame, so it starts rendering correctly by itself.
   */
  grain: { roughness: 'off', size: 'small' },
});

/**
 * The baseline rendering, which should look like almost nothing.
 *
 * Not in the strip, and that is the point: it is a diagnostic. Our input is a JPEG a camera has
 * already rendered, so a correct Provia on top of it is close to a no-op — the standard rendering
 * has already happened once. If this one visibly changes the image, something upstream is wrong
 * and it will be wrong underneath every other look too.
 */
export const PROVIA = simulationRecipe('Provia', 'provia');

/**
 * Everything on at once. Not a look — a test fixture, and it earns its place in the shipping file
 * rather than the test file because it has to stay in step with the Recipe type.
 *
 * Two jobs. It is the worst case for LUT reconstruction error, because saturation, both hue
 * wheels, both chrome effects and split toning each contribute curvature and they compound — so
 * measuring the cube against a *plausible* recipe measures nothing much. And it keeps halation,
 * bloom, aberration and artifacts covered now that no shipping preset uses them: every Fuji-
 * matching recipe has them off, correctly, which would otherwise silently retire the tests for
 * four subsystems the moment the old presets were deleted.
 */
export const STRESS: Recipe = (() => {
  const r = neutralRecipe('Stress');
  r.color.temperature = -14;
  r.color.tint = 9;
  r.color.saturation = 1.4;
  r.color.hueSaturation = [1.3, 0.7, 1.25, 0.65, 1.35, 0.8, 1.2, 0.75, 1.3, 0.7, 1.25, 0.8];
  r.color.hueShift = [12, -14, 10, -16, 14, -10, 8, -12, 10, -8, 12, -10];
  r.color.skinProtect = 0.5;
  r.color.chromeEffect = { threshold: 0.5, compression: 0.4, lumaGate: 0.4 };
  r.color.chromeFxBlue = { lumaScale: 0.82, satBoost: 1.15 };
  r.color.splitTone = {
    shadows: { hue: 215, strength: 0.35 },
    midtones: { hue: 120, strength: 0.2 },
    highlights: { hue: 40, strength: 0.3 },
  };
  r.tone.curve = [
    { x: 0, y: 0 },
    { x: 0.2, y: 0.1 },
    { x: 0.5, y: 0.52 },
    { x: 0.8, y: 0.92 },
    { x: 1, y: 1 },
  ];
  r.tone.curveR = [
    { x: 0, y: 0.02 },
    { x: 0.5, y: 0.44 },
    { x: 1, y: 1 },
  ];
  r.tone.curveB = [
    { x: 0, y: 0.06 },
    { x: 0.5, y: 0.55 },
    { x: 1, y: 0.94 },
  ];
  r.tone.blackPoint = 0.02;
  r.tone.whitePoint = 0.97;
  r.tone.highlightRolloff = 0.4;
  r.tone.shadowLift = 0.18;
  r.detail.sharpen = { amount: 0.6, radius: 0.0012, threshold: 0.02 };
  r.detail.clarity = 0.3;
  r.detail.noiseReduction = { luma: 0.2, chroma: 0.6 };
  r.detail.outputSharpen = 0.25;
  r.film.grain = { intensity: 0.3, size: 0.002, roughness: 0.6, colored: true, isoLink: 0.8 };
  r.film.vignette = { strength: 0.25, radius: 0.68, softness: 0.55 };
  r.film.halation = { strength: 0.35, threshold: 0.7, radius: 0.015, hue: 14 };
  r.film.bloom = { strength: 0.25, threshold: 0.78, radius: 0.03 };
  r.film.aberration = { strength: 0.0012 };
  r.film.artifacts = {
    dust: 0.3,
    scratches: 0.25,
    lightLeak: 0.2,
    lightLeakAngle: 200,
    lightLeakHue: 30,
  };
  return r;
})();

export const PRESETS: Recipe[] = [NEUTRAL, CLASSIC_CHROME];

export function presetByName(name: string): Recipe | undefined {
  return PRESETS.find((p) => p.name === name);
}
