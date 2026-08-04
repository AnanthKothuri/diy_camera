/**
 * Where the pipeline stops being a preview and starts being a photograph.
 *
 * Everything upstream is non-destructive: the recipe is the document and the viewfinder renders
 * it live, discarding pixels every frame. This is the one place that commits. The JPEG written
 * here has the look *inside* it — open it in anything, on any device, and it shows what the
 * viewfinder showed, with no knowledge of this app required.
 *
 * The recipe travels alongside as a sidecar rather than being baked away, so a shot can be
 * re-exported later under a different look. That is the whole point of keeping the recipe as the
 * source of truth: committing to pixels does not have to mean discarding the alternative.
 */

import { Directory, File, Paths } from 'expo-file-system';

import type { Recipe } from './recipe';
import { decodeFrame, renderToBytes } from './render';
import type { RenderContext } from './shader';

const CAPTURE_DIR = 'captures';

export interface SavedCapture {
  /** `file://` URI of the JPEG. */
  uri: string;
  /** Filename without the directory, for showing to a human. */
  name: string;
  bytes: number;
  width: number;
  height: number;
  recipeName: string;
}

function timestampName(): string {
  const now = new Date();
  const pad = (n: number, width = 2) => String(n).padStart(width, '0');
  return (
    `DIY_${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}` +
    `${pad(now.getMilliseconds(), 3)}`
  );
}

/**
 * Render one frame through the active recipe and write it to disk.
 *
 * Synchronous end to end, which is deliberate: it is a shutter press, and a shutter that resolves
 * later is a shutter that fired at a time you did not choose. At preview resolution the whole
 * thing is a few milliseconds.
 *
 * The source is the preview frame, not a RAW capture — 640×480 is genuinely all the current
 * hardware produces. The architecture is what is being proven here; resolution arrives with the
 * sensor, and nothing in this function changes when it does.
 */
export function saveStyledCapture(
  frameBytes: Uint8Array,
  recipe: Recipe,
  context: RenderContext = {}
): SavedCapture {
  const image = decodeFrame(frameBytes);
  if (!image) throw new Error('That frame could not be decoded');

  try {
    const jpeg = renderToBytes(image, recipe, 92, context);

    const directory = new Directory(Paths.document, CAPTURE_DIR);
    if (!directory.exists) directory.create({ intermediates: true, idempotent: true });

    const name = timestampName();

    const file = new File(directory, `${name}.jpg`);
    file.create({ overwrite: true });
    file.write(jpeg);

    // Sidecar, not metadata: a recipe is a nested object with curves in it, and stuffing that
    // into an EXIF comment would make it a parsing problem for every future reader.
    const sidecar = new File(directory, `${name}.recipe.json`);
    sidecar.create({ overwrite: true });
    sidecar.write(JSON.stringify(recipe, null, 2));

    return {
      uri: file.uri,
      name: `${name}.jpg`,
      bytes: jpeg.length,
      width: image.width(),
      height: image.height(),
      recipeName: recipe.name,
    };
  } finally {
    image.dispose();
  }
}

/** Newest first. Used by nothing yet; a gallery is the obvious next consumer. */
export function listCaptures(): string[] {
  const directory = new Directory(Paths.document, CAPTURE_DIR);
  if (!directory.exists) return [];
  return directory
    .list()
    .map((entry) => entry.uri)
    .filter((uri) => uri.endsWith('.jpg'))
    .sort()
    .reverse();
}
