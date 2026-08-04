/**
 * Binary framing for the preview stream. Mirrors docs/protocol.md §"Binary: preview frame".
 *
 * The app has a byte-for-byte counterpart at app/src/camera/framing.ts — the two must be
 * changed together, and both must be changed with the spec.
 */

export const PREVIEW_MAGIC = 0x50594944; // 'DIYP' read as little-endian u32
export const PREVIEW_HEADER_SIZE = 16;
export const PROTOCOL_VERSION = 1;

export const PAYLOAD_JPEG = 1;

/**
 * Prepend the 16-byte preview header to an encoded frame.
 *
 * Sequence and timestamp travel *with* the pixels rather than in a separate message so that
 * frame loss and latency stay exactly measurable: a sidecar message can be dropped or
 * reordered independently of the frame it describes, and then neither number means anything.
 *
 * @param {Buffer} payload encoded image bytes (JPEG)
 * @param {number} seq monotonic frame counter
 * @param {number} timestampMs milliseconds since camera boot
 * @returns {Buffer}
 */
export function packFrame(payload, seq, timestampMs) {
  const header = Buffer.allocUnsafe(PREVIEW_HEADER_SIZE);
  header.writeUInt32LE(PREVIEW_MAGIC, 0);
  header.writeUInt8(PROTOCOL_VERSION, 4);
  header.writeUInt8(PAYLOAD_JPEG, 5);
  header.writeUInt16LE(0, 6); // reserved
  header.writeUInt32LE(seq >>> 0, 8);
  header.writeUInt32LE(timestampMs >>> 0, 12);
  return Buffer.concat([header, payload], PREVIEW_HEADER_SIZE + payload.length);
}

// --- RAW capture, docs/protocol.md §"POST /capture" ---

export const RAW_MAGIC = 0x52594944; // 'DIYR'
export const RAW_HEADER_SIZE = 32;
export const CFA_RGGB = 0;

/**
 * Build the 32-byte header that precedes the Bayer plane.
 *
 * @param {{width:number,height:number,bitDepth:number,blackLevel:number,whiteLevel:number,timestampMs:number}} opts
 * @returns {Buffer}
 */
export function packRawHeader({ width, height, bitDepth, blackLevel, whiteLevel, timestampMs }) {
  const header = Buffer.alloc(RAW_HEADER_SIZE); // zero-filled: reserved bytes stay zero
  header.writeUInt32LE(RAW_MAGIC, 0);
  header.writeUInt8(PROTOCOL_VERSION, 4);
  header.writeUInt8(bitDepth, 5);
  header.writeUInt8(CFA_RGGB, 6);
  header.writeUInt32LE(width, 8);
  header.writeUInt32LE(height, 12);
  header.writeUInt16LE(blackLevel, 16);
  header.writeUInt16LE(whiteLevel, 18);
  header.writeUInt32LE(timestampMs >>> 0, 20);
  return header;
}
