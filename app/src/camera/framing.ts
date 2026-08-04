/**
 * Preview frame decoding. The byte-for-byte counterpart of server/src/framing.js.
 *
 * These two files and docs/protocol.md must change together.
 */

export const PREVIEW_HEADER_SIZE = 16;

const MAGIC = 0x50594944; // 'DIYP' read as little-endian u32
const PROTOCOL_VERSION = 1;
const PAYLOAD_JPEG = 1;

export interface DecodedFrame {
  seq: number;
  /** Milliseconds since camera boot — not wall-clock. See StreamStats.latencyMs. */
  timestampMs: number;
  /** A view onto the original buffer, not a copy. */
  payload: Uint8Array;
}

/**
 * Decode a binary preview message.
 *
 * Returns null rather than throwing on anything unexpected: a viewfinder should skip a bad
 * frame and keep running, not tear down the stream. A camera that has genuinely gone wrong
 * shows up as the frame rate collapsing, which the HUD makes obvious.
 */
export function decodeFrame(buffer: ArrayBuffer): DecodedFrame | null {
  if (buffer.byteLength <= PREVIEW_HEADER_SIZE) return null;

  const view = new DataView(buffer);
  if (view.getUint32(0, true) !== MAGIC) return null;
  if (view.getUint8(4) !== PROTOCOL_VERSION) return null;
  if (view.getUint8(5) !== PAYLOAD_JPEG) return null;

  return {
    seq: view.getUint32(8, true),
    timestampMs: view.getUint32(12, true),
    // A view, so the JPEG bytes are never copied just to strip a header off them.
    payload: new Uint8Array(buffer, PREVIEW_HEADER_SIZE),
  };
}
