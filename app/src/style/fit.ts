/**
 * Where the frame lands. Pure geometry, so it can be tested in Node — see recipe.ts.
 */

export interface FittedFrame {
  x: number;
  y: number;
  width: number;
  height: number;
  scale: number;
}

/**
 * The largest rectangle with the source's aspect ratio that fits inside the destination.
 *
 * Contain, not cover, and for a reason specific to cameras: a viewfinder that crops is a
 * viewfinder that lies. Filling a 19.5:9 phone screen with a 16:9 frame hides about 18% of it off
 * the top and bottom, while the file written on capture still holds the whole frame — so what you
 * composed is not what you saved. Narrow black bars at the sides are the honest trade, and they
 * are what every real camera shows for the same reason.
 *
 * At export the destination *is* the image size, so this resolves to the identity — which is what
 * keeps the preview and the export the same render rather than two that merely agree.
 */
export function fitFrame(
  imageWidth: number,
  imageHeight: number,
  dstWidth: number,
  dstHeight: number
): FittedFrame {
  const scale = Math.min(dstWidth / imageWidth, dstHeight / imageHeight);
  const width = imageWidth * scale;
  const height = imageHeight * scale;
  return { x: (dstWidth - width) / 2, y: (dstHeight - height) / 2, width, height, scale };
}
