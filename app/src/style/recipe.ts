/**
 * What a look *is*, as data.
 *
 * A Recipe is the document. Pixels are derived from it and are never the source of truth — the
 * viewfinder renders a recipe live, and the shutter bakes the same recipe into real bytes. That
 * is why this file is plain serializable JSON with a version on it: a recipe written to a sidecar
 * today has to be readable by a build that does not exist yet.
 *
 * The four modules mirror the reference pipeline and are independently toggleable, so a look can
 * be taken apart to see which part of it is doing the work.
 *
 * No React, no Skia, no react-native imports anywhere in this directory except render.ts. That is
 * what lets the colour maths be tested in Node instead of debugged on a phone.
 */

export const RECIPE_VERSION = 2;

/** A tone-curve control point. Both axes are 0..1, display-referred. */
export interface CurvePoint {
  x: number;
  y: number;
}

/** Hue wheels are sampled at 12 points, 30° apart, starting at red. */
export const HUE_WHEEL_POINTS = 12;

export interface SplitToneZone {
  /** Degrees, 0..360. */
  hue: number;
  /** 0..1. Zero means this zone is inert regardless of hue. */
  strength: number;
}

export interface ColorModule {
  enabled: boolean;
  /**
   * White balance *shift*, on top of whatever the camera already did. Not Kelvin: this is a
   * relative nudge in -100..100, because we are correcting an already-balanced image rather than
   * estimating an illuminant. Positive is warmer.
   */
  temperature: number;
  /** -100..100. Positive pushes magenta, negative pushes green. */
  tint: number;
  /** Global saturation multiplier. 1 leaves the image alone. */
  saturation: number;
  /**
   * Per-hue saturation, 12 entries, as multipliers around 1. This is the "colour wheels" control:
   * it is what lets a look boost foliage without touching skin.
   */
  hueSaturation: number[];
  /** Per-hue rotation in degrees, 12 entries. Greens toward yellow, skies toward cyan, etc. */
  hueShift: number[];
  /**
   * How much to hold skin still while the wheels move around it, 0..1. Skin sits in a narrow hue
   * band that almost every saturation push ruins first, so it gets its own damper.
   */
  skinProtect: number;
  splitTone: {
    shadows: SplitToneZone;
    midtones: SplitToneZone;
    highlights: SplitToneZone;
  };
  /**
   * Saturation compression in areas that are *already* bright and saturated — Fuji calls this the
   * Colour Chrome Effect. Without it, a strong saturation push turns red flowers and sunsets into
   * flat clipped blobs, because there is no headroom left in the channel already at maximum.
   *
   * Three numbers rather than one amount, because the effect is genuinely three-dimensional: where
   * it starts, how hard it pulls, and how bright a pixel has to be before it counts at all. Fuji's
   * Weak and Strong settings do not sit on a straight line between Off and each other — Weak has
   * the *higher* luma gate — so a single interpolated amount cannot reach both.
   */
  chromeEffect: {
    /** Saturation above which compression begins, 0..1. At 1 the effect is off. */
    threshold: number;
    /** Fraction of the excess saturation removed, 0..1. At 0 the effect is off. */
    compression: number;
    /** Luma below which nothing happens. Shadows have no clipping problem to solve. */
    lumaGate: number;
  };
  /**
   * Fuji's Colour Chrome FX Blue: blues only, and mostly a *luminance* change rather than a
   * saturation one. Darkening blue is what gives a sky its separation — the effect reads as
   * increased contrast within the blue, which is not something a saturation control can do.
   */
  chromeFxBlue: {
    /** Multiplier on the luma of blue pixels. 1 is off; below 1 darkens. */
    lumaScale: number;
    /** Saturation multiplier applied alongside it. */
    satBoost: number;
  };
}

export interface ToneModule {
  enabled: boolean;
  /**
   * Stops. Applied in *linear* light before everything else, and deliberately kept out of the
   * baked LUT so that changing it costs a uniform update rather than a rebake.
   */
  exposure: number;
  /**
   * Master contrast as a curve, not a scalar. Shape is the whole point: an S-curve and a linear
   * contrast boost with the same midtone slope look nothing alike in the highlights.
   */
  curve: CurvePoint[];
  /** Per-channel curves. This is where colour *contrast* comes from — the Classic Neg trick. */
  curveR: CurvePoint[];
  curveG: CurvePoint[];
  curveB: CurvePoint[];
  /** How gently the top of the range compresses toward white instead of clipping. 0..1. */
  highlightRolloff: number;
  /** How far black is lifted off zero. 0..1. This alone is most of the "faded film" look. */
  shadowLift: number;
  /** Input black/white points, remapped to 0 and 1 before any curve runs. */
  blackPoint: number;
  whitePoint: number;
}

/**
 * Spatial detail work — everything that needs to look at neighbouring pixels.
 *
 * Order inside the pass is not adjustable and not arbitrary: **noise reduction, then clarity, then
 * sharpening.** Sharpening before denoising amplifies exactly the noise you are about to try to
 * remove, and clarity before denoising does the same at a coarser scale. This is the order every
 * real pipeline uses, and getting it wrong is the most common way a detail stage makes an image
 * worse while every individual control appears to work.
 */
export interface DetailModule {
  enabled: boolean;
  /** Creative sharpening — unsharp mask. */
  sharpen: {
    /** 0..2. */
    amount: number;
    /** Fraction of the frame's long edge, never pixels. See R2. */
    radius: number;
    /** Edge contrast below this is left alone, so flat areas do not get crunchy. 0..1. */
    threshold: number;
  };
  /**
   * Midtone local contrast. Unsharp mask at a much larger radius and lower amount — it shapes
   * form rather than edges, which is why it is a separate control from sharpening rather than a
   * setting of it.
   */
  clarity: number;
  noiseReduction: {
    /** Edge-aware, so detail survives. 0..1. */
    luma: number;
    /** Can be pushed far harder than luma before it looks soft — colour noise carries no detail. */
    chroma: number;
  };
  /**
   * Finishing sharpen, at a fixed one-pixel radius, applied after everything else.
   *
   * Distinct from creative sharpening: this one compensates for the resample onto whatever
   * surface the image is being shown at, so it is calibrated to output resolution rather than to
   * the subject. 0..1.
   */
  outputSharpen: number;
}

export interface FilmModule {
  enabled: boolean;
  grain: {
    /** 0..1. */
    intensity: number;
    /**
     * Grain size as a fraction of the frame's long edge — NOT pixels. A grain sized in pixels
     * looks right at preview resolution and disappears at full resolution, which would quietly
     * break the promise that the export matches the viewfinder.
     */
    size: number;
    /** 0..1. Higher mixes in a coarser second octave so the grain clumps instead of fizzing. */
    roughness: number;
    /** Colour negative film grains per layer; B&W has one. */
    colored: boolean;
    /**
     * How much the camera's ISO drives grain, 0..1.
     *
     * Real film grains harder at higher speed, and a look that ignores that reads as an overlay
     * rather than as an emulsion — the grain stays identical whether the shot was made in
     * sunlight or by candle. At 1 the intensity roughly doubles every two stops above ISO 200.
     */
    isoLink: number;
  };
  vignette: {
    /** 0..1. Negative values are not allowed here; brightening corners is not a vignette. */
    strength: number;
    /** Where the falloff starts, as a fraction of the half-diagonal. */
    radius: number;
    /** How abrupt the falloff is. */
    softness: number;
  };
  /**
   * Light that passed through the emulsion, scattered off the film base, and came back up to
   * expose the layers a second time — so it glows around bright edges and it is *red*, because
   * the anti-halation backing absorbs shorter wavelengths first. It is the single most
   * recognisable "shot on film" cue, and the thing digital sensors never do.
   */
  halation: {
    /** 0..1. */
    strength: number;
    /** Luminance above which a pixel starts to scatter, 0..1. */
    threshold: number;
    /** Blur radius as a fraction of the frame's long edge — never pixels, see R2. */
    radius: number;
    /** Degrees. Around 15° is the orange-red of real halation; 0 is pure red. */
    hue: number;
  };
  /**
   * The same mechanism without the colour: broader, neutral scattering from bright sources,
   * closer to a diffusion filter on the lens than to anything happening in the film.
   */
  bloom: {
    strength: number;
    threshold: number;
    radius: number;
  };
  /**
   * Lateral chromatic aberration: the lens focuses wavelengths at slightly different
   * magnifications, so channels drift apart radially and the error grows toward the corners.
   *
   * Signed on purpose. Positive spreads red outward and blue inward, which is what a cheap fast
   * lens does wide open; negative pulls them back, which *corrects* an image that already has it.
   * The same control both adds character and removes a defect.
   */
  aberration: {
    /** Channel displacement at the corners, as a fraction of the frame. Roughly -0.01..0.01. */
    strength: number;
  };
  /**
   * Physical damage and stray light: the marks a real piece of film picks up between the camera
   * and the scanner.
   *
   * Generated procedurally rather than composited from scanned overlays. Two reasons, and the
   * second is the real one: no image assets to ship, and no repeating pattern. A tiled dust
   * texture gives every frame in a sequence *the same speck in the same place*, which reads as a
   * dirty lens rather than as film — the one thing this effect must not look like.
   */
  artifacts: {
    /** Sparse specks. 0..1. */
    dust: number;
    /** Fine vertical lines, as film dragged through a gate would leave. 0..1. */
    scratches: number;
    /** Stray light bleeding in from one edge. 0..1. */
    lightLeak: number;
    /** Which edge it enters from, in degrees. */
    lightLeakAngle: number;
    /** Its colour, in degrees. Real leaks are warm — daylight through a bellows seam. */
    lightLeakHue: number;
  };
}

export interface Recipe {
  version: number;
  name: string;
  color: ColorModule;
  tone: ToneModule;
  detail: DetailModule;
  film: FilmModule;
}

/** The identity curve. A recipe built on these must be a bit-exact no-op. */
export const LINEAR_CURVE: CurvePoint[] = [
  { x: 0, y: 0 },
  { x: 1, y: 1 },
];

function flatWheel(value: number): number[] {
  return new Array(HUE_WHEEL_POINTS).fill(value);
}

/**
 * The zero recipe: every module enabled, every parameter neutral.
 *
 * Presets are built by spreading over this rather than by listing every field, so adding a
 * parameter later cannot silently leave old presets with an undefined in it.
 */
export function neutralRecipe(name = 'Neutral'): Recipe {
  return {
    version: RECIPE_VERSION,
    name,
    color: {
      enabled: true,
      temperature: 0,
      tint: 0,
      saturation: 1,
      hueSaturation: flatWheel(1),
      hueShift: flatWheel(0),
      skinProtect: 0,
      splitTone: {
        shadows: { hue: 0, strength: 0 },
        midtones: { hue: 0, strength: 0 },
        highlights: { hue: 0, strength: 0 },
      },
      chromeEffect: { threshold: 1, compression: 0, lumaGate: 0 },
      chromeFxBlue: { lumaScale: 1, satBoost: 1 },
    },
    tone: {
      enabled: true,
      exposure: 0,
      curve: LINEAR_CURVE,
      curveR: LINEAR_CURVE,
      curveG: LINEAR_CURVE,
      curveB: LINEAR_CURVE,
      highlightRolloff: 0,
      shadowLift: 0,
      blackPoint: 0,
      whitePoint: 1,
    },
    detail: {
      enabled: true,
      sharpen: { amount: 0, radius: 0.0012, threshold: 0.02 },
      clarity: 0,
      noiseReduction: { luma: 0, chroma: 0 },
      outputSharpen: 0,
    },
    film: {
      enabled: true,
      grain: { intensity: 0, size: 0.0015, roughness: 0.5, colored: false, isoLink: 0 },
      vignette: { strength: 0, radius: 0.7, softness: 0.5 },
      halation: { strength: 0, threshold: 0.75, radius: 0.012, hue: 12 },
      bloom: { strength: 0, threshold: 0.8, radius: 0.03 },
      aberration: { strength: 0 },
      artifacts: { dust: 0, scratches: 0, lightLeak: 0, lightLeakAngle: 200, lightLeakHue: 30 },
    },
  };
}

/**
 * Structural check for a recipe read back off disk. Deliberately shallow — it exists to catch a
 * corrupt or future-versioned sidecar, not to re-typecheck TypeScript at runtime.
 */
export function isRecipe(value: unknown): value is Recipe {
  if (typeof value !== 'object' || value === null) return false;
  const r = value as Partial<Recipe>;
  return (
    r.version === RECIPE_VERSION &&
    typeof r.name === 'string' &&
    typeof r.color === 'object' &&
    typeof r.tone === 'object' &&
    typeof r.film === 'object'
  );
}
