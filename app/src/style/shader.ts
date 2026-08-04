/**
 * The GPU pass. Singular, and that is a constraint rather than a simplification.
 *
 * React Native Skia's GPU context is `thread_local`. An offscreen surface allocated on the JS
 * thread produces a texture belonging to *that thread's* context, while the picture we record is
 * replayed on the render thread with a different one — so the texture is unusable there and the
 * frame draws black, with no exception and nothing in the log, because nothing actually failed.
 * Any design needing an intermediate render target is therefore off the table, and everything
 * here happens in a single invocation.
 *
 * That costs less than it sounds. The expensive part of the look — twenty-odd colour and tone
 * parameters — was precomputed into a cube, so it is one texture fetch. What remains is
 * neighbourhood work, which reads the source frame directly.
 *
 * This source is a plain string with no Skia import, so it stays testable and readable outside
 * the renderer. The LUT geometry is interpolated in from bakeLut.ts rather than written out by
 * hand — the shader and the baker must agree on the tiling exactly, and the only reliable way to
 * guarantee that is to give them one source for it.
 */

import { LUT_SIZE, LUT_TILES_X } from './bakeLut';
import type { Recipe } from './recipe';

/**
 * Numeric uniforms, in declaration order.
 *
 * `makeShaderWithChildren` takes a flat float array, not a named object, so this order *is* the
 * ABI. `buildUniforms` below is the only thing that should ever construct it; render.ts checks
 * the length against the compiled effect at startup, and a test checks it against the shader
 * source before anything reaches a device.
 */
export const UNIFORM_FLOAT_COUNT = 36;

export const STYLE_SHADER_SOURCE = /* glsl */ `
uniform shader image;
uniform shader lut;

uniform float2 uResolution;
uniform float  uExposure;          // linear gain, already 2^stops
uniform float  uUseLut;            // 0 bypasses the cube entirely
uniform float  uGrainIntensity;
uniform float  uGrainSize;         // fraction of the frame's long edge, never pixels
uniform float  uGrainRoughness;
uniform float  uGrainColored;
uniform float  uGrainSeed;
uniform float  uVignetteStrength;
uniform float  uVignetteRadius;
uniform float  uVignetteSoftness;
uniform float  uAberration;        // signed: + adds lateral CA, - corrects it
uniform float  uNoiseLuma;
uniform float  uNoiseChroma;
uniform float  uClarity;
uniform float  uSharpenAmount;
uniform float  uSharpenRadius;     // fraction of the long edge
uniform float  uSharpenThreshold;
uniform float  uOutputSharpen;
uniform float  uDust;
uniform float  uScratches;
uniform float  uLeakStrength;
uniform float  uLeakAngle;         // radians
uniform float3 uLeakTint;
uniform float  uHalationStrength;
uniform float  uHalationRadius;    // fraction of the long edge
uniform float  uHalationThreshold;
uniform float3 uHalationTint;
uniform float  uBloomStrength;
uniform float  uBloomRadius;
uniform float  uBloomThreshold;

const float LUT_N       = ${LUT_SIZE}.0;
const float LUT_LAST    = ${LUT_SIZE - 1}.0;
const float LUT_TILES_X = ${LUT_TILES_X}.0;

const half3 LUMA = half3(0.2126, 0.7152, 0.0722);

half3 toLinear(half3 c) {
    return mix(c / 12.92, pow((c + 0.055) / 1.055, half3(2.4)), step(half3(0.04045), c));
}

half3 toSrgb(half3 c) {
    c = max(c, half3(0.0));
    return mix(c * 12.92, 1.055 * pow(c, half3(1.0 / 2.4)) - 0.055, step(half3(0.0031308), c));
}

/*
 * Trilinear cube lookup.
 *
 * SkSL runtime effects have no 3D sampler, so red and green ride the hardware's bilinear filter
 * inside a tile and blue is a manual blend between two tiles. The +0.5 puts every sample on a
 * texel centre: at v.r = 1 that lands exactly on the tile's last texel rather than half-way into
 * whichever slice happens to sit beside it, which would otherwise smear an unrelated blue level
 * into every fully-red pixel.
 */
half3 lutLookup(half3 c) {
    float3 v = clamp(float3(c), 0.0, 1.0);

    float bf = v.b * LUT_LAST;
    float b0 = floor(bf);
    float b1 = min(b0 + 1.0, LUT_LAST);
    float t  = bf - b0;

    float2 inTile = float2(v.r, v.g) * LUT_LAST + 0.5;

    float row0 = floor(b0 / LUT_TILES_X);
    float row1 = floor(b1 / LUT_TILES_X);
    float2 o0 = float2((b0 - row0 * LUT_TILES_X) * LUT_N, row0 * LUT_N);
    float2 o1 = float2((b1 - row1 * LUT_TILES_X) * LUT_N, row1 * LUT_N);

    half3 s0 = lut.eval(o0 + inTile).rgb;
    half3 s1 = lut.eval(o1 + inTile).rgb;
    return mix(s0, s1, half(t));
}

float hash21(float2 p) {
    return fract(sin(dot(p, float2(127.1, 311.7))) * 43758.5453123);
}

float valueNoise(float2 p) {
    float2 i = floor(p);
    float2 f = fract(p);
    float2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash21(i),                   hash21(i + float2(1.0, 0.0)), u.x),
               mix(hash21(i + float2(0.0, 1.0)), hash21(i + float2(1.0, 1.0)), u.x), u.y);
}

/*
 * Two octaves, because one reads as sensor noise rather than emulsion. Real grain clumps: the
 * coarse octave is what supplies the clumping, and roughness is how much of it shows.
 */
float grainAt(float2 p, float seed) {
    float fine   = valueNoise(p + seed);
    float coarse = valueNoise(p * 0.42 + seed * 1.7);
    return mix(fine, coarse, uGrainRoughness) - 0.5;
}

/*
 * Lateral chromatic aberration.
 *
 * Modelled as what it physically is: the lens focuses different wavelengths at slightly different
 * *magnifications*, so the channels are scaled about the optical axis rather than nudged by a
 * fixed offset. That makes the fringing grow toward the corners and vanish at the centre on its
 * own, which is the behaviour that reads as a lens rather than as a filter.
 *
 * Signed, so the same control both adds the defect and removes it.
 */
half3 sampleSource(float2 pos) {
    if (uAberration == 0.0) {
        return image.eval(pos).rgb;
    }
    float2 centre = uResolution * 0.5;
    float2 rel = pos - centre;
    return half3(
        image.eval(centre + rel * (1.0 + uAberration)).r,
        image.eval(pos).g,
        image.eval(centre + rel * (1.0 - uAberration)).b
    );
}

/* ---- neighbourhood work ---- */

half3 tex(float2 p) {
    return image.eval(p).rgb;
}

/* A ring of eight taps approximates a 3x3 kernel at any radius for the cost of one loop. */
float2 ringOffset(int i, float radius, float phase) {
    float a = float(i) * 0.7853981634 + phase;
    return float2(cos(a), sin(a)) * radius;
}

/*
 * Noise reduction.
 *
 * Luma is filtered edge-aware — neighbours are weighted by how close their brightness is to the
 * centre, so an edge contributes almost nothing and survives. Chroma is filtered flat and can be
 * pushed far harder, because colour noise carries no detail worth keeping. Recombining takes
 * colour from the heavily smoothed version and brightness from the careful one, which is why
 * chroma NR at full strength still looks sharp.
 */
half3 denoise(float2 pos, half3 centre) {
    if (uNoiseLuma <= 0.0 && uNoiseChroma <= 0.0) {
        return centre;
    }

    float r = max(1.0, 0.0009 * max(uResolution.x, uResolution.y));
    half centreLum = dot(centre, LUMA);

    half3 lumaSum = centre;
    half lumaWeight = 1.0;
    half3 chromaSum = centre;

    for (int i = 0; i < 8; i++) {
        half3 s = tex(pos + ringOffset(i, r, 0.0));
        half d = dot(s, LUMA) - centreLum;
        half w = exp(-d * d * 220.0);
        lumaSum += s * w;
        lumaWeight += w;
        chromaSum += s;
    }

    half3 lumaFiltered = mix(centre, lumaSum / lumaWeight, half(uNoiseLuma));
    half3 chromaFiltered = mix(centre, chromaSum / 9.0, half(uNoiseChroma));
    return chromaFiltered + (dot(lumaFiltered, LUMA) - dot(chromaFiltered, LUMA));
}

/*
 * Local contrast. An unsharp mask at a radius large enough that it shapes form rather than edges,
 * midtone-weighted so it neither crushes blacks nor blows highlights.
 */
half3 applyClarity(float2 pos, half3 c) {
    if (uClarity == 0.0) {
        return c;
    }

    float r = 0.012 * max(uResolution.x, uResolution.y);
    half3 sum = c;
    for (int i = 0; i < 8; i++) {
        sum += tex(pos + ringOffset(i, r, 0.0));
    }

    half l = dot(c, LUMA);
    half lb = dot(sum / 9.0, LUMA);
    half weight = 4.0 * l * (1.0 - l);
    return c + (l - lb) * half(uClarity) * weight;
}

/*
 * Unsharp mask. The threshold gate is a smoothstep rather than a hard cut, because a hard one
 * puts a visible boundary through any gradient that happens to cross it.
 */
half3 applySharpen(float2 pos, half3 c, float radiusFraction, float amount, float threshold) {
    if (amount <= 0.0) {
        return c;
    }

    float r = max(0.75, radiusFraction * max(uResolution.x, uResolution.y));
    half3 sum = c;
    for (int i = 0; i < 8; i++) {
        sum += tex(pos + ringOffset(i, r, 0.0));
    }

    half3 detail = c - sum / 9.0;
    half magnitude = abs(dot(detail, LUMA));
    half gate = smoothstep(half(threshold), half(threshold) * 2.0 + 0.004, magnitude);
    return c + detail * half(amount) * gate;
}

/*
 * The scattered light around a highlight, gathered in one pass.
 *
 * Seventeen taps over two rings rather than a separable Gaussian across several passes — again
 * because an intermediate render target is not available. The inner ring is rotated half a step
 * off the outer one so the pattern does not read as an eight-pointed star, which is the artefact
 * a naive single-ring gather produces around a bright point.
 */
half3 gatherHighlights(float2 pos, float radiusFraction, float threshold) {
    float r = max(1.0, radiusFraction * max(uResolution.x, uResolution.y));
    half headroom = max(half(1.0) - half(threshold), half(0.001));

    half3 sum = half3(0.0);
    for (int i = 0; i < 8; i++) {
        half3 a = tex(pos + ringOffset(i, r, 0.0));
        half3 b = tex(pos + ringOffset(i, r * 0.55, 0.3926990817));
        half overA = clamp((dot(a, LUMA) - half(threshold)) / headroom, half(0.0), half(1.0));
        half overB = clamp((dot(b, LUMA) - half(threshold)) / headroom, half(0.0), half(1.0));
        sum += a * overA + b * overB;
    }

    half3 centre = tex(pos);
    half overC = clamp((dot(centre, LUMA) - half(threshold)) / headroom, half(0.0), half(1.0));
    return (sum + centre * overC) / 17.0;
}

/*
 * Screen blend: r = s + d - s*d cannot exceed white, so a glow over an already-clipped highlight
 * brightens its surroundings instead of blowing a hole in the frame.
 */
half3 addGlow(half3 c, half3 glow) {
    return c + glow - c * glow;
}

half3 applyGrain(float2 pos, half3 c) {
    if (uGrainIntensity <= 0.0) {
        return c;
    }

    // Size is a fraction of the long edge, so the same recipe grains identically at preview
    // resolution and at full export resolution. In pixels it would not.
    float cell = max(uGrainSize * max(uResolution.x, uResolution.y), 1.0);
    float2 p = pos / cell;

    // Film grain lives in the midtones: clear highlights and blocked shadows have little
    // developed silver to be grainy. Weighting by 4L(1-L) is what stops it looking dusted on.
    half lum = dot(c, LUMA);
    half amount = half(uGrainIntensity) * 4.0 * lum * (1.0 - lum);

    half3 n = half3(half(grainAt(p, uGrainSeed)));
    if (uGrainColored > 0.5) {
        // Colour negative grains per emulsion layer, so the three channels are independent.
        n = half3(half(grainAt(p, uGrainSeed)),
                  half(grainAt(p, uGrainSeed + 37.0)),
                  half(grainAt(p, uGrainSeed + 91.0)));
    }
    return c + n * amount;
}

half3 applyVignette(float2 pos, half3 c) {
    if (uVignetteStrength <= 0.0) {
        return c;
    }

    // Normalised so d = 1 at the corners whatever the aspect ratio, which keeps the falloff
    // elliptical to the frame and independent of resolution.
    float2 rel = (pos / uResolution - 0.5) * 2.0;
    float d = length(rel) * 0.70710678;
    float outer = uVignetteRadius + mix(0.15, 1.0, uVignetteSoftness);
    return c * half(1.0 - uVignetteStrength * smoothstep(uVignetteRadius, outer, d));
}

/*
 * Physical damage and stray light, generated rather than composited.
 *
 * Procedural specifically to avoid a repeating texture: a tiled dust overlay puts the same speck
 * in the same place on every frame of a sequence, which reads as a dirty lens rather than as
 * film — the one thing this must not look like.
 */
half3 applyArtifacts(float2 pos, half3 c) {
    float longEdge = max(uResolution.x, uResolution.y);

    if (uDust > 0.0) {
        float cell = max(1.0, 0.0016 * longEdge);
        float n = hash21(floor(pos / cell) + 91.7);
        // Hard threshold near the top of the range, so only rare peaks become specks.
        half speck = half(step(1.0 - uDust * 0.03, n));
        c = mix(c, half3(0.88), speck * 0.75);
    }

    if (uScratches > 0.0) {
        // Noise across x only, so a scratch runs the full height of the frame as a real one would.
        float column = floor(pos.x / max(1.0, 0.0009 * uResolution.x));
        half line = half(step(1.0 - uScratches * 0.012, hash21(float2(column, 3.0))));
        c += half3(line * 0.22);
    }

    if (uLeakStrength > 0.0) {
        float2 dir = float2(cos(uLeakAngle), sin(uLeakAngle));
        float d = dot(pos / uResolution - 0.5, dir) + 0.5;
        c = addGlow(c, half3(uLeakTint) * half(uLeakStrength) * half(smoothstep(0.55, 1.05, d)));
    }

    return c;
}

/*
 * One pass, in camera order.
 *
 * Sensor-space repair first — noise reduction, then clarity, then sharpening. Sharpening before
 * denoising amplifies exactly the noise about to be removed, which is the most common way a
 * detail stage makes an image worse while every individual control appears to work.
 *
 * These operate on *source* pixels rather than graded ones, which the single-pass constraint
 * forces but which is also the more faithful order: noise reduction and sharpening are ISP
 * operations on sensor data, not grading operations on a graded image.
 */
half4 main(float2 pos) {
    half3 c = sampleSource(pos);

    c = denoise(pos, c);
    c = applyClarity(pos, c);
    c = applySharpen(pos, c, uSharpenRadius, uSharpenAmount, uSharpenThreshold);
    // Output sharpening before grain, not after: sharpening grain is what makes an image look
    // crunchy rather than filmic, and nothing is gained by amplifying noise we are about to add.
    c = applySharpen(pos, c, 0.0, uOutputSharpen, 0.0);

    // Exposure belongs in linear light, and it stays out of the cube so that changing it is a
    // uniform update rather than a 275k-sample rebake.
    if (uExposure != 1.0) {
        c = toSrgb(toLinear(c) * half(uExposure));
    }

    if (uUseLut > 0.5) {
        c = lutLookup(c);
    }

    // Halation is light scattering off the film base, so it lands on the developed image and
    // *before* grain and dust — a grainy halo reads as haze rather than as film.
    if (uHalationStrength > 0.0) {
        half3 glow = gatherHighlights(pos, uHalationRadius, uHalationThreshold);
        c = addGlow(c, glow * half3(uHalationTint) * half(uHalationStrength));
    }
    if (uBloomStrength > 0.0) {
        // Broader and neutral: light in the air rather than inside the emulsion.
        half3 glow = gatherHighlights(pos, uBloomRadius, uBloomThreshold);
        c = addGlow(c, glow * half(uBloomStrength));
    }

    c = applyGrain(pos, c);
    c = applyVignette(pos, c);
    c = applyArtifacts(pos, c);

    return half4(clamp(c, half3(0.0), half3(1.0)), 1.0);
}
`;

/** Live camera state that a recipe can respond to. */
export interface RenderContext {
  /** Sensor sensitivity, for ISO-linked grain. Absent means treat it as the reference speed. */
  iso?: number;
}

/** The speed grain is defined against; ISO linking scales relative to this. */
const REFERENCE_ISO = 200;

/**
 * Grain intensity after the ISO link.
 *
 * Real film grains harder at higher speed. Doubling roughly every two stops above the reference
 * matches how emulsions are actually specified, and it means a look carries the *shooting
 * conditions* rather than sitting on top of them — the difference between a film simulation and
 * a grain overlay.
 */
export function grainIntensityFor(
  intensity: number,
  isoLink: number,
  iso = REFERENCE_ISO
): number {
  if (isoLink <= 0 || intensity <= 0) return intensity;
  const stops = Math.max(0, Math.log2(Math.max(iso, 1) / REFERENCE_ISO));
  return Math.min(1, intensity * (1 + isoLink * stops * 0.5));
}

/**
 * Diffusion — what negative Clarity actually is.
 *
 * The obvious implementation of a signed Clarity control is one unsharp mask with the sign of the
 * amount flipped, and it is wrong. Negative Clarity on a Fuji is not "less local contrast", it is
 * a **soft-focus filter**: highlights bloom outward into their surroundings. Those are different
 * operations with different artefacts, and an inverted unsharp mask produces neither the glow nor
 * the retained shadow detail that makes the real thing usable.
 *
 * We already have the right operation — it is what bloom does — so negative Clarity drives the
 * bloom uniforms and the Clarity uniform clamps at zero.
 */
const DIFFUSION_THRESHOLD = 0.62;
/** Fraction of the **short** edge, which is how the reference specifies it. */
const DIFFUSION_RADIUS = 0.035;

interface Glow {
  strength: number;
  radius: number;
  threshold: number;
}

/**
 * Resolve the single bloom the shader can afford from up to two requests for one.
 *
 * The film module's bloom and a negative Clarity are the same operation at different settings, and
 * there is exactly one gather in the shader — a second would be another seventeen taps for an
 * effect nobody can point at. So they combine: strengths add, and the geometry is a weighted
 * average.
 *
 * Averaging two radii is a genuine approximation rather than a composition, and it is worth being
 * explicit that it is one. It is also close to unreachable in practice: a look that asks for both
 * a diffusion filter and a separate bloom is asking for the same thing twice.
 */
export function resolveBloom(recipe: Recipe, width: number, height: number): Glow {
  const film = recipe.film.enabled ? recipe.film.bloom : null;
  const clarity = recipe.detail.enabled ? recipe.detail.clarity : 0;

  const base: Glow = {
    strength: film?.strength ?? 0,
    radius: film?.radius ?? 0.03,
    threshold: film?.threshold ?? 0.8,
  };

  if (clarity >= 0) return base;

  // The magnitude carries straight across: `clarity` is signed but its units are the same on both
  // sides of zero — an unsharp amount above, a bloom strength below. Anything else would make one
  // field mean two things numerically as well as behaviourally.
  const shortOverLong = Math.min(width, height) / Math.max(width, height);
  const diffusion: Glow = {
    strength: Math.min(1, -clarity),
    radius: DIFFUSION_RADIUS * shortOverLong,
    threshold: DIFFUSION_THRESHOLD,
  };

  if (base.strength <= 0) return diffusion;

  const total = base.strength + diffusion.strength;
  const blend = (a: number, b: number) => (a * base.strength + b * diffusion.strength) / total;
  return {
    strength: Math.min(1, total),
    radius: blend(base.radius, diffusion.radius),
    threshold: blend(base.threshold, diffusion.threshold),
  };
}

/**
 * Build the flat uniform array. Order must match the declarations above exactly.
 *
 * The grain seed is a constant, not a clock. A time-varying seed would make the viewfinder
 * shimmer and — far worse — would mean the exported still could not match the frame you saw,
 * which is the one guarantee this pipeline is built around.
 */
export function buildUniforms(
  recipe: Recipe,
  width: number,
  height: number,
  useLut: boolean,
  context: RenderContext = {}
): number[] {
  const { film, detail } = recipe;
  const filmOn = film.enabled;
  const detailOn = detail.enabled;

  const grain = filmOn ? film.grain : null;
  const vignette = filmOn ? film.vignette : null;
  const artifacts = filmOn ? film.artifacts : null;
  const halation = filmOn ? film.halation : null;
  const bloom = resolveBloom(recipe, width, height);

  const uniforms = [
    width,
    height,
    Math.pow(2, recipe.tone.enabled ? recipe.tone.exposure : 0),
    useLut ? 1 : 0,
    grain ? grainIntensityFor(grain.intensity, grain.isoLink, context.iso) : 0,
    grain?.size ?? 0.0015,
    grain?.roughness ?? 0.5,
    grain?.colored ? 1 : 0,
    17.0,
    vignette?.strength ?? 0,
    vignette?.radius ?? 0.7,
    vignette?.softness ?? 0.5,
    filmOn ? film.aberration.strength : 0,
    detailOn ? detail.noiseReduction.luma : 0,
    detailOn ? detail.noiseReduction.chroma : 0,
    // Clamped at zero: the negative half of this control is a diffusion filter, and resolveBloom
    // has already routed it to the gather.
    detailOn ? Math.max(0, detail.clarity) : 0,
    detailOn ? detail.sharpen.amount : 0,
    detailOn ? detail.sharpen.radius : 0.0012,
    detailOn ? detail.sharpen.threshold : 0,
    detailOn ? detail.outputSharpen : 0,
    artifacts?.dust ?? 0,
    artifacts?.scratches ?? 0,
    artifacts?.lightLeak ?? 0,
    ((artifacts?.lightLeakAngle ?? 0) * Math.PI) / 180,
    ...halationTint(artifacts?.lightLeakHue ?? 30),
    halation?.strength ?? 0,
    halation?.radius ?? 0.012,
    halation?.threshold ?? 0.75,
    ...halationTint(halation?.hue ?? 12),
    bloom.strength,
    bloom.radius,
    bloom.threshold,
  ];

  if (uniforms.length !== UNIFORM_FLOAT_COUNT) {
    throw new Error(
      `uniform layout drift: built ${uniforms.length}, declared ${UNIFORM_FLOAT_COUNT}`
    );
  }
  return uniforms;
}

/**
 * Halation's colour, from a hue in degrees.
 *
 * Scattered light is *red* because the anti-halation backing absorbs shorter wavelengths first,
 * so the tint is a channel-weighting rather than a full-saturation hue: green and blue are
 * suppressed toward the chosen hue instead of being cut to zero. A pure red multiplier would make
 * every highlight look like a light leak.
 */
export function halationTint(hue: number): [number, number, number] {
  const radians = ((((hue % 360) + 360) % 360) * Math.PI) / 180;
  // Cosine lobes 120° apart — a smooth, cheap hue basis with no conversion round trip.
  const lobe = (offset: number) => 0.5 + 0.5 * Math.cos(radians - offset);
  return [
    0.35 + 0.65 * lobe(0),
    0.35 + 0.65 * lobe((2 * Math.PI) / 3),
    0.35 + 0.65 * lobe((4 * Math.PI) / 3),
  ];
}
