/**
 * Verification for the colour pipeline. Runs in Node on the laptop — `npm run test:style`.
 *
 * The point of keeping app/src/style free of React, Skia and react-native is precisely this file.
 * Numeric colour code fails in ways that look like "the picture is a bit wrong", which is close
 * to undebuggable through a viewfinder on a phone, and trivially bisectable here.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  applyRecipeCpu,
  bakeLut,
  isColorToneNeutral,
  LUT_SIZE,
  LUT_TEXTURE_HEIGHT,
  LUT_TEXTURE_WIDTH,
  LUT_TILES_X,
  LUT_TILES_Y,
  prepare,
  sampleLut,
} from './bakeLut';
import { PREVIEW_HEADER_SIZE } from '../camera/framing';
import { describeBytes, toStandaloneBytes } from './bytes';
import {
  applyChromeEffect,
  applyChromeFxBlue,
  blueWeight,
  hslToRgb,
  rgbToHsl,
  sampleWheel,
  skinWeight,
  type RGB,
} from './color';
import { fitFrame } from './fit';
import {
  applyToneOffsets,
  evalCurve,
  linearToSrgb,
  linearToSrgbExact,
  luma,
  resolveMonotonic,
  srgbToLinear,
  srgbToLinearExact,
} from './curves';
import { defaultFujiSettings, fujiRecipe, simulationRecipe } from './fuji';
import { CLASSIC_CHROME, NEUTRAL, PRESETS, PROVIA, STRESS } from './presets';
import { neutralRecipe, type Recipe } from './recipe';
import {
  buildUniforms,
  grainIntensityFor,
  halationTint,
  resolveBloom,
  STYLE_SHADER_SOURCE,
  UNIFORM_FLOAT_COUNT,
} from './shader';

/** Everything worth baking: what ships, plus the fixture that exercises the awkward paths. */
const ALL_RECIPES: Recipe[] = [...PRESETS, PROVIA, STRESS];

/** A general-purpose sweep of the colour cube — 18³ = 5832 probes. */
function forEachProbe(fn: (rgb: RGB) => void): void {
  const steps = 18;
  for (let r = 0; r < steps; r++) {
    for (let g = 0; g < steps; g++) {
      for (let b = 0; b < steps; b++) {
        fn([r / (steps - 1), g / (steps - 1), b / (steps - 1)]);
      }
    }
  }
}

/**
 * Probes placed exactly halfway between LUT nodes — the worst case for interpolation, and the
 * only placement that measures anything at all.
 *
 * This is not a detail. The first version of this test swept a 17-step grid, and 17 steps over a
 * 33-node cube puts *every single probe exactly on a node*, where the table is exact by
 * construction. It passed comfortably while the real interpolation error was 8/255. A LUT test
 * that samples on nodes measures the bake and calls it interpolation.
 */
function forEachMidpoint(fn: (rgb: RGB) => void): void {
  const last = LUT_SIZE - 1;
  for (let r = 0; r < last; r++) {
    for (let g = 0; g < last; g++) {
      for (let b = 0; b < last; b++) {
        fn([(r + 0.5) / last, (g + 0.5) / last, (b + 0.5) / last]);
      }
    }
  }
}

function maxLutError(recipe: Recipe): number {
  const { data } = bakeLut(recipe);
  const prepared = prepare(recipe);
  let worst = 0;

  forEachMidpoint((rgb) => {
    const reference = applyRecipeCpu(rgb, recipe, prepared);
    const viaLut = sampleLut(data, rgb);
    for (let c = 0; c < 3; c++) {
      worst = Math.max(worst, Math.abs(reference[c] - viaLut[c]));
    }
  });

  return worst;
}

describe('curves', () => {
  it('is monotonic through an aggressive S-curve', () => {
    // The reason for monotone cubic over Catmull-Rom. An overshoot here is not cosmetic: it is a
    // range where a brighter scene produces a darker pixel, which shows up as haloing.
    const s = [
      { x: 0, y: 0 },
      { x: 0.2, y: 0.05 },
      { x: 0.5, y: 0.5 },
      { x: 0.8, y: 0.95 },
      { x: 1, y: 1 },
    ];

    let previous = -Infinity;
    for (let i = 0; i <= 1000; i++) {
      const y = evalCurve(s, i / 1000);
      assert.ok(y >= previous - 1e-9, `curve reversed at x=${i / 1000}`);
      assert.ok(y >= -1e-9 && y <= 1 + 1e-9, `curve left [0,1] at x=${i / 1000}: ${y}`);
      previous = y;
    }
  });

  it('reproduces its control points', () => {
    const points = [
      { x: 0, y: 0.1 },
      { x: 0.5, y: 0.4 },
      { x: 1, y: 0.9 },
    ];
    for (const p of points) {
      assert.ok(Math.abs(evalCurve(points, p.x) - p.y) < 1e-9);
    }
  });

  it('forces a descending control-point list back to non-decreasing', () => {
    // evalCurve guarantees a monotone interpolant, not monotone *points* — hand it points that
    // already descend and it will faithfully descend between them.
    const fixed = resolveMonotonic([
      { x: 0, y: 0 },
      { x: 0.25, y: 0.6 },
      { x: 0.5, y: 0.4 },
      { x: 1, y: 1 },
    ]);
    for (let i = 1; i < fixed.length; i++) {
      assert.ok(fixed[i].y >= fixed[i - 1].y, 'resolved curve still descends');
    }
    // One-directional, so the anchors that did not conflict keep exactly what was asked for.
    assert.equal(fixed[1].y, 0.6);
  });
});

describe('tone offsets (Fuji Highlight / Shadow)', () => {
  const LINEAR = [
    { x: 0, y: 0 },
    { x: 1, y: 1 },
  ];

  it('is a no-op at zero', () => {
    assert.equal(applyToneOffsets(LINEAR, 0, 0), LINEAR);
  });

  it('uses the sign convention that gets implemented backwards', () => {
    /*
     * **Positive steepens, at both ends.** +1 Highlight makes highlights brighter and +1 Shadow
     * makes shadows *darker*. Read as "positive brightens" — the obvious guess — the shadow
     * control comes out inverted, which is the single most common way this gets built wrong and
     * is invisible to any test that only checks that something changed.
     */
    assert.ok(evalCurve(applyToneOffsets(LINEAR, 1, 0), 0.75) > 0.75, '+highlight must brighten');
    assert.ok(evalCurve(applyToneOffsets(LINEAR, -1, 0), 0.75) < 0.75, '-highlight must flatten');
    assert.ok(evalCurve(applyToneOffsets(LINEAR, 0, 1), 0.25) < 0.25, '+shadow must DARKEN');
    assert.ok(evalCurve(applyToneOffsets(LINEAR, 0, -1), 0.25) > 0.25, '-shadow must lift');
  });

  it('tapers toward black and white instead of stopping abruptly', () => {
    const curve = applyToneOffsets(LINEAR, 4, 0);
    const inner = evalCurve(curve, 0.75) - 0.75;
    const outer = evalCurve(curve, 0.9) - 0.9;
    assert.ok(outer > 0 && outer < inner, 'the outer anchor must move less, not equally or not at all');
    assert.ok(Math.abs(evalCurve(curve, 1) - 1) < 1e-9, 'white must stay white');
  });

  it('stays monotonic across the whole range of both controls', () => {
    // The reason resolveMonotonic exists. At the extremes the shifted anchors can cross, and a
    // non-monotonic tone curve posterises the quarter tones rather than looking merely odd.
    const base = [
      { x: 0, y: 0 },
      { x: 0.15, y: 0.1 },
      { x: 0.5, y: 0.49 },
      { x: 0.85, y: 0.88 },
      { x: 1, y: 1 },
    ];

    for (let h = -2; h <= 4; h += 0.5) {
      for (let s = -2; s <= 4; s += 0.5) {
        const curve = applyToneOffsets(base, h, s);
        let previous = -Infinity;
        for (let i = 0; i <= 400; i++) {
          const y = evalCurve(curve, i / 400);
          assert.ok(y >= previous - 1e-9, `reversed at highlight=${h} shadow=${s} x=${i / 400}`);
          assert.ok(y >= -1e-9 && y <= 1 + 1e-9, `left range at highlight=${h} shadow=${s}`);
          previous = y;
        }
      }
    }
  });
});

describe('colour helpers', () => {
  it('round-trips RGB through HSL', () => {
    forEachProbe((rgb) => {
      const [h, s, l] = rgbToHsl(rgb[0], rgb[1], rgb[2]);
      const back = hslToRgb(h, s, l);
      for (let c = 0; c < 3; c++) {
        assert.ok(Math.abs(back[c] - rgb[c]) < 1e-9, `HSL round-trip drifted at ${rgb}`);
      }
    });
  });

  it('wraps the hue wheel across 360°', () => {
    // Red sits at both ends. A wheel that clamps instead of wrapping puts a seam through every
    // red object in the frame, so this is the one wheel behaviour worth asserting.
    const wheel = [2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1];
    assert.equal(sampleWheel(wheel, 0), 2);
    assert.equal(sampleWheel(wheel, 360), 2);
    assert.ok(Math.abs(sampleWheel(wheel, 350) - sampleWheel(wheel, -10)) < 1e-9);
    assert.ok(sampleWheel(wheel, 355) > 1.8, 'approach to 360 must climb back toward red');
  });

  it('treats mid-saturation orange as skin and saturated red as not', () => {
    assert.ok(skinWeight(28, 0.35) > 0.9);
    assert.ok(skinWeight(0, 0.95) < 0.05);
    assert.ok(skinWeight(200, 0.35) < 0.05);
  });
});

describe('Colour Chrome Effect', () => {
  const STRONG = { threshold: 0.55, compression: 0.32, lumaGate: 0.45 };

  it('darkens as well as desaturates', () => {
    // The part that is usually left out, and the part doing the work: without the luma drop the
    // effect reads as "less saturated" rather than "deeper", which is the whole point of it.
    const vivid: RGB = [0.95, 0.15, 0.12];
    const out = applyChromeEffect(vivid, STRONG);

    const [, before, lBefore] = rgbToHsl(vivid[0], vivid[1], vivid[2]);
    const [, after, lAfter] = rgbToHsl(out[0], out[1], out[2]);
    assert.ok(after < before, 'saturation must come down');
    assert.ok(lAfter < lBefore, 'and luminance with it — this is where the depth comes from');
    assert.ok(lAfter > lBefore * 0.9, 'but only slightly; this is not an exposure control');
  });

  it('leaves dark and unsaturated pixels alone', () => {
    // Shadows have no clipping problem to solve, and neither do near-neutrals.
    for (const rgb of [
      [0.3, 0.05, 0.04], // saturated but dark — below the luma gate
      [0.8, 0.75, 0.72], // bright but nearly neutral — below the saturation threshold
    ] as RGB[]) {
      const out = applyChromeEffect(rgb, STRONG);
      for (let c = 0; c < 3; c++) assert.ok(Math.abs(out[c] - rgb[c]) < 1e-9);
    }
  });

  it('has no contour where either gate opens', () => {
    /*
     * Both gates are ramps rather than the hard `if (s > threshold)` the published parameters
     * imply. A hard cut is continuous in value but not in slope, and a slope discontinuity partway
     * up a gradient prints as a visible line along one colour — the same failure the highlight
     * rolloff knee had, found the same way.
     */
    const at = (s: number) => {
      const rgb = hslToRgb(20, s, 0.6);
      const out = applyChromeEffect(rgb, STRONG);
      return luma(out[0], out[1], out[2]);
    };

    let previousSlope: number | null = null;
    for (let s = 0.3; s < 0.95; s += 0.01) {
      const slope = (at(s + 0.005) - at(s)) / 0.005;
      if (previousSlope !== null) {
        assert.ok(Math.abs(slope - previousSlope) < 0.35, `slope jumped at saturation ${s.toFixed(2)}`);
      }
      previousSlope = slope;
    }
  });

  it('is off when compression is zero', () => {
    const rgb: RGB = [0.95, 0.15, 0.12];
    const out = applyChromeEffect(rgb, { threshold: 1, compression: 0, lumaGate: 0 });
    assert.deepEqual(out, rgb);
  });
});

describe('Colour Chrome FX Blue', () => {
  const WEAK = { lumaScale: 0.93, satBoost: 1.05 };

  it('darkens blue and touches nothing else', () => {
    // The counterintuitive part: "more contrast in the sky" is achieved by making blue darker,
    // not more saturated. Saturation is already near its ceiling in a deep sky.
    const sky = hslToRgb(220, 0.6, 0.55);
    const out = applyChromeFxBlue(sky, WEAK);
    assert.ok(luma(out[0], out[1], out[2]) < luma(sky[0], sky[1], sky[2]));

    for (const hue of [0, 45, 100, 150, 320]) {
      const rgb = hslToRgb(hue, 0.6, 0.55);
      const untouched = applyChromeFxBlue(rgb, WEAK);
      for (let c = 0; c < 3; c++) {
        assert.ok(Math.abs(untouched[c] - rgb[c]) < 1e-9, `FX Blue reached ${hue}°`);
      }
    }
  });

  it('spares near-neutrals, which is what stops skies mottling', () => {
    /*
     * rgbToHsl reports hue 0 for a true grey, but a *nearly* grey pixel carries whatever hue its
     * noise points at — and there are a lot of faintly blue near-greys in any real frame. Without
     * the saturation gate this darkens a random subset of them, which reads as mottling on
     * overcast sky and white walls.
     */
    assert.equal(blueWeight(220, 0.02), 0, 'a near-neutral must not count as blue');

    // The gate sits high — closed below 0.3, fully open at 0.55 — because it also has to keep the
    // effect out of the region where HSL hue is ill-defined, which was worth 6.4/255 of LUT error
    // before it was widened. It costs nothing, because a real sky is at 0.58 whatever its
    // lightness: deep zenith blue and near-white haze have the same saturation.
    for (const rgb of [
      [0.2, 0.42, 0.78], // deep sky
      [0.62, 0.74, 0.9], // pale sky
      [0.78, 0.85, 0.94], // hazy, nearly white
    ] as RGB[]) {
      const [h, s] = rgbToHsl(rgb[0], rgb[1], rgb[2]);
      assert.ok(blueWeight(h, s) > 0.99, `a real sky at saturation ${s.toFixed(2)} must count`);
    }

    assert.ok(blueWeight(220, 0.31) < 0.2, 'and the near-axis blues that break the cube must not');
  });

  it('ramps in and out rather than cutting at the band edge', () => {
    const inside = blueWeight(230, 0.6);
    const edge = blueWeight(195, 0.6);
    const outside = blueWeight(170, 0.6);
    assert.ok(inside > edge && edge > outside, 'the falloff must be gradual');
    assert.equal(outside, 0);
  });
});

describe('recipe evaluation', () => {
  it('leaves every colour untouched when neutral (V2)', () => {
    assert.ok(isColorToneNeutral(NEUTRAL), 'Neutral must be detected as a bypass');

    const prepared = prepare(NEUTRAL);
    forEachProbe((rgb) => {
      const out = applyRecipeCpu(rgb, NEUTRAL, prepared);
      for (let c = 0; c < 3; c++) {
        assert.ok(Math.abs(out[c] - rgb[c]) < 1e-9, `Neutral altered ${rgb} -> ${out}`);
      }
    });
  });

  it('detects any non-neutral parameter', () => {
    const cases = [
      (r: ReturnType<typeof neutralRecipe>) => (r.color.saturation = 1.1),
      (r: ReturnType<typeof neutralRecipe>) => (r.color.temperature = 5),
      (r: ReturnType<typeof neutralRecipe>) => (r.color.hueShift[4] = 3),
      (r: ReturnType<typeof neutralRecipe>) => (r.tone.shadowLift = 0.1),
      (r: ReturnType<typeof neutralRecipe>) => (r.tone.curve = [{ x: 0, y: 0.2 }, { x: 1, y: 1 }]),
      (r: ReturnType<typeof neutralRecipe>) => (r.color.splitTone.shadows.strength = 0.1),
    ];

    for (const mutate of cases) {
      const recipe = neutralRecipe();
      mutate(recipe);
      assert.equal(isColorToneNeutral(recipe), false);
    }
  });

  it('keeps output in range for every recipe', () => {
    for (const recipe of ALL_RECIPES) {
      const prepared = prepare(recipe);
      forEachProbe((rgb) => {
        const out = applyRecipeCpu(rgb, recipe, prepared);
        for (let c = 0; c < 3; c++) {
          assert.ok(out[c] >= 0 && out[c] <= 1, `${recipe.name} produced ${out} from ${rgb}`);
          assert.ok(Number.isFinite(out[c]), `${recipe.name} produced NaN from ${rgb}`);
        }
      });
    }
  });

  it('actually changes the image (Classic Chrome is not an accidental no-op)', () => {
    assert.equal(isColorToneNeutral(CLASSIC_CHROME), false);

    // Its defining move: saturation comes down unevenly, hardest through red and yellow and
    // barely at all in blue. A uniform desaturation would pass an "is it different" check while
    // being the wrong look entirely, so the *shape* of the change is what gets asserted.
    const drop = (rgb: RGB) => {
      const [, before] = rgbToHsl(rgb[0], rgb[1], rgb[2]);
      const out = applyRecipeCpu(rgb, CLASSIC_CHROME);
      const [, after] = rgbToHsl(out[0], out[1], out[2]);
      return before > 0 ? 1 - after / before : 0;
    };

    const red = drop([0.75, 0.2, 0.2]);
    const blue = drop([0.2, 0.3, 0.75]);
    assert.ok(red > 0.15, `red barely moved: ${red.toFixed(3)}`);
    assert.ok(red > blue, `red must desaturate harder than blue (${red.toFixed(3)} vs ${blue.toFixed(3)})`);
  });

  it('renders Provia as very nearly nothing', () => {
    /*
     * Provia is the diagnostic, not a look. Our input is a JPEG a camera has already rendered, so
     * the baseline rendering has happened once already and applying a second one would be the
     * error. If this ever drifts far, the fault is upstream of every look rather than in this one.
     *
     * Not asserted as an exact identity: it carries the conventional NR −2, and its curve goes
     * through the spline rather than bypassing it.
     */
    const prepared = prepare(PROVIA);
    let worst = 0;
    forEachProbe((rgb) => {
      const out = applyRecipeCpu(rgb, PROVIA, prepared);
      for (let c = 0; c < 3; c++) worst = Math.max(worst, Math.abs(out[c] - rgb[c]));
    });
    assert.ok(worst < 2 / 255, `Provia moved a colour by ${(worst * 255).toFixed(2)}/255`);
  });
});

describe('baked LUT (V1)', () => {
  it('has the documented shape', () => {
    const { data } = bakeLut(STRESS);
    assert.equal(LUT_TEXTURE_WIDTH, LUT_TILES_X * LUT_SIZE);
    assert.equal(LUT_TEXTURE_HEIGHT, LUT_TILES_Y * LUT_SIZE);
    assert.ok(LUT_TILES_X * LUT_TILES_Y >= LUT_SIZE, 'tiling must hold every blue slice');
    assert.equal(data.length, LUT_TEXTURE_WIDTH * LUT_TEXTURE_HEIGHT * 4);
    for (let i = 3; i < data.length; i += 4) {
      assert.equal(data[i], 255, 'LUT must be fully opaque');
    }
  });

  it('fits inside the texture size every GPU guarantees', () => {
    // GLES 2.0 guarantees only 2048, and 4096 is the practical floor on anything that will run
    // this. Laid out as a single row of slices, a 65-cube would be 4225 wide and simply fail to
    // allocate — on cheap hardware, silently, at runtime, on someone else's phone.
    assert.ok(LUT_TEXTURE_WIDTH <= 2048, `LUT is ${LUT_TEXTURE_WIDTH} texels wide`);
    assert.ok(LUT_TEXTURE_HEIGHT <= 2048, `LUT is ${LUT_TEXTURE_HEIGHT} texels tall`);
  });

  it('is the identity transform when the recipe is neutral', () => {
    const { data, identity } = bakeLut(NEUTRAL);
    assert.equal(identity, true);

    forEachProbe((rgb) => {
      const out = sampleLut(data, rgb);
      for (let c = 0; c < 3; c++) {
        // 8-bit storage plus trilinear reconstruction. This residue is exactly why the renderer
        // bypasses the lookup entirely when `identity` is set, rather than trusting it to be
        // close enough.
        assert.ok(Math.abs(out[c] - rgb[c]) < 2 / 255, `identity LUT drifted at ${rgb}`);
      }
    });
  });

  it('reconstructs every shipping preset within budget (V1)', () => {
    /*
     * Measured at inter-node midpoints, current worst cases:
     *
     *   Neutral 0.49   Provia 0.49   Classic Chrome 3.21   (/255)
     *
     * 0.49 is the floor — the table is 8-bit, so half a level is as good as anything can be.
     *
     * Classic Chrome's 1.72 is not interpolation error in the ordinary sense. Every hue-gated
     * operation in this pipeline — both wheels, FX Blue — is a function of HSL hue, and HSL hue
     * has two places it misbehaves: the hexagon vertices where r == g, where hue is continuous but
     * its *derivative* is not, and the achromatic axis, where hue is barely defined at all and
     * swings 15° between adjacent cube nodes. Linear interpolation reconstructs neither. That is
     * why the error scales with node spacing rather than its square, and why going 33 → 65 only
     * halved it instead of quartering it. A larger cube is the wrong lever.
     *
     * The near-axis half of that is avoidable, and avoiding it is what took this budget from 5 to
     * 2: a hue-gated effect has to fade out before hue stops being well-defined. FX Blue's
     * saturation gate does that (see BLUE_SATURATION_GATE), and it cost nothing, because a real
     * sky sits at saturation 0.58 and the trouble is all below 0.35. That took Classic Chrome from
     * 6.4 to 1.7; it is at 3.2 now because the look itself was retuned, not because anything
     * regressed.
     *
     * The vertex half is not avoidable in HSL. The fix is to do hue work in an opponent-colour
     * space — rotate and scale the chroma vector — which is smooth everywhere except the axis.
     * That is a colour-science change with its own retuning and is deliberately not in this
     * milestone. Widening FX Blue's hue falloff was tried and is not it — 20° to 30° buys 0.5/255
     * and 60° gives it back, because what is left is not the band edge, it is hue curvature
     * everywhere.
     *
     * Tighten this budget when that lands. Do not loosen it.
     */
    const budget = 4 / 255;

    for (const recipe of [NEUTRAL, PROVIA, CLASSIC_CHROME]) {
      const error = maxLutError(recipe);
      assert.ok(
        error <= budget,
        `${recipe.name}: worst LUT error ${(error * 255).toFixed(2)}/255 exceeds ${(
          budget * 255
        ).toFixed(0)}/255`
      );
    }
  });

  it('records how far the cube degrades under a deliberately pathological recipe', () => {
    /*
     * Stress is not a look and this is not a quality bar — it is a ceiling, and the number is here
     * to be *read* rather than met.
     *
     * At ±16° of hue rotation on every spoke plus both chrome effects, reconstruction error
     * reaches ~21/255 near the achromatic axis. That is the honest limit of a hue-in-HSL
     * architecture tabulated into a cube, and it is the argument for the opponent-space rewrite
     * described above: it is not a resolution problem, so no cube size fixes it.
     *
     * The loose bound still earns its place. Break the tile arithmetic and this goes to three
     * digits; fix the hue maths and it collapses, at which point this assertion should be
     * tightened rather than deleted.
     */
    const error = maxLutError(STRESS);
    assert.ok(
      error <= 25 / 255,
      `Stress: worst LUT error ${(error * 255).toFixed(2)}/255 — the cube is broken, not merely strained`
    );
  });

  it('keeps the transfer tables far below the quantisation floor', () => {
    // The bake uses table-backed sRGB conversion rather than Math.pow, which halved its cost.
    // That is only sound while the approximation stays invisible.
    let worst = 0;
    for (let i = 0; i <= 20000; i++) {
      const v = i / 20000;
      worst = Math.max(
        worst,
        Math.abs(srgbToLinear(v) - srgbToLinearExact(v)),
        Math.abs(linearToSrgb(v) - linearToSrgbExact(v))
      );
    }
    assert.ok(worst < 1 / 2550, `transfer table error ${worst.toExponential(2)} is too large`);
  });

  it('bakes fast enough to stay off the frame path', () => {
    const started = Date.now();
    for (const recipe of ALL_RECIPES) bakeLut(recipe);
    const each = (Date.now() - started) / ALL_RECIPES.length;
    // A rebake blocks the JS thread, so it costs dropped frames — but it happens on a preset
    // change, not per frame. The threshold is here to catch an accidental blow-up in the inner
    // loop (a constant recomputed per sample, say), not to benchmark the laptop.
    assert.ok(each < 250, `bake averaged ${each.toFixed(0)}ms per recipe`);
  });
});

/**
 * The shader's cube lookup, re-implemented here line for line — including the tile arithmetic and
 * the hardware bilinear filter it leans on.
 *
 * This is the riskiest twenty lines in the change and the least observable: a wrong tile origin or
 * a missing half-texel does not crash, it just tints the picture, and "the colours look a bit off
 * on my phone" is the worst possible bug report to work from. Emulating it against the same baked
 * data the GPU gets catches that on the laptop.
 */
function shaderLutLookup(data: Uint8Array, input: RGB): RGB {
  const N = LUT_SIZE;
  const last = LUT_SIZE - 1;
  const v = input.map((c) => Math.min(1, Math.max(0, c))) as RGB;

  const bf = v[2] * last;
  const b0 = Math.floor(bf);
  const b1 = Math.min(b0 + 1, last);
  const t = bf - b0;

  const inTileX = v[0] * last + 0.5;
  const inTileY = v[1] * last + 0.5;

  const row0 = Math.floor(b0 / LUT_TILES_X);
  const row1 = Math.floor(b1 / LUT_TILES_X);
  const o0 = [(b0 - row0 * LUT_TILES_X) * N, row0 * N];
  const o1 = [(b1 - row1 * LUT_TILES_X) * N, row1 * N];

  /** What a GPU sampler does with FilterMode.Linear: texel centres sit at integer + 0.5. */
  const bilinear = (ox: number, oy: number, c: number): number => {
    const x = ox + inTileX - 0.5;
    const y = oy + inTileY - 0.5;
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const fx = x - x0;
    const fy = y - y0;
    const texel = (tx: number, ty: number) =>
      data[(ty * LUT_TEXTURE_WIDTH + tx) * 4 + c] / 255;

    const x1 = Math.min(x0 + 1, LUT_TEXTURE_WIDTH - 1);
    const y1 = Math.min(y0 + 1, LUT_TEXTURE_HEIGHT - 1);
    const top = texel(x0, y0) * (1 - fx) + texel(x1, y0) * fx;
    const bottom = texel(x0, y1) * (1 - fx) + texel(x1, y1) * fx;
    return top * (1 - fy) + bottom * fy;
  };

  const out: RGB = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    out[c] = bilinear(o0[0], o0[1], c) * (1 - t) + bilinear(o1[0], o1[1], c) * t;
  }
  return out;
}

describe('shader cube arithmetic', () => {
  it('agrees with the reference sampler everywhere', () => {
    for (const recipe of [CLASSIC_CHROME, STRESS]) {
      const { data } = bakeLut(recipe);
      forEachProbe((rgb) => {
        const expected = sampleLut(data, rgb);
        const actual = shaderLutLookup(data, rgb);
        for (let c = 0; c < 3; c++) {
          assert.ok(
            Math.abs(expected[c] - actual[c]) < 1e-9,
            `${recipe.name}: shader lookup diverged at ${rgb} (${actual} vs ${expected})`
          );
        }
      });
    }
  });

  it('never bleeds across a tile edge at full red or green', () => {
    // The +0.5 texel centring exists for exactly this. Without it, r = 1.0 samples half-way
    // between the last texel of one blue slice and the first of the next — so every saturated red
    // pixel in the frame would be contaminated by an unrelated blue level.
    const { data } = bakeLut(STRESS);
    for (let b = 0; b < LUT_SIZE; b++) {
      for (const rgb of [
        [1, 0.5, b / (LUT_SIZE - 1)],
        [0.5, 1, b / (LUT_SIZE - 1)],
        [1, 1, b / (LUT_SIZE - 1)],
      ] as RGB[]) {
        const expected = sampleLut(data, rgb);
        const actual = shaderLutLookup(data, rgb);
        for (let c = 0; c < 3; c++) {
          assert.ok(
            Math.abs(expected[c] - actual[c]) < 1e-9,
            `edge bleed at slice ${b}, ${rgb}: ${actual} vs ${expected}`
          );
        }
      }
    }
  });
});

describe('frame bytes handed to Skia', () => {
  /** A preview message as it arrives: 16-byte DIYP header, then the JPEG. */
  function previewMessage(): { message: ArrayBuffer; payload: Uint8Array } {
    const jpeg = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46];
    const message = new ArrayBuffer(PREVIEW_HEADER_SIZE + jpeg.length);
    const view = new Uint8Array(message);
    view.set([0x44, 0x49, 0x59, 0x50], 0); // 'DIYP'
    view.set(jpeg, PREVIEW_HEADER_SIZE);
    // Exactly what framing.ts produces: a zero-copy view past the header.
    return { message, payload: new Uint8Array(message, PREVIEW_HEADER_SIZE) };
  }

  it('strips a view down to its own buffer', () => {
    const { payload } = previewMessage();

    // The failure this guards against. Skia reads `.buffer` and ignores byteOffset, so the view
    // itself would hand the decoder the DIYP header glued to the front of the JPEG.
    assert.equal(payload.buffer.byteLength, PREVIEW_HEADER_SIZE + 10);
    assert.equal(describeBytes(new Uint8Array(payload.buffer)), '44 49 59 50');

    const standalone = toStandaloneBytes(payload);
    assert.equal(standalone.byteOffset, 0);
    assert.equal(standalone.byteLength, standalone.buffer.byteLength);
    assert.equal(describeBytes(standalone), 'ff d8 ff e0', 'must begin at the JPEG SOI marker');
  });

  it('does not copy a payload that already owns its buffer', () => {
    const owned = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
    assert.equal(toStandaloneBytes(owned), owned, 'the copy must be paid only when needed');
  });

  it('preserves every byte of the payload', () => {
    const { payload } = previewMessage();
    const standalone = toStandaloneBytes(payload);
    assert.equal(standalone.length, payload.length);
    for (let i = 0; i < payload.length; i++) assert.equal(standalone[i], payload[i]);
  });
});

describe('frame fitting', () => {
  it('shows the whole frame rather than cropping it', () => {
    // 16:9 frame on a 19.5:9 phone. Cover-fit would hide ~18% of it off the top and bottom while
    // the saved file still held all of it — composing one picture and saving another.
    const fit = fitFrame(1280, 720, 852, 393);
    assert.ok(Math.abs(fit.width / fit.height - 1280 / 720) < 1e-9, 'aspect ratio must survive');
    assert.ok(fit.width <= 852 + 1e-9 && fit.height <= 393 + 1e-9, 'must fit inside');
    // Bars on the sides, none top or bottom, for a frame narrower than the screen.
    assert.ok(fit.x > 0, 'expected pillarbox bars');
    assert.ok(Math.abs(fit.y) < 1e-9);
    assert.ok(Math.abs(fit.height - 393) < 1e-9, 'the limiting axis must be filled exactly');
  });

  it('is the identity at export, where destination equals the image', () => {
    // This is what makes the preview and the export the same render rather than two that agree
    // by inspection.
    const fit = fitFrame(1280, 720, 1280, 720);
    assert.deepEqual(
      { x: fit.x, y: fit.y, width: fit.width, height: fit.height, scale: fit.scale },
      { x: 0, y: 0, width: 1280, height: 720, scale: 1 }
    );
  });

  it('letterboxes a frame taller than the screen', () => {
    const fit = fitFrame(720, 1280, 852, 393);
    assert.ok(fit.y > 0 || fit.x > 0);
    assert.ok(Math.abs(fit.width / fit.height - 720 / 1280) < 1e-9);
  });
});

describe('film character layer', () => {
  it('leaves halation, vignetting and aberration off in every Fuji preset', () => {
    /*
     * The one place following the pipeline's own structure would give the wrong answer.
     *
     * Halation is a property of physical film — light scattering off the base and re-exposing the
     * emulsion from behind — and Fuji's simulations do not reproduce it. Vignetting and lateral CA
     * are lens defects Fuji *corrects*. Every one of them is a good effect and every one of them
     * moves the result further from a Fuji, so the temptation to switch them on because they look
     * nice is exactly what this asserts against.
     */
    for (const recipe of [PROVIA, CLASSIC_CHROME]) {
      assert.equal(recipe.film.halation.strength, 0, `${recipe.name} has halation`);
      assert.equal(recipe.film.bloom.strength, 0, `${recipe.name} has bloom`);
      assert.equal(recipe.film.vignette.strength, 0, `${recipe.name} has a vignette`);
      assert.equal(recipe.film.aberration.strength, 0, `${recipe.name} has aberration`);
      assert.equal(recipe.film.artifacts.dust, 0, `${recipe.name} has dust`);
      assert.equal(recipe.film.artifacts.scratches, 0, `${recipe.name} has scratches`);
    }
  });

  it('tints halation red and lets the hue steer it', () => {
    const [r0, g0, b0] = halationTint(0);
    assert.ok(r0 > g0 && r0 > b0, 'hue 0 must be red-dominant');

    const [r15, g15, b15] = halationTint(15);
    assert.ok(r15 > b15 && g15 > b15, 'orange-red must suppress blue most');

    // Never a hard cut to zero: a pure red multiplier turns every highlight into a light leak.
    for (const hue of [0, 15, 90, 180, 270, 359]) {
      for (const channel of halationTint(hue)) {
        assert.ok(channel >= 0.34 && channel <= 1.001, `tint channel out of range at ${hue}°`);
      }
    }
  });

  it('wraps the halation hue continuously', () => {
    const before = halationTint(359.9);
    const after = halationTint(0.1);
    for (let c = 0; c < 3; c++) {
      assert.ok(Math.abs(before[c] - after[c]) < 0.01, 'a seam at 360° would be visible');
    }
  });

  it('declares exactly as many uniform floats in SkSL as buildUniforms supplies', () => {
    /*
     * Counted straight out of the shader source, because the two halves of this contract live in
     * different places and nothing else connects them. `makeShaderWithChildren` takes a flat float
     * array, so adding `uniform float uFoo` to the shader without extending buildUniforms does not
     * fail — it shifts every later parameter by one slot and the look is quietly wrong.
     *
     * The renderer also checks this against the *compiled* effect at startup, which is stronger.
     * This one runs on the laptop, before anything reaches a phone.
     */
    const widths: Record<string, number> = { float: 1, half: 1, int: 1 };
    let total = 0;

    for (const line of STYLE_SHADER_SOURCE.split('\n')) {
      const match = /^\s*uniform\s+(\w+?)([234])?\s+\w+\s*;/.exec(line);
      if (!match) continue;
      const [, type, components] = match;
      if (type === 'shader') continue; // children, not floats
      const width = widths[type];
      assert.ok(width !== undefined, `unhandled uniform type "${type}" — update this test`);
      total += width * (components ? Number(components) : 1);
    }

    assert.equal(total, UNIFORM_FLOAT_COUNT, 'shader declarations and buildUniforms disagree');
  });

  it('builds the exact uniform layout the shader declares', () => {
    // The array is positional, so a length change or a reordering does not error at draw time —
    // it shifts every parameter by one and the look is quietly wrong.
    const uniforms = buildUniforms(STRESS, 1280, 720, true);
    assert.equal(uniforms.length, UNIFORM_FLOAT_COUNT);
    assert.equal(uniforms[0], 1280);
    assert.equal(uniforms[1], 720);
    assert.equal(uniforms[3], 1, 'useLut');
    assert.equal(uniforms[12], STRESS.film.aberration.strength);
    assert.equal(uniforms[13], STRESS.detail.noiseReduction.luma);
    assert.equal(uniforms[14], STRESS.detail.noiseReduction.chroma);
    assert.equal(uniforms[15], STRESS.detail.clarity);
    assert.equal(uniforms[16], STRESS.detail.sharpen.amount);
    assert.equal(uniforms[19], STRESS.detail.outputSharpen);
    assert.equal(uniforms[20], STRESS.film.artifacts.dust);
    assert.equal(uniforms[27], STRESS.film.halation.strength);
    assert.equal(uniforms[28], STRESS.film.halation.radius);
    assert.equal(uniforms[29], STRESS.film.halation.threshold);
    assert.deepEqual(uniforms.slice(30, 33), halationTint(STRESS.film.halation.hue));
    assert.equal(uniforms[33], STRESS.film.bloom.strength);
  });

  it('zeroes the film layer when the module is disabled', () => {
    const off = neutralRecipe();
    off.film.grain.intensity = 0.5;
    off.film.vignette.strength = 0.5;
    off.film.aberration.strength = 0.01;
    off.film.enabled = false;

    off.detail.sharpen.amount = 0.5;
    off.detail.enabled = false;

    const uniforms = buildUniforms(off, 100, 100, false);
    assert.equal(uniforms[4], 0, 'grain intensity');
    assert.equal(uniforms[9], 0, 'vignette strength');
    assert.equal(uniforms[12], 0, 'aberration');
    assert.equal(uniforms[16], 0, 'sharpen amount');
    assert.equal(uniforms[20], 0, 'dust');
    assert.equal(uniforms[27], 0, 'halation strength');
  });

  it('expresses every spatial radius as a fraction of the frame (R2)', () => {
    // Pixels here would mean the same recipe scattering over a different proportion of the
    // picture at preview size than at export size — the one guarantee this pipeline is built on.
    for (const recipe of ALL_RECIPES) {
      const { grain, vignette, halation, bloom } = recipe.film;
      for (const [label, value] of [
        ['grain.size', grain.size],
        ['halation.radius', halation.radius],
        ['bloom.radius', bloom.radius],
        ['vignette.radius', vignette.radius],
      ] as const) {
        assert.ok(value > 0 && value <= 1, `${recipe.name} ${label} = ${value} is not a fraction`);
      }
    }
  });
});

describe('detail and artifact layer', () => {
  it('treats negative clarity as a diffusion filter, not an inverted unsharp mask', () => {
    /*
     * The mistake this guards against is the obvious implementation: one unsharp mask with the
     * sign of the amount flipped. Fuji's negative Clarity is a soft-focus filter — it blooms
     * highlights outward — which is a different operation with a different look, and an inverted
     * unsharp mask produces neither the glow nor the retained shadow detail.
     */
    const soft = neutralRecipe();
    soft.detail.clarity = -0.3;

    const glow = resolveBloom(soft, 1280, 720);
    assert.ok(glow.strength > 0, 'negative clarity must reach the highlight gather');
    assert.ok(glow.threshold < 0.7, 'diffusion starts lower than a bloom would');

    // And the sharpening path must see nothing, or the image gets both at once.
    const uniforms = buildUniforms(soft, 1280, 720, false);
    assert.equal(uniforms[15], 0, 'the clarity uniform must clamp at zero');
    assert.equal(uniforms[33], glow.strength, 'bloom strength');

    // Positive clarity is the ordinary unsharp mask and must not glow at all.
    const crisp = neutralRecipe();
    crisp.detail.clarity = 0.3;
    assert.equal(resolveBloom(crisp, 1280, 720).strength, 0);
    assert.equal(buildUniforms(crisp, 1280, 720, false)[15], 0.3);
  });

  it('combines a film bloom and a diffusion filter into the one gather it has', () => {
    // There is exactly one highlight gather in the shader; a second would be another seventeen
    // taps. Strengths add and the geometry averages, which is an approximation — the point of the
    // test is that it is a *bounded* one rather than one of the two being silently dropped.
    const both = neutralRecipe();
    both.detail.clarity = -0.2;
    both.film.bloom = { strength: 0.3, threshold: 0.85, radius: 0.05 };

    const glow = resolveBloom(both, 1280, 720);
    assert.ok(Math.abs(glow.strength - 0.5) < 1e-9, 'strengths must add');
    assert.ok(glow.radius > 0.0197 && glow.radius < 0.05, 'radius must land between the two');
    assert.ok(glow.threshold > 0.62 && glow.threshold < 0.85);
  });

  it('drops the diffusion filter when the detail module is off', () => {
    const off = neutralRecipe();
    off.detail.clarity = -0.5;
    off.detail.enabled = false;
    assert.equal(resolveBloom(off, 1280, 720).strength, 0);
  });

  it('scales grain with ISO only when the link is engaged', () => {
    // Unlinked, the same recipe must grain identically whatever the exposure was.
    assert.equal(grainIntensityFor(0.3, 0, 3200), 0.3);
    assert.equal(grainIntensityFor(0.3, 1, 200), 0.3, 'reference speed is the identity');

    // Two stops up should roughly double it at full link.
    assert.ok(Math.abs(grainIntensityFor(0.3, 1, 800) - 0.6) < 1e-9);
    assert.ok(grainIntensityFor(0.3, 0.5, 800) < grainIntensityFor(0.3, 1, 800));

    // Below the reference it must not go *down* — a slow film is not grainless.
    assert.equal(grainIntensityFor(0.3, 1, 50), 0.3);
    // And it must stay in range however far it is pushed.
    assert.ok(grainIntensityFor(0.5, 1, 102400) <= 1);
  });

  it('keeps every detail radius a fraction of the frame (R2)', () => {
    for (const recipe of ALL_RECIPES) {
      const r = recipe.detail.sharpen.radius;
      assert.ok(r > 0 && r < 0.1, `${recipe.name} sharpen radius ${r} is not a small fraction`);
    }
  });

  it('orders the single pass so sharpening never precedes denoising', () => {
    // Documented in DetailModule and enforced only by the order of these calls, which is a
    // one-line change that no other test would notice.
    const main = STYLE_SHADER_SOURCE.slice(STYLE_SHADER_SOURCE.indexOf('half4 main(float2 pos)'));
    const order = [
      'sampleSource(',
      'denoise(',
      'applyClarity(',
      'applySharpen(',
      'lutLookup(',
      'gatherHighlights(',
      'applyGrain(',
      'applyVignette(',
      'applyArtifacts(',
    ];
    let cursor = -1;
    for (const call of order) {
      const at = main.indexOf(call);
      assert.ok(at > cursor, `${call} is out of order in main()`);
      cursor = at;
    }
  });
});

describe('Fuji settings translation', () => {
  const settings = (over: Partial<Parameters<typeof fujiRecipe>[1]> = {}) => ({
    ...defaultFujiSettings(),
    ...over,
  });

  it('maps Color onto saturation at the documented rate', () => {
    // -4 → 0.82, 0 → 1.00, +4 → 1.18 over the simulation's own saturation, which for Provia is 1.
    const at = (color: number) => fujiRecipe('x', settings({ color })).color.saturation;
    assert.ok(Math.abs(at(0) - 1) < 1e-9);
    assert.ok(Math.abs(at(4) - 1.18) < 1e-9);
    assert.ok(Math.abs(at(-4) - 0.82) < 1e-9);
  });

  it('clamps out-of-range settings rather than extrapolating', () => {
    // These arrive from a UI eventually, and a slider that saturates beats one that throws.
    assert.equal(
      fujiRecipe('x', settings({ color: 99 })).color.saturation,
      fujiRecipe('x', settings({ color: 4 })).color.saturation
    );
  });

  it('projects Fuji\'s two WB axes onto our temperature/tint pair', () => {
    /*
     * Fuji's grid is two independent channel gains; ours is a temperature/tint pair where
     * temperature moves R and B in opposition. Two dimensions either way, so there is a linear map
     * — but Fuji can raise R and B *together* without touching G and a temperature/tint model
     * cannot, so that combination projects onto tint and pulls G down with it.
     *
     * The projection is exact because the two basis directions happen to be orthogonal.
     */
    const opposed = fujiRecipe('x', settings({ wbShift: { red: 9, blue: -9 } })).color;
    assert.ok(Math.abs(opposed.tint) < 1e-9, 'a pure warm shift must not touch tint');
    assert.ok(opposed.temperature > 0, 'red up, blue down is warmer');

    const together = fujiRecipe('x', settings({ wbShift: { red: 9, blue: 9 } })).color;
    assert.ok(Math.abs(together.temperature) < 1e-9, 'a pure magenta shift must not touch temperature');
    assert.ok(together.tint > 0);

    assert.deepEqual(fujiRecipe('x', settings()).color.temperature, 0);
  });

  it('keeps noise reduction asymmetric — chroma high everywhere, luma on the slider', () => {
    /*
     * Not a quirk of the mapping. It is why -4 is unusable above about ISO 500 while -3 still
     * cleans up colour blotching: chroma noise carries no detail, so there is no reason to leave
     * much of it in, while luma noise carries texture and removing it costs something.
     */
    const nr = (setting: number) =>
      fujiRecipe('x', settings({ noiseReduction: setting, source: 'sensor' })).detail
        .noiseReduction;

    assert.ok(nr(-4).luma < nr(4).luma, 'luma must track the slider');
    assert.ok(nr(-4).chroma > 0.55, 'chroma must stay strong even at the minimum');
    assert.ok(nr(4).chroma - nr(-4).chroma < 0.3, 'and must barely move across the range');
    assert.ok(nr(4).chroma > nr(4).luma, 'chroma always outweighs luma');
  });

  it('holds the detail stage back when the source has already been through an ISP', () => {
    /*
     * The same mistake the reference warns about for the colour cube, in a place it does not warn
     * about — and the one that actually reached the screen. Fuji's Sharpness 0 means "the standard
     * amount for demosaiced sensor data". Our input is a JPEG a webcam already sharpened and
     * already denoised, so applying the number on top does it twice: it amplifies the ISP's own
     * halos and its compression noise, and the result reads as a grainy, crunchy image while every
     * individual control sits at a sensible value.
     *
     * Detail settings look like ordinary sliders rather than a table with a domain, which is
     * exactly why this is easy to miss when the equivalent problem for the cube is obvious.
     */
    const raw = fujiRecipe('x', settings({ sharpness: 0, noiseReduction: -3, source: 'sensor' }));
    const jpeg = fujiRecipe('x', settings({ sharpness: 0, noiseReduction: -3, source: 'rendered' }));

    assert.ok(jpeg.detail.sharpen.amount < raw.detail.sharpen.amount * 0.5, 'sharpening must back off');
    assert.ok(jpeg.detail.noiseReduction.chroma < raw.detail.noiseReduction.chroma * 0.5);
    assert.ok(jpeg.detail.sharpen.amount > 0, 'but not to nothing — the setting still means something');

    // Rendered is the default, because it is what this camera produces today.
    const implied = fujiRecipe('x', settings({ sharpness: 0, noiseReduction: -3 }));
    assert.deepEqual(implied.detail, jpeg.detail);

    // And the ordering across settings has to survive the scaling, or the control stops working.
    const at = (s: number) => fujiRecipe('x', settings({ sharpness: s })).detail.sharpen.amount;
    assert.ok(at(4) > at(0) && at(0) > at(-2) && at(-4) === 0);
  });

  it('scales noise reduction with the speed it is written for', () => {
    const low = fujiRecipe('x', settings({ noiseReduction: 0, iso: 200 })).detail.noiseReduction;
    const high = fujiRecipe('x', settings({ noiseReduction: 0, iso: 6400 })).detail.noiseReduction;
    assert.ok(high.luma > low.luma, 'a faster shot needs more luma reduction');
  });

  it('interpolates sharpening between the tabulated settings', () => {
    // Against a sensor source, where the published numbers apply unscaled.
    const amount = (s: number) =>
      fujiRecipe('x', settings({ sharpness: s, source: 'sensor' })).detail.sharpen.amount;
    assert.equal(amount(-4), 0);
    assert.ok(Math.abs(amount(0) - 0.42) < 1e-9);
    assert.ok(Math.abs(amount(1) - (0.42 + 0.72) / 2) < 1e-9, 'odd settings must land between');
    assert.ok(amount(4) > amount(2) && amount(2) > amount(0));
  });

  it('expresses sharpening and grain radii against the body they were measured on', () => {
    /*
     * The reference quotes these in pixels at 40MP. Ours are frame fractions, so the division by
     * that body's long edge is what makes them mean the same thing at any resolution — and it
     * produces a number worth knowing before judging the preview: 0.7px on a 7728px frame is
     * 0.12px on a 1280px one. Most of Fuji's spatial detail work is sub-pixel here, and the shader
     * floors it at about one pixel. That is correct behaviour, not a bug, but it means these
     * controls are sitting at their floor rather than at their setting until the sensor lands.
     */
    const sharpen = fujiRecipe('x', settings({ sharpness: 0 })).detail.sharpen;
    assert.ok(sharpen.radius * 1280 < 1, 'a faithful sharpening radius is sub-pixel at 720p');
    assert.ok(sharpen.radius * 7728 > 0.5, 'and about right on the body it was measured on');

    const grainy = fujiRecipe('x', settings({ grain: { roughness: 'weak', size: 'small' } }));
    assert.ok(grainy.film.grain.size * 1280 < 1, 'so is the grain');
    assert.ok(grainy.film.grain.intensity > 0);
  });

  it('links grain to ISO gently, the way the reference does', () => {
    // 1.35× by ISO 6400, not 3.5×. Our isoLink is defined against a steeper curve, so matching
    // means a small number rather than a large one.
    const { intensity, isoLink } = fujiRecipe(
      'x',
      settings({ grain: { roughness: 'weak', size: 'small' } })
    ).film.grain;
    const scaled = grainIntensityFor(intensity, isoLink, 6400);
    assert.ok(scaled / intensity > 1.2 && scaled / intensity < 1.5, `scaled ${scaled / intensity}`);
  });

  it('protects skin only when the user pushes, never from the simulation itself', () => {
    /*
     * The guidance the reference is most insistent about: a simulation's skin rendering **is** the
     * simulation, so damping it protects the look from itself. Protection tracks Color beyond ±1
     * and the Chrome effect, and is zero when neither is engaged.
     */
    assert.equal(fujiRecipe('x', settings({ color: 1 })).color.skinProtect, 0);
    assert.ok(fujiRecipe('x', settings({ color: 4 })).color.skinProtect > 0);
    assert.ok(fujiRecipe('x', settings({ chrome: 'strong' })).color.skinProtect > 0);
    assert.ok(
      fujiRecipe('x', settings({ chrome: 'weak' })).color.skinProtect <
        fujiRecipe('x', settings({ chrome: 'strong' })).color.skinProtect
    );
  });

  it('turns grain off rather than emitting a zero-intensity one', () => {
    const off = fujiRecipe('x', settings({ grain: { roughness: 'off', size: 'small' } }));
    assert.equal(off.film.grain.intensity, 0);
  });

  it('carries the conventional settings into a simulation recipe', () => {
    // Classic Chrome: Color +1, Highlight +1, Shadow +1, NR -3, Chrome Strong, FX Blue Weak.
    assert.ok(CLASSIC_CHROME.color.chromeEffect.compression > 0.3, 'Chrome Strong');
    assert.ok(CLASSIC_CHROME.color.chromeFxBlue.lumaScale < 1, 'FX Blue Weak');
    assert.ok(CLASSIC_CHROME.color.saturation < 1, 'muted overall despite Color +1');

    // The one deviation from the conventional row, and it is deliberate: Fuji's weak/small grain
    // is 0.25px at preview resolution, which the shader floors into one-pixel noise. See presets.
    assert.equal(CLASSIC_CHROME.film.grain.intensity, 0, 'grain is off until there is resolution');

    // Overrides must win over the conventional row.
    const plain = simulationRecipe('x', 'classicChrome', { chrome: 'off' });
    assert.equal(plain.color.chromeEffect.compression, 0);
  });

  it('never lets two recipes share a curve with the simulation table', () => {
    // applyToneOffsets returns its input unchanged at zero, and the channel curves are assigned
    // straight across — so without an explicit copy, editing one recipe's curve would silently
    // edit it on every other recipe built from the same simulation, including future ones.
    const a = simulationRecipe('a', 'classicChrome');
    const b = simulationRecipe('b', 'classicChrome');
    a.tone.curve[0].y = 0.5;
    a.tone.curveB[0].y = 0.5;
    assert.equal(b.tone.curve[0].y, 0, 'master curve is shared');
    assert.equal(b.tone.curveB[0].y, 0.015, 'channel curve is shared');
  });

  it('produces a serializable recipe with the current version on it', () => {
    // A recipe is the document, and it gets written to a sidecar next to a JPEG. If it does not
    // survive a JSON round trip it is not one.
    const round = JSON.parse(JSON.stringify(CLASSIC_CHROME));
    assert.deepEqual(round, CLASSIC_CHROME);
    assert.equal(round.version, NEUTRAL.version);
  });
});

describe('luma', () => {
  it('matches Rec.709 and is the only definition of brightness in use', () => {
    assert.ok(Math.abs(luma(1, 1, 1) - 1) < 1e-12);
    assert.ok(Math.abs(luma(0, 0, 0)) < 1e-12);
    assert.ok(luma(0, 1, 0) > luma(1, 0, 0), 'green must outweigh red');
    assert.ok(luma(1, 0, 0) > luma(0, 0, 1), 'red must outweigh blue');
  });
});
