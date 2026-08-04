/**
 * The only file in this directory that knows Skia exists.
 *
 * Everything above it — the recipe, the colour maths, the baker, the shader source — is plain
 * TypeScript that runs in Node. That boundary is deliberate: if Skia ever has to be swapped for
 * expo-gl, or for whatever replaces both, this is the file that changes and nothing else does.
 *
 * It exposes exactly two entry points, and they share every line that matters:
 *
 *   drawStyled     — live preview, once per frame
 *   renderToBytes  — the shutter, producing real stylized bytes
 *
 * That sharing is the whole basis for trusting the viewfinder. The preview is not an
 * approximation of the export; it is the same function at a different size.
 */

import {
  AlphaType,
  ColorType,
  FilterMode,
  ImageFormat,
  MipmapMode,
  Skia,
  TileMode,
  type SkCanvas,
  type SkImage,
  type SkRuntimeEffect,
  type SkShader,
} from '@shopify/react-native-skia';

import { log, logOnce, warnThrottled } from '../diagnostics';
import {
  bakeLut,
  isColorToneNeutral,
  LUT_TEXTURE_HEIGHT,
  LUT_TEXTURE_WIDTH,
} from './bakeLut';
import { describeBytes, toStandaloneBytes } from './bytes';
import { fitFrame } from './fit';
import type { Recipe } from './recipe';
import {
  buildUniforms,
  STYLE_SHADER_SOURCE,
  UNIFORM_FLOAT_COUNT,
  type RenderContext,
} from './shader';

let effect: SkRuntimeEffect | null = null;

function getEffect(): SkRuntimeEffect {
  if (effect) return effect;

  // Make() reports a bad shader two different ways depending on where it failed — a thrown error
  // carrying the SkSL compiler log, or a bare null. The log is worth far more than the null, so
  // catch and re-raise rather than letting one path lose it.
  let compiled: SkRuntimeEffect | null;
  try {
    compiled = Skia.RuntimeEffect.Make(STYLE_SHADER_SOURCE);
  } catch (error) {
    throw new Error(
      `Style shader failed to compile: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  if (!compiled) {
    // No log available on this path, so the message has to earn its keep by naming the two things
    // that actually break: a syntax slip, or the LUT geometry constants having been interpolated
    // into something that is not a valid float literal.
    throw new Error('Style shader failed to compile — check shader.ts and the LUT constants');
  }

  const declared = compiled.getUniformFloatCount();
  if (declared !== UNIFORM_FLOAT_COUNT) {
    // The uniform array is positional, so a mismatch here does not error at draw time — it
    // silently shifts every parameter by one and the look is quietly wrong.
    throw new Error(
      `Uniform layout drift: shader declares ${declared} floats, buildUniforms supplies ${UNIFORM_FLOAT_COUNT}`
    );
  }

  logOnce('shader-ok', `Style shader compiled (${declared} uniform floats)`);
  effect = compiled;
  return compiled;
}

interface CachedLut {
  image: SkImage;
  useLut: boolean;
}

/**
 * Small LRU over recipe object identity.
 *
 * A bake is ~150ms, so re-baking on every tap through a preset list would be felt. Four entries
 * covers the built-in presets at about 1.2 MB of GPU memory each — cheap enough that holding them
 * beats recomputing them, and bounded so an app that generates recipes cannot leak.
 */
const LUT_CACHE_SIZE = 4;
const lutCache = new Map<Recipe, CachedLut>();

/** A stand-in child for the bypass case, since the shader always declares the sampler. */
let dummyLut: SkImage | null = null;

function getDummyLut(): SkImage {
  if (dummyLut) return dummyLut;
  const data = Skia.Data.fromBytes(new Uint8Array([255, 255, 255, 255]));
  const image = Skia.Image.MakeImage(
    { width: 1, height: 1, colorType: ColorType.RGBA_8888, alphaType: AlphaType.Opaque },
    data,
    4
  );
  if (!image) throw new Error('Could not allocate the bypass LUT placeholder');
  dummyLut = image;
  return image;
}

function getLut(recipe: Recipe): CachedLut {
  const cached = lutCache.get(recipe);
  if (cached) {
    // Refresh recency.
    lutCache.delete(recipe);
    lutCache.set(recipe, cached);
    return cached;
  }

  let entry: CachedLut;

  if (isColorToneNeutral(recipe)) {
    // Nothing to look up. Skipping the bake here is not just a speed win: it is what makes a
    // neutral recipe bit-for-bit the untouched frame instead of the frame round-tripped through
    // an 8-bit cube.
    log(`Recipe "${recipe.name}": neutral, lookup bypassed`);
    entry = { image: getDummyLut(), useLut: false };
  } else {
    const startedAt = Date.now();
    const baked = bakeLut(recipe);
    log(
      `Recipe "${recipe.name}": baked ${LUT_TEXTURE_WIDTH}x${LUT_TEXTURE_HEIGHT} cube in ${
        Date.now() - startedAt
      }ms`
    );
    const image = Skia.Image.MakeImage(
      {
        width: LUT_TEXTURE_WIDTH,
        height: LUT_TEXTURE_HEIGHT,
        colorType: ColorType.RGBA_8888,
        alphaType: AlphaType.Opaque,
      },
      Skia.Data.fromBytes(baked.data),
      LUT_TEXTURE_WIDTH * 4
    );
    if (!image) throw new Error('Could not upload the colour cube');
    entry = { image, useLut: true };
  }

  lutCache.set(recipe, entry);

  if (lutCache.size > LUT_CACHE_SIZE) {
    const oldestKey = lutCache.keys().next().value as Recipe | undefined;
    if (oldestKey !== undefined) {
      const evicted = lutCache.get(oldestKey);
      lutCache.delete(oldestKey);
      // The placeholder is shared, so it must outlive any single cache entry.
      if (evicted && evicted.image !== dummyLut) evicted.image.dispose();
    }
  }

  return entry;
}

/**
 * Build the shader for a frame drawn at exactly `dstWidth × dstHeight`, origin at 0,0.
 *
 * The caller translates the canvas to the fitted rect rather than passing an offset here, which
 * matters for more than tidiness: `uResolution` becomes the size of the *frame*, not the screen,
 * so grain and vignette are positioned relative to the picture. Sized against the screen they
 * would land differently in the preview than in the export, quietly breaking the one guarantee
 * this pipeline is built on.
 */
function buildStyleShader(
  image: SkImage,
  recipe: Recipe,
  dstWidth: number,
  dstHeight: number,
  context: RenderContext = {}
): SkShader {
  const matrix = Skia.Matrix();
  matrix.scale(dstWidth / image.width(), dstHeight / image.height());

  const source = image.makeShaderOptions(
    TileMode.Clamp,
    TileMode.Clamp,
    FilterMode.Linear,
    MipmapMode.None,
    matrix
  );

  const { image: lutImage, useLut } = getLut(recipe);

  // Linear filtering is what supplies the red and green axes of the trilinear lookup; with
  // Nearest the cube would quantise to 65 levels per channel and band visibly.
  const lut = lutImage.makeShaderOptions(
    TileMode.Clamp,
    TileMode.Clamp,
    FilterMode.Linear,
    MipmapMode.None
  );

  return getEffect().makeShaderWithChildren(
    buildUniforms(recipe, dstWidth, dstHeight, useLut, context),
    [source, lut]
  );
}

/**
 * The glow layer is rendered at a fraction of the frame.
 *
 * Halation and bloom are heavily blurred by definition, so resolution buys nothing — and the blur
 * itself gets four times cheaper per axis. Quarter scale also means the cached surface stays small
 * enough that reusing one across frames costs almost nothing.
 */
const GLOW_DIVISOR = 4;

/**
 * Paint one styled frame into `canvas`, letterboxed to preserve the frame's aspect ratio.
 *
 * Only the fitted rect is drawn; whatever the canvas already holds shows through around it, which
 * for the viewfinder is black. Nothing needs to paint the bars.
 */
export function drawStyled(
  canvas: SkCanvas,
  image: SkImage,
  recipe: Recipe,
  dstWidth: number,
  dstHeight: number,
  context: RenderContext = {}
): void {
  const fit = fitFrame(image.width(), image.height(), dstWidth, dstHeight);

  const paint = Skia.Paint();
  paint.setShader(buildStyleShader(image, recipe, fit.width, fit.height, context));

  canvas.save();
  canvas.translate(fit.x, fit.y);
  canvas.drawRect({ x: 0, y: 0, width: fit.width, height: fit.height }, paint);
  canvas.restore();
}

/**
 * Bake a styled JPEG. This is where the promise gets kept: the bytes that come out have the look
 * *in* them, and an app that has never heard of this recipe will show what the viewfinder showed.
 *
 * Rendered at the source's native size, through the same `drawStyled` the preview uses.
 */
export function renderToBytes(
  image: SkImage,
  recipe: Recipe,
  quality = 92,
  context: RenderContext = {}
): Uint8Array {
  const width = image.width();
  const height = image.height();

  /*
   * An offscreen surface is safe *here* and nowhere else in this file.
   *
   * Skia's GPU context is thread-local, so a texture made on the JS thread cannot be used by the
   * render thread — which is why the preview path has no intermediates at all. This path never
   * hands anything across: it draws, flushes, snapshots and encodes to bytes, all synchronously
   * on one thread. The pixels leave as a JPEG, not as a texture.
   */
  const surface = Skia.Surface.MakeOffscreen(width, height);
  if (!surface) throw new Error(`Could not allocate a ${width}x${height} surface for export`);

  try {
    drawStyled(surface.getCanvas(), image, recipe, width, height, context);
    surface.flush();

    const snapshot = surface.makeImageSnapshot();
    try {
      return snapshot.encodeToBytes(ImageFormat.JPEG, quality);
    } finally {
      snapshot.dispose();
    }
  } finally {
    surface.dispose();
  }
}

/**
 * Decode camera bytes straight to a GPU-ready image.
 *
 * Worth noting what is *absent*: there is no base64 step. Rendering through <Image> needed the
 * JPEG turned into a data URI, which cost a string allocation and an encode on every single
 * frame. Skia takes the bytes essentially as they came off the socket.
 *
 * **Essentially**, because of a sharp edge worth stating plainly. `Skia.Data.fromBytes` does this:
 *
 *     auto array = arguments[0].asObject(runtime);
 *     jsi::ArrayBuffer buffer = array.getProperty(runtime, "buffer")...;
 *     SkData::MakeWithCopy(buffer.data(runtime), buffer.size(runtime));
 *
 * It reads `.buffer` and takes the whole thing — `byteOffset` and `byteLength` are ignored. A
 * typed-array *view* is therefore not safe to pass, and our frame payload is exactly that: a
 * zero-copy view starting 16 bytes into the received message, past the DIYP header.
 *
 * Handing that straight over gave Skia the header glued to the front of the JPEG, so every decode
 * returned null and the screen stayed black. `toStandaloneBytes` copies a view into a buffer of
 * its own — one ~19 kB memcpy per frame, an order of magnitude cheaper than the base64 encode
 * this replaced, and free when the payload already owns its buffer.
 */
export function decodeFrame(bytes: Uint8Array): SkImage | null {
  const standalone = toStandaloneBytes(bytes);
  const image = Skia.Image.MakeImageFromEncoded(Skia.Data.fromBytes(standalone));

  if (!image) {
    // Rate-limited: a truncated JPEG on a flaky link is normal, the same failure on every frame
    // is the bug, and both must be distinguishable without flooding the console.
    warnThrottled(
      'decode-failed',
      2000,
      `Frame failed to decode: ${standalone.length} bytes starting ${describeBytes(
        standalone
      )} — a JPEG must start ff d8 ff`
    );
    return null;
  }

  logOnce('decode-ok', `Decoding frames: ${image.width()}x${image.height()}`);
  return image;
}

/** Release cached cubes. For teardown and tests; the caches are bounded in normal use. */
export function releaseLutCache(): void {
  for (const entry of lutCache.values()) {
    if (entry.image !== dummyLut) entry.image.dispose();
  }
  lutCache.clear();
}
