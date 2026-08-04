import { packRawHeader } from './framing.js';

/**
 * Synthesised RAW capture — see docs/protocol.md §"POST /capture".
 *
 * This emits an undemosaiced Bayer plane, exactly as the sensor and camera controller would.
 * The scene is generated in RGB and then *sampled through a CFA*, so the result is genuinely
 * demosaicable: when the phone-side pipeline is written, running it on this file should
 * reconstruct the scene below. A buffer of noise would have the right shape and teach the
 * pipeline nothing.
 */

const BIT_DEPTH = 12;
const BLACK_LEVEL = 256;
const WHITE_LEVEL = 4095;

// Wide, saturated colour edges — demosaicing artefacts (zippering, colour fringing) appear at
// exactly these boundaries, so a correct pipeline is visibly distinguishable from a naive one.
const SCENE_BARS = [
  [230, 230, 230],
  [230, 200, 40],
  [40, 200, 230],
  [40, 200, 60],
  [220, 60, 200],
  [220, 50, 50],
  [50, 60, 220],
  [20, 20, 20],
];

/**
 * Scene radiance at a photosite, before the colour filter array.
 * Vertical falloff doubles as an exposure ramp: highlights clip at the top, shadows sit near
 * black level at the bottom, so black/white level handling in the pipeline gets exercised.
 */
function sceneAt(x, y, width, height) {
  const bar = SCENE_BARS[Math.min(SCENE_BARS.length - 1, Math.floor((x / width) * SCENE_BARS.length))];
  const falloff = 0.25 + 0.9 * (1 - y / height);
  return [bar[0] * falloff, bar[1] * falloff, bar[2] * falloff];
}

/**
 * Build one RAW frame: 32-byte header followed by width*height 16-bit little-endian samples,
 * one per photosite, RGGB.
 *
 * @returns {{buffer: Buffer, metadata: object}}
 */
export function captureRaw({ width, height, timestampMs, state }) {
  const header = packRawHeader({
    width,
    height,
    bitDepth: BIT_DEPTH,
    blackLevel: BLACK_LEVEL,
    whiteLevel: WHITE_LEVEL,
    timestampMs,
  });

  const plane = Buffer.allocUnsafe(width * height * 2);
  const range = WHITE_LEVEL - BLACK_LEVEL;
  let offset = 0;

  for (let y = 0; y < height; y++) {
    const rowIsRed = (y & 1) === 0; // RGGB: even rows are R/G, odd rows are G/B
    for (let x = 0; x < width; x++) {
      const [r, g, b] = sceneAt(x, y, width, height);

      // Colour filter array: each photosite records exactly one channel. This is the whole
      // reason RAW needs demosaicing, and the whole reason it is a third the size of RGB.
      const colIsEven = (x & 1) === 0;
      const channel = rowIsRed ? (colIsEven ? r : g) : colIsEven ? g : b;

      const signal = (channel / 255) * range;
      // Shot noise scales with the square root of signal, as photon arrival is Poisson. Cheap
      // to approximate and it keeps the shadows from looking implausibly clean.
      const noise = (Math.random() - 0.5) * Math.sqrt(Math.max(signal, 1)) * 1.5;

      let value = Math.round(BLACK_LEVEL + signal + noise);
      if (value < 0) value = 0;
      else if (value > WHITE_LEVEL) value = WHITE_LEVEL;

      plane.writeUInt16LE(value, offset);
      offset += 2;
    }
  }

  return {
    buffer: Buffer.concat([header, plane], header.length + plane.length),
    metadata: {
      iso: state.iso,
      shutter: state.shutter,
      aperture: state.aperture,
      width,
      height,
      bitDepth: BIT_DEPTH,
      blackLevel: BLACK_LEVEL,
      whiteLevel: WHITE_LEVEL,
      cfa: 'RGGB',
      timestamp: timestampMs,
    },
  };
}
