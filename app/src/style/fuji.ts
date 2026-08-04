/**
 * Fujifilm's vocabulary, translated into this pipeline's physics.
 *
 * A Fuji is configured in integers with names: Color +1, Highlight −1, Grain Weak/Small, Colour
 * Chrome Strong. A `Recipe` is configured in quantities: a saturation multiplier, a list of curve
 * control points, an unsharp amount. Those are different layers and this file is the only place
 * they meet — settings go in, a Recipe comes out, and nothing downstream knows Fujifilm exists.
 *
 * Keeping the boundary here is what stops one camera manufacturer's UI conventions from ending up
 * inside the document format. A recipe stays a description of a look; this is a way of writing one.
 *
 * **Confidence tags.** Every constant below is marked, because they are not equally trustworthy:
 *
 *   [EXACT]    published, or directly measurable from a public artifact
 *   [MEASURED] quantified by someone, or derivable from documented camera behaviour
 *   [FIT]      a structured guess, plausible but not authoritative
 *
 * The ranges are [EXACT] — Fuji publishes them. Almost every *magnitude* is [FIT], and will stay
 * that way until the same scene can be shot on both cameras against a chart. When that happens,
 * this is the one file that changes.
 *
 * **What is deliberately missing.** The colour identity of a film simulation is not a set of
 * slider values — it is a 3D lookup table, and there is no list of scalars that reproduces one.
 * The `SIMULATIONS` table below is therefore an *impression* of each simulation hand-authored in
 * the parametric controls, not a match. Substituting a real cube is a drop-in change: the pipeline
 * already collapses all of colour and tone into one 65³ texture, so an external table is the same
 * texture from a different producer.
 */

import { applyToneOffsets, clamp01, lerp } from './curves';
import { neutralRecipe, type CurvePoint, type Recipe } from './recipe';

// --- the vocabulary ---

export type Simulation = 'provia' | 'classicChrome';
export type ChromeSetting = 'off' | 'weak' | 'strong';
export type GrainRoughness = 'off' | 'weak' | 'strong';
export type GrainSize = 'small' | 'large';

/**
 * What the pipeline is being fed, which decides how much detail work is still ours to do.
 *
 * `sensor` — demosaiced sensor data, nothing sharpened, nothing denoised. This is what every
 * setting in this file was measured against, and what the pipeline will get once the Pi lands.
 *
 * `rendered` — a JPEG a camera has already finished. Its ISP has *already* sharpened it and
 * *already* denoised it, using settings we do not control and cannot see. This is what we get
 * today from a webcam or a preview stream.
 */
export type SourceState = 'sensor' | 'rendered';

/**
 * One camera's worth of settings.
 *
 * Ranges are [EXACT] and enforced by clamping rather than by types, because these arrive from a UI
 * eventually and a slider that silently saturates is better than one that throws.
 */
export interface FujiSettings {
  simulation: Simulation;
  /** -4..+4. */
  color: number;
  /** -2..+4, half steps on the X-T5 generation. Positive *steepens* — see applyToneOffsets. */
  highlight: number;
  /** -2..+4. Positive *darkens* shadows. */
  shadow: number;
  /** -4..+4. */
  sharpness: number;
  /** -4..+4. */
  noiseReduction: number;
  /** -5..+5. Negative is a soft-focus filter, not less local contrast. */
  clarity: number;
  chrome: ChromeSetting;
  chromeFxBlue: ChromeSetting;
  grain: { roughness: GrainRoughness; size: GrainSize };
  /** ±9 on each axis. Red↔Cyan and Blue↔Yellow. */
  wbShift: { red: number; blue: number };
  /**
   * The speed this recipe is written for, which noise reduction scales against.
   *
   * A recipe is the document and has to be portable between shots, so it cannot carry the ISO of
   * an exposure that has not happened yet. Grain solves this properly — `isoLink` is applied at
   * render time from live camera state. Noise reduction does not yet, so it is baked at an assumed
   * speed. Worth moving to the same mechanism once the sensor reports a real number.
   */
  iso?: number;
  /**
   * Defaults to `rendered`, because that is what this camera currently produces.
   *
   * Change it to `sensor` the day the RAW path exists, and the detail stage stops holding back.
   */
  source?: SourceState;
}

/**
 * How much of the detail stage is still ours to do, by source.
 *
 * This is the same mistake the reference warns about for the colour cube, in a place it does not
 * warn about. A film-simulation cube expects an image in a known state — linear contrast, from a
 * calibrated profile — and applying it to an already-rendered JPEG produces something wrong in a
 * way that is hard to attribute. **The detail settings have exactly the same problem and it is
 * easier to miss**, because they look like ordinary sliders rather than a table with a domain.
 *
 * Fuji's Sharpness 0 means "the standard amount of sharpening for demosaiced sensor data". Our
 * input is a JPEG a webcam already sharpened and already denoised. Applying the number on top does
 * it twice: it amplifies the ISP's own sharpening halos and its compression noise, which reads as
 * a *grainy, crunchy* image while every individual control appears to be at a sensible value.
 *
 * So the settings keep their meaning — Sharpness +4 still does more than Sharpness 0 — and the
 * whole stage is scaled by how much work has already been done for us. Both numbers are [FIT] and
 * both are guesses about someone else's ISP; they are here to stop the pipeline double-processing,
 * not because 0.25 is a measured quantity.
 */
const SOURCE_DETAIL_SCALE: Record<SourceState, { sharpen: number; noise: number }> = {
  sensor: { sharpen: 1, noise: 1 },
  rendered: { sharpen: 0.25, noise: 0.35 },
};

const RANGES = {
  color: [-4, 4],
  highlight: [-2, 4],
  shadow: [-2, 4],
  sharpness: [-4, 4],
  noiseReduction: [-4, 4],
  clarity: [-5, 5],
  wbShift: [-9, 9],
} as const;

function clampTo(value: number, [lo, hi]: readonly [number, number]): number {
  return value < lo ? lo : value > hi ? hi : value;
}

/** Every control at its default. Fuji's own zero, which is Provia with nothing touched. */
export function defaultFujiSettings(): FujiSettings {
  return {
    simulation: 'provia',
    color: 0,
    highlight: 0,
    shadow: 0,
    sharpness: 0,
    noiseReduction: 0,
    clarity: 0,
    chrome: 'off',
    chromeFxBlue: 'off',
    grain: { roughness: 'off', size: 'small' },
    wbShift: { red: 0, blue: 0 },
  };
}

// --- the reference body ---

/**
 * Long edge of the body the [FIT] pixel measurements are quoted against — an X-T5, 40MP, 7728px.
 *
 * Everything spatial in a Recipe is a fraction of the frame rather than a pixel count (see R2), so
 * a radius quoted in pixels has to be divided by the resolution it was quoted at. That division is
 * not bookkeeping — it is what makes these settings mean the same thing at preview resolution and
 * at whatever the sensor eventually produces.
 *
 * It also produces a result worth knowing before looking at the preview and drawing the wrong
 * conclusion: **most of Fuji's spatial detail work is sub-pixel at 1280×720.** A 0.7px sharpening
 * radius on a 40MP file is 0.12px on ours, and the grain is finer still. The shader floors both at
 * about one pixel, which is the right behaviour — an acutance radius is tied to the pixel grid, not
 * to the scene — but it means these controls are operating at their floor rather than at their
 * setting, and they will only start tracking the numbers here once there are pixels to spare.
 */
const REFERENCE_LONG_EDGE = 7728;

function pixelsToFraction(px: number): number {
  return px / REFERENCE_LONG_EDGE;
}

// --- colour ---

/** Saturation multiplier per unit of Color. -4 → 0.82, +4 → 1.18. [FIT] */
const COLOR_PER_STEP = 0.045;

/**
 * How far skin is held still while everything else moves, at full protection.
 *
 * The reference damps skin's response to 0.35× of what the rest of the frame gets, so protection —
 * which is the complement — is 0.65. [FIT]
 */
const SKIN_PROTECT_FULL = 0.65;

/**
 * Protection ramps in with how hard the *user* has pushed, not with the simulation's own colour.
 *
 * This is the guidance the reference is most insistent about and the reason is worth restating:
 * a simulation's skin rendering **is** the simulation. Damping it protects the look from itself.
 * So protection tracks Color beyond ±1 and the Chrome effect, and is zero when neither is engaged.
 *
 * The honest limitation: in this stage the simulation's identity lives in the same hue wheels the
 * user's Color setting scales, so protection cannot fully distinguish the two and does damp some
 * of the simulation. A real cube for the identity separates them cleanly, and is the strongest
 * argument for eventually loading one.
 */
function skinProtectFor(settings: FujiSettings): number {
  const pushed = Math.max(0, Math.abs(settings.color) - 1) / 3;
  const chromed = settings.chrome === 'off' ? 0 : settings.chrome === 'weak' ? 0.5 : 1;
  return SKIN_PROTECT_FULL * Math.min(1, Math.max(pushed, chromed));
}

/** Luminance-gated saturation compression. [FIT] on values, [MEASURED] on behaviour. */
const CHROME: Record<ChromeSetting, { threshold: number; compression: number; lumaGate: number }> =
  {
    off: { threshold: 1, compression: 0, lumaGate: 0 },
    weak: { threshold: 0.65, compression: 0.18, lumaGate: 0.55 },
    strong: { threshold: 0.55, compression: 0.32, lumaGate: 0.45 },
  };

/**
 * Blue-only, and mostly a luminance change. [FIT] on values, [MEASURED] on behaviour.
 *
 * Note that Weak sits at a *higher* luma gate than Strong in the Chrome table above — the two
 * settings are not points on a line through Off. That is why both tables are enumerations rather
 * than a strength that gets interpolated.
 */
const CHROME_FX_BLUE: Record<ChromeSetting, { lumaScale: number; satBoost: number }> = {
  off: { lumaScale: 1, satBoost: 1 },
  weak: { lumaScale: 0.93, satBoost: 1.05 },
  strong: { lumaScale: 0.86, satBoost: 1.1 },
};

// --- white balance shift ---

/**
 * Channel gain per unit of WB shift, applied before the look. [FIT]
 *
 * Before, not after, and this is not a preference: a look's hue mappings are non-linear, so a gain
 * applied afterwards lands somewhere different from the same gain applied to the light. Our white
 * balance is already the first thing in `applyRecipeCpu`, so the ordering comes free.
 */
const WB_SHIFT_PER_STEP = 0.012;

/**
 * Fuji's two WB axes, projected onto ours.
 *
 * Fuji's grid is two independent channel gains: Red↔Cyan raises R, Blue↔Yellow raises B. Ours is a
 * temperature/tint pair, where temperature moves R and B in *opposition* and tint moves G against
 * both. Two dimensions either way, so there is a linear map between them — but not an equality,
 * and the difference matters: Fuji can raise R and B together without touching G, and a
 * temperature/tint model cannot. That combination projects onto tint, which also pulls G down.
 *
 * The projection is a least-squares fit, and it happens to be exact to solve because the two basis
 * directions are orthogonal:
 *
 *     e_t = (0.25, 0, -0.25)      e_g = (0.06, -0.12, 0.06)      e_t · e_g = 0
 *
 * giving `t = 0.024·(r − b)` and `g = 0.0333·(r + b)` for a target gain of `(1 + k·r, 1, 1 + k·b)`.
 * The residual is entirely in the green channel and only appears when both axes are pushed the
 * same way — the diagonal of the grid, which is also the corner published recipes use least.
 *
 * Not exercised by any shipping preset: per-simulation settings do not include a WB shift, because
 * it is a user control rather than part of a simulation. It exists so that recipes copied from the
 * community can be entered as written.
 */
const WB_TEMPERATURE_PER_STEP = 100 * 2 * WB_SHIFT_PER_STEP;
const WB_TINT_PER_STEP = (100 * (0.06 / 0.0216)) * WB_SHIFT_PER_STEP;

// --- detail ---

/** Unsharp mask by Sharpness setting. Radii in pixels at the reference body. [FIT] */
const SHARPENING: ReadonlyArray<{
  at: number;
  amount: number;
  radiusPx: number;
  threshold: number;
}> = [
  { at: -4, amount: 0.0, radiusPx: 0.5, threshold: 0.012 },
  { at: -2, amount: 0.18, radiusPx: 0.6, threshold: 0.01 },
  { at: 0, amount: 0.42, radiusPx: 0.7, threshold: 0.008 },
  { at: 2, amount: 0.72, radiusPx: 0.8, threshold: 0.006 },
  { at: 4, amount: 1.05, radiusPx: 0.9, threshold: 0.004 },
];

function interpolateSharpening(setting: number) {
  const s = clampTo(setting, RANGES.sharpness);
  let i = 0;
  while (i < SHARPENING.length - 2 && s > SHARPENING[i + 1].at) i++;

  const a = SHARPENING[i];
  const b = SHARPENING[i + 1];
  const t = clamp01((s - a.at) / (b.at - a.at));
  return {
    amount: lerp(a.amount, b.amount, t),
    radius: pixelsToFraction(lerp(a.radiusPx, b.radiusPx, t)),
    threshold: lerp(a.threshold, b.threshold, t),
  };
}

/** The speed the noise-reduction curve is anchored at. */
const NR_REFERENCE_ISO = 200;

/**
 * Noise reduction, which is **asymmetric by design**.
 *
 * Chroma reduction is strong at every setting and barely moves across the range; luma reduction is
 * what the slider actually controls. That is not an accident of the mapping — it is the reason −4
 * is unusable above about ISO 500 while −3 still cleans up colour blotching. Colour noise carries
 * no detail, so there is no reason to ever leave much of it in; luma noise carries texture, so
 * removing it costs something.
 *
 * [MEASURED] on the asymmetry, [FIT] on the magnitudes.
 */
function noiseReductionFor(setting: number, iso: number) {
  const s = clamp01((clampTo(setting, RANGES.noiseReduction) + 4) / 8);
  const isoFactor = clamp01(Math.log2(Math.max(iso, 1) / NR_REFERENCE_ISO) / 5);
  return {
    luma: s * 0.55 * (0.35 + 0.65 * isoFactor),
    chroma: 0.6 + 0.25 * s,
  };
}

/** Unsharp amount per unit of positive Clarity. [FIT] */
const CLARITY_PER_STEP = 0.09;
/** Bloom strength per unit of negative Clarity. [FIT] */
const DIFFUSION_PER_STEP = 0.075;

/**
 * One signed control, two operations.
 *
 * Positive Clarity is a large-radius unsharp mask. Negative Clarity is **not** its inverse — it is
 * a soft-focus filter that blooms highlights outward, which is a different operation with a
 * different look. `resolveBloom` in shader.ts routes the negative half to the highlight gather.
 *
 * The magnitudes are chosen so the field's units stay consistent across zero: an unsharp amount
 * above, a bloom strength below, both in the same 0..1 scale.
 */
function clarityFor(setting: number): number {
  const c = clampTo(setting, RANGES.clarity);
  return c >= 0 ? c * CLARITY_PER_STEP : c * DIFFUSION_PER_STEP;
}

// --- grain ---

/**
 * Grain, mapped from a physical model onto what this shader can do per frame.
 *
 * The reference model (Newson/Faraj/Delon/Galerne, IPOL 2017) simulates grain as randomly placed
 * silver-halide disks whose *density* encodes the grey level — the image results from the grain
 * rather than the grain being blended onto the image, which is exactly why it does not read as
 * digital. Its parameters are [EXACT] and its cost is prohibitive: seconds per frame at 512×512 in
 * the reference implementation. What ships here is procedural noise standing in for it, with
 * `blend` carried across as intensity and `mu_r` as the texture scale.
 *
 * **The sizes are quoted in input pixels, which is the trap.** Fuji does not scale grain by
 * resolution, so Small and Large already look different on a 40MP body than on a 100MP one. Ours
 * is a frame fraction, so converting through the reference body's long edge gives the size that
 * *matches* rather than the size that was set — which is what you want, and which lands below one
 * pixel at preview resolution. The shader floors it at one pixel, so at 720p this reads finer and
 * noisier than film grain should. That resolves with the sensor; nothing here needs to change.
 */
const GRAIN: Record<
  GrainRoughness,
  Record<GrainSize, { apparentPx: number; roughness: number; blend: number }> | null
> = {
  off: null,
  weak: {
    small: { apparentPx: 1.5, roughness: 0.3, blend: 0.35 },
    large: { apparentPx: 3.0, roughness: 0.3, blend: 0.35 },
  },
  strong: {
    small: { apparentPx: 1.8, roughness: 0.45, blend: 0.7 },
    large: { apparentPx: 3.8, roughness: 0.45, blend: 0.7 },
  },
};

/**
 * How hard grain tracks ISO, in this pipeline's units.
 *
 * The reference scales grain by `1 + 0.35·clamp(log2(iso/200)/5)` — so 1.35× by ISO 6400, gentler
 * than it sounds. Our `isoLink` is defined against `1 + isoLink·stops·0.5`, so matching at five
 * stops needs `isoLink · 2.5 = 0.35`. [FIT], derived from a [FIT].
 */
const GRAIN_ISO_LINK = 0.14;

// --- the simulations ---

/**
 * A simulation's colour identity, as far as it can be expressed in scalars.
 *
 * This is the part that is genuinely a lookup table and is being approximated here. Everything
 * else in this file is a real published control with a real range; this is a hand-authored
 * impression, and the gap between it and a Fuji is the gap a measured cube would close.
 */
interface SimulationIdentity {
  saturation: number;
  hueSaturation: number[];
  hueShift: number[];
  curve: CurvePoint[];
  curveR?: CurvePoint[];
  curveG?: CurvePoint[];
  curveB?: CurvePoint[];
  highlightRolloff: number;
}

const flat = (v: number) => new Array(12).fill(v);

const SIMULATIONS: Record<Simulation, SimulationIdentity> = {
  /**
   * The baseline, and the control case.
   *
   * Provia is *approximately a no-op here*, which is correct rather than lazy. Fuji's Provia is the
   * standard rendering of raw sensor data — but our input is not raw sensor data, it is a JPEG a
   * camera already rendered. Its ISP has already applied a baseline curve of its own. Layering
   * Provia's on top would apply a standard rendering twice.
   *
   * That is the whole reason the reference insists a film-simulation cube needs a calibrated linear
   * input to be correct, and it is why Provia is worth having: it is the recipe that should look
   * like nothing, so if it does not, the pipeline is wrong before any look is judged.
   */
  provia: {
    saturation: 1,
    hueSaturation: flat(1),
    hueShift: flat(0),
    curve: [
      { x: 0, y: 0 },
      { x: 0.5, y: 0.5 },
      { x: 1, y: 1 },
    ],
    highlightRolloff: 0,
  },

  /**
   * Classic Chrome. Muted, cool, documentary — the most recognisable thing Fuji makes.
   *
   * Two observations shape this one. Its character is not "desaturated Provia": saturation is
   * pulled down *unevenly*, hardest through the reds and yellows and barely at all in the blues,
   * which is what leaves skies intact while everything else goes quiet. And its colour interest
   * lives in the **channel curves** rather than in saturation at all — a lifted blue toe with a
   * held-back blue shoulder is what gives the shadows their cool cast and the highlights their
   * warmth, and no amount of desaturation reproduces that.
   *
   * Wheel indices are 30° apart from red:
   *   0 red · 1 orange · 2 yellow · 3 lime · 4 green · 5 spring
   *   6 cyan · 7 azure · 8 blue · 9 violet · 10 magenta · 11 rose
   */
  classicChrome: {
    saturation: 0.86,
    hueSaturation: [0.72, 0.7, 0.68, 0.72, 0.75, 0.8, 0.88, 0.95, 0.95, 0.85, 0.78, 0.74],
    // Yellows and greens toward olive, blues toward cyan. The yellow shift is the largest single
    // move here and it is what turns foliage and sunlight ochre rather than golden.
    hueShift: [3, 0, -8, -8, -8, -5, 5, 4, 2, 0, -3, 0],
    /*
     * A crushed toe with a mild shoulder: the "hard" tonality, deep shadows without a lifted look.
     *
     * Restrained on purpose, because the conventional settings for this simulation include
     * Shadow +1 — which crushes the toe *again*. The first version of this curve took 0.15 down to
     * 0.10 and the two together dragged a mid grey from 102 to 84, which is not contrast, it is
     * just dark. Anything the simulation's own curve does here gets paid for twice.
     */
    curve: [
      { x: 0, y: 0 },
      { x: 0.15, y: 0.128 },
      { x: 0.5, y: 0.495 },
      { x: 0.85, y: 0.87 },
      { x: 1, y: 1 },
    ],
    /*
     * Cool shadows, warm highlights — and *small*, which took measuring to get right.
     *
     * This is where Classic Chrome's colour actually lives, so the temptation is to push it. The
     * first version lifted the blue toe by 0.03 and pulled its shoulder to 0.96, which put an
     * 8/255 cyan cast across every midtone grey and left white walls visibly yellow. A cast that
     * size stops reading as "cool shadows" and starts reading as "the white balance is wrong",
     * which is the failure mode a channel curve has and a hue wheel does not.
     *
     * Held to about 4/255 at its worst now, and the shoulder barely moves so that white stays
     * white. A neutral surface must survive a look that is not about neutral surfaces.
     */
    curveR: [
      { x: 0, y: 0 },
      { x: 0.5, y: 0.487 },
      { x: 1, y: 1 },
    ],
    curveB: [
      { x: 0, y: 0.015 },
      { x: 0.5, y: 0.5 },
      { x: 1, y: 0.99 },
    ],
    highlightRolloff: 0.2,
  },
};

// --- the translation ---

/**
 * Turn a camera's worth of settings into a Recipe.
 *
 * Note what is *not* here, and is not an omission: **halation, vignetting and chromatic
 * aberration are all off, and must stay off.** Halation is a property of physical film — light
 * scattering off the base and re-exposing the emulsion from behind — and Fuji's simulations do not
 * reproduce it. Vignetting and CA are lens defects Fuji corrects rather than adds. Turning any of
 * them on moves the result *further* from a Fuji, not closer, however good it looks. They stay in
 * the pipeline for original recipes, where they earn their place.
 */
export function fujiRecipe(name: string, settings: FujiSettings): Recipe {
  const recipe = neutralRecipe(name);
  const sim = SIMULATIONS[settings.simulation];

  const color = clampTo(settings.color, RANGES.color);
  const highlight = clampTo(settings.highlight, RANGES.highlight);
  const shadow = clampTo(settings.shadow, RANGES.shadow);

  // --- colour ---
  const wb = settings.wbShift;
  const red = clampTo(wb.red, RANGES.wbShift);
  const blue = clampTo(wb.blue, RANGES.wbShift);
  recipe.color.temperature = WB_TEMPERATURE_PER_STEP * (red - blue);
  recipe.color.tint = WB_TINT_PER_STEP * (red + blue);

  recipe.color.saturation = sim.saturation * (1 + COLOR_PER_STEP * color);
  recipe.color.hueSaturation = [...sim.hueSaturation];
  recipe.color.hueShift = [...sim.hueShift];
  recipe.color.skinProtect = skinProtectFor(settings);
  recipe.color.chromeEffect = { ...CHROME[settings.chrome] };
  recipe.color.chromeFxBlue = { ...CHROME_FX_BLUE[settings.chromeFxBlue] };

  // --- tone ---
  // Copied, never aliased. `applyToneOffsets` returns its input unchanged when both controls are
  // zero, and the channel curves are assigned straight across — so without this, two recipes built
  // from the same simulation would share one mutable array with the `SIMULATIONS` table itself.
  // Editing a curve on one recipe would silently edit it on every other, including future ones.
  const copyCurve = (points: CurvePoint[]) => points.map((p) => ({ x: p.x, y: p.y }));

  recipe.tone.curve = copyCurve(applyToneOffsets(sim.curve, highlight, shadow));
  if (sim.curveR) recipe.tone.curveR = copyCurve(sim.curveR);
  if (sim.curveG) recipe.tone.curveG = copyCurve(sim.curveG);
  if (sim.curveB) recipe.tone.curveB = copyCurve(sim.curveB);
  recipe.tone.highlightRolloff = sim.highlightRolloff;

  // --- detail ---
  const scale = SOURCE_DETAIL_SCALE[settings.source ?? 'rendered'];

  const sharpen = interpolateSharpening(settings.sharpness);
  recipe.detail.sharpen = { ...sharpen, amount: sharpen.amount * scale.sharpen };

  const noise = noiseReductionFor(settings.noiseReduction, settings.iso ?? NR_REFERENCE_ISO);
  recipe.detail.noiseReduction = {
    luma: noise.luma * scale.noise,
    chroma: noise.chroma * scale.noise,
  };

  recipe.detail.clarity = clarityFor(settings.clarity);

  // --- film ---
  const grain = GRAIN[settings.grain.roughness]?.[settings.grain.size];
  if (grain) {
    recipe.film.grain = {
      intensity: grain.blend,
      size: pixelsToFraction(grain.apparentPx),
      roughness: grain.roughness,
      // Colour negative and transparency film both grain per emulsion layer, so the three channels
      // are independent. Acros is the exception and is not one of the simulations here.
      colored: true,
      isoLink: GRAIN_ISO_LINK,
    };
  }

  return recipe;
}

/**
 * Per-simulation settings that published recipes converge on. All [FIT].
 *
 * These are not values Fuji publishes — they are the secondary controls the community has settled
 * on for each simulation, which is a different and weaker kind of evidence. They are also the
 * values most worth replacing first once the same scene can be shot on both cameras.
 */
export const SIMULATION_DEFAULTS: Record<Simulation, Partial<FujiSettings>> = {
  provia: {
    color: 0,
    highlight: 0,
    shadow: 0,
    sharpness: 0,
    noiseReduction: -2,
    chrome: 'off',
    chromeFxBlue: 'off',
    clarity: 0,
    grain: { roughness: 'off', size: 'small' },
  },
  classicChrome: {
    color: 1,
    highlight: 1,
    shadow: 1,
    sharpness: 0,
    noiseReduction: -3,
    chrome: 'strong',
    chromeFxBlue: 'weak',
    clarity: 0,
    grain: { roughness: 'weak', size: 'small' },
  },
};

/** A simulation at its conventional settings, with anything specific overridden. */
export function simulationRecipe(
  name: string,
  simulation: Simulation,
  overrides: Partial<FujiSettings> = {}
): Recipe {
  return fujiRecipe(name, {
    ...defaultFujiSettings(),
    simulation,
    ...SIMULATION_DEFAULTS[simulation],
    ...overrides,
  });
}
