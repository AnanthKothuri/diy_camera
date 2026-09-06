/**
 * Frame sources produce the preview stream's pixels.
 *
 * A source implements:
 *
 *   async nextFrame(seq: number, timestampMs: number): Promise<Buffer | null>  // encoded JPEG
 *   checkHealth?(): void   // throws if the source is fatally broken
 *   stop?(): void
 *
 * Returning null means "no new frame right now" — the broadcast loop skips that tick without
 * consuming a sequence number. Live sources need this because a real camera free-runs at its own
 * rate rather than on demand.
 *
 * The registry keeps the server ignorant of where frames come from. Replacing the mock with real
 * hardware is a new file here and a --source flag; the protocol, and therefore the phone app,
 * does not change at all.
 */

import { createTestPattern } from './testpattern.js';
import { createWebcam } from './webcam.js';
import { createPicam } from './picam.js';

const SOURCES = {
  testpattern: createTestPattern,
  webcam: createWebcam,
  picam: createPicam,
};

export function createFrameSource(name, options) {
  const factory = SOURCES[name];
  if (!factory) {
    const known = Object.keys(SOURCES).join(', ');
    throw new Error(`Unknown frame source "${name}". Available: ${known}`);
  }
  return factory(options);
}

export function availableSources() {
  return Object.keys(SOURCES);
}
