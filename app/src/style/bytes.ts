/**
 * One function, because it fixed a bug that produced no output of any kind.
 *
 * `Skia.Data.fromBytes` is implemented natively as:
 *
 *     auto array = arguments[0].asObject(runtime);
 *     jsi::ArrayBuffer buffer = array.getProperty(runtime, "buffer")...;
 *     SkData::MakeWithCopy(buffer.data(runtime), buffer.size(runtime));
 *
 * It reads `.buffer` and copies the whole thing. `byteOffset` and `byteLength` are ignored, so a
 * typed-array **view** silently becomes the entire buffer it points into.
 *
 * Our preview payload is exactly such a view: `new Uint8Array(message, 16)`, deliberately
 * zero-copy so that stripping the DIYP header costs nothing. Passed straight to Skia, the decoder
 * received the 16-byte header glued to the front of the JPEG, failed, and returned null — and the
 * screen went black with nothing logged anywhere.
 */

/**
 * Return `bytes` if it already owns its whole buffer, otherwise a copy that does.
 *
 * The check matters: for a payload that is already standalone this is free, so the copy is paid
 * only when it is actually needed.
 */
export function toStandaloneBytes(bytes: Uint8Array): Uint8Array {
  const ownsWholeBuffer = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength;
  return ownsWholeBuffer ? bytes : new Uint8Array(bytes);
}

/** First bytes as hex, for saying *why* something would not decode. A JPEG starts `ff d8 ff`. */
export function describeBytes(bytes: Uint8Array, count = 4): string {
  return Array.from(bytes.slice(0, count))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join(' ');
}
