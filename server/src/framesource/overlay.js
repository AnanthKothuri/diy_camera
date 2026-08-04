/**
 * Minimal bitmap-font overlay, drawn straight into a raw RGB buffer.
 *
 * This replaces what was an SVG composite via sharp/librsvg. Profiling the frame pipeline:
 *
 *     copy + JPEG encode              2.1 ms
 *     copy + SVG composite + encode  10-18 ms
 *
 * Text rasterisation was costing 5-8x the entire rest of the frame and capping the mock at
 * ~17fps against a 20fps target — which would have made the phone look slow when the bottleneck
 * was here. A blitted bitmap font is ~0.1ms and completely deterministic.
 *
 * It is also what the real camera would do: embedded on-screen displays use bitmap fonts,
 * because no camera SoC is going to carry an SVG rasteriser to draw a frame counter.
 */

// 5x7 glyphs, one string per row, '1' = ink. Only the characters the overlay actually uses.
const GLYPHS = {
  '0': ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  '3': ['11111', '00010', '00100', '00010', '00001', '10001', '01110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '5': ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  '6': ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  '9': ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
  '#': ['01010', '01010', '11111', '01010', '11111', '01010', '01010'],
  '=': ['00000', '00000', '11111', '00000', '11111', '00000', '00000'],
  t: ['01000', '01000', '11100', '01000', '01000', '01001', '00110'],
  m: ['00000', '00000', '11010', '10101', '10101', '10101', '10001'],
  s: ['00000', '00000', '01111', '10000', '01110', '00001', '11110'],
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
};

const GLYPH_W = 5;
const GLYPH_H = 7;
const ADVANCE = GLYPH_W + 1; // one blank column between characters

/** Width in pixels that {@link drawText} will occupy, so callers can centre or right-align. */
export function textWidth(text, scale) {
  return text.length * ADVANCE * scale;
}

/**
 * Alpha-blend a solid rectangle. Used for the caption strip, so the text stays legible over
 * whatever the pattern happens to put underneath it.
 */
export function fillRect(buf, bufWidth, bufHeight, x, y, w, h, [r, g, b], alpha = 1) {
  const x1 = Math.min(bufWidth, x + w);
  const y1 = Math.min(bufHeight, y + h);
  const inv = 1 - alpha;

  for (let py = Math.max(0, y); py < y1; py++) {
    for (let px = Math.max(0, x); px < x1; px++) {
      const i = (py * bufWidth + px) * 3;
      buf[i] = buf[i] * inv + r * alpha;
      buf[i + 1] = buf[i + 1] * inv + g * alpha;
      buf[i + 2] = buf[i + 2] * inv + b * alpha;
    }
  }
}

/**
 * Blit text at `scale`x magnification. Unknown characters render as blank rather than throwing —
 * an overlay is a diagnostic aid and must never be the reason a frame fails to generate.
 */
export function drawText(buf, bufWidth, bufHeight, text, x, y, scale, [r, g, b]) {
  let penX = x;

  for (const char of text) {
    const glyph = GLYPHS[char];
    if (!glyph) {
      penX += ADVANCE * scale;
      continue;
    }

    for (let gy = 0; gy < GLYPH_H; gy++) {
      const row = glyph[gy];
      for (let gx = 0; gx < GLYPH_W; gx++) {
        if (row[gx] !== '1') continue;

        // Each font pixel becomes a scale x scale block.
        const px0 = penX + gx * scale;
        const py0 = y + gy * scale;
        for (let py = py0; py < py0 + scale; py++) {
          if (py < 0 || py >= bufHeight) continue;
          for (let px = px0; px < px0 + scale; px++) {
            if (px < 0 || px >= bufWidth) continue;
            const i = (py * bufWidth + px) * 3;
            buf[i] = r;
            buf[i + 1] = g;
            buf[i + 2] = b;
          }
        }
      }
    }

    penX += ADVANCE * scale;
  }
}
