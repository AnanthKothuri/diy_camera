import sharp from 'sharp';

import { drawText, fillRect } from './overlay.js';

/**
 * Animated diagnostic test pattern.
 *
 * Every element earns its place by making a specific failure visible on the phone screen:
 *
 *   - SMPTE colour bars      → colour and gamma errors in transport or rendering
 *   - grayscale ramp         → banding, crushed blacks, clipped highlights
 *   - skin-tone patches      → whether skin protection is holding faces still under a grade
 *   - saturated patches      → saturation clipping, and whether the chrome effect is working
 *   - sweeping vertical bar  → latency and stutter; motion is the only thing that reveals them
 *   - centre crosshair       → scaling and aspect-ratio mistakes
 *   - burned-in seq + clock  → read latency directly by holding the phone next to the laptop
 *
 * The patch rows exist for the style pipeline rather than the transport. A film simulation is
 * judged on what it does to skin and to already-vivid colour, and neither is answerable by
 * pointing a webcam at a room: you need known values, side by side, that do not move.
 *
 * The bar's position is derived from the *timestamp*, not the sequence number, so a dropped
 * frame shows up as a visible jump rather than being smoothed over. That is deliberate: this
 * pattern is a measuring instrument, and it should not hide the thing being measured.
 */

// 75% SMPTE bars — full-intensity bars clip on most displays and hide highlight problems.
const BARS = [
  [192, 192, 192], // white
  [192, 192, 0], // yellow
  [0, 192, 192], // cyan
  [0, 192, 0], // green
  [192, 0, 192], // magenta
  [192, 0, 0], // red
  [0, 0, 192], // blue
];

/**
 * Four skin tones spanning light to deep, then six vivid colours.
 *
 * Skin sits in a narrow hue band that almost every saturation push ruins first, so having it in
 * frame is the only way to tell a look that is "warm" from one that has turned everyone orange.
 * The vivid patches are chosen to sit near the edge of the gamut, where a strong saturation boost
 * has nowhere left to go and flattens detail — exactly what the chrome effect exists to prevent.
 */
const PATCHES = [
  [240, 200, 175], // skin, light
  [215, 165, 130], // skin, medium
  [175, 120, 85], // skin, tanned
  [110, 72, 50], // skin, deep
  [200, 30, 30], // red
  [220, 120, 20], // orange
  [30, 170, 60], // green
  [30, 170, 190], // cyan
  [40, 60, 190], // blue
  [180, 40, 150], // magenta
];

const BARS_FRACTION = 0.58;
const RAMP_FRACTION = 0.78;

const SWEEP_PERIOD_MS = 2000; // one full traverse; slow enough to read, fast enough to feel live
const SWEEP_CORE_WIDTH = 10;
const SWEEP_EDGE_WIDTH = 3; // black edging keeps the bar visible over the white bar too

/**
 * Paint the parts of the frame that never change, once, at startup.
 * Per frame we then only copy this and draw the moving bar — 640x480 is ~920KB, and a memcpy
 * of that is far cheaper than recomputing every pixel 20 times a second.
 */
function buildStaticBase(width, height) {
  const base = Buffer.allocUnsafe(width * height * 3);
  const barsHeight = Math.floor(height * BARS_FRACTION);
  const rampHeight = Math.floor(height * RAMP_FRACTION);
  const barWidth = width / BARS.length;
  const patchWidth = width / PATCHES.length;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      let r, g, b;

      if (y < barsHeight) {
        [r, g, b] = BARS[Math.min(BARS.length - 1, Math.floor(x / barWidth))];
      } else if (y < rampHeight) {
        // Grayscale ramp, left to right.
        r = g = b = Math.round((x / (width - 1)) * 255);
      } else {
        [r, g, b] = PATCHES[Math.min(PATCHES.length - 1, Math.floor(x / patchWidth))];
      }

      base[i] = r;
      base[i + 1] = g;
      base[i + 2] = b;
    }
  }

  drawCrosshair(base, width, height);
  return base;
}

function drawCrosshair(buf, width, height) {
  const cx = Math.floor(width / 2);
  const cy = Math.floor(height / 2);
  const arm = Math.floor(Math.min(width, height) * 0.06);

  const set = (x, y, v) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const i = (y * width + x) * 3;
    buf[i] = buf[i + 1] = buf[i + 2] = v;
  };

  for (let d = -arm; d <= arm; d++) {
    // Two-pixel strokes so the crosshair survives JPEG compression and downscaling.
    set(cx + d, cy, 255);
    set(cx + d, cy + 1, 0);
    set(cx, cy + d, 255);
    set(cx + 1, cy + d, 0);
  }
}

function drawSweepBar(buf, width, height, timestampMs) {
  const phase = (timestampMs % SWEEP_PERIOD_MS) / SWEEP_PERIOD_MS;
  const centre = Math.floor(phase * width);
  const half = Math.floor(SWEEP_CORE_WIDTH / 2);

  const paintColumn = (x, v) => {
    if (x < 0 || x >= width) return;
    for (let y = 0; y < height; y++) {
      const i = (y * width + x) * 3;
      buf[i] = buf[i + 1] = buf[i + 2] = v;
    }
  };

  for (let d = 1; d <= SWEEP_EDGE_WIDTH; d++) {
    paintColumn(centre - half - d, 0);
    paintColumn(centre + half + d, 0);
  }
  for (let x = centre - half; x <= centre + half; x++) {
    paintColumn(x, 255);
  }
}

/**
 * Frame counter and camera clock, burned into the image.
 *
 * This is the whole latency measurement: put the phone next to the laptop, photograph both,
 * and the difference between the two numbers is the end-to-end delay in frames and in ms.
 * No instrumentation on either side can be as trustworthy as reading it off the pixels.
 */
function drawCaption(buf, width, height, seq, timestampMs) {
  const stripHeight = 40;
  const scale = 4; // 5x7 font at 4x → 20x28 glyphs, legible on a phone screen
  const text = `#${String(seq).padStart(6, '0')}  t=${String(timestampMs).padStart(8, '0')}ms`;

  fillRect(buf, width, height, 0, height - stripHeight, width, stripHeight, [0, 0, 0], 0.65);
  drawText(buf, width, height, text, 10, height - stripHeight + 6, scale, [0, 255, 102]);
}

export function createTestPattern({ width, height, quality, caption }) {
  const base = buildStaticBase(width, height);
  const frame = Buffer.allocUnsafe(base.length);

  return {
    name: 'testpattern',

    async nextFrame(seq, timestampMs) {
      base.copy(frame);
      drawSweepBar(frame, width, height, timestampMs);
      if (caption) drawCaption(frame, width, height, seq, timestampMs);

      return sharp(frame, { raw: { width, height, channels: 3 } }).jpeg({ quality }).toBuffer();
    },
  };
}
