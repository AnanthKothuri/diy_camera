import { CAMERA_PORT } from './discovery';

/**
 * The RAW capture path — independent of the preview stream, exactly as on a real camera where
 * the EVF never sees RAW and the shutter press never interrupts live view.
 *
 * MVP 1 deliberately stops at "we received it and it is the size and shape we expected". Nothing
 * here demosaics: that is the phone-side image pipeline, and it is the next milestone, not this
 * one. What this proves is that pressing the shutter produces real sensor data on the phone
 * without disturbing the viewfinder.
 */

export interface CaptureResult {
  bytes: number;
  durationMs: number;
  metadata: CaptureMetadata | null;
}

export interface CaptureMetadata {
  iso: number;
  shutter: string;
  aperture: string;
  width: number;
  height: number;
  bitDepth: number;
  blackLevel: number;
  whiteLevel: number;
  cfa: string;
  timestamp: number;
}

export async function captureRaw(host: string): Promise<CaptureResult> {
  const startedAt = Date.now();

  const response = await fetch(`http://${host}:${CAMERA_PORT}/capture`, { method: 'POST' });
  if (!response.ok) throw new Error(`Capture failed: HTTP ${response.status}`);

  // Exposure settings travel in a header so a client can record the shot without parsing the
  // binary. docs/protocol.md §"POST /capture".
  let metadata: CaptureMetadata | null = null;
  const raw = response.headers.get('X-Camera-Metadata');
  if (raw) {
    try {
      metadata = JSON.parse(raw) as CaptureMetadata;
    } catch {
      metadata = null; // a capture with unreadable metadata is still a valid capture
    }
  }

  // .blob() rather than .arrayBuffer(): we only need the size here, and pulling several MB of
  // sensor data through the bridge to count its bytes would be a pointless copy.
  const blob = await response.blob();

  return { bytes: blob.size, durationMs: Date.now() - startedAt, metadata };
}

/** Expected payload size for a capture, from its metadata — header plus one u16 per photosite. */
export function expectedBytes(metadata: CaptureMetadata): number {
  const RAW_HEADER_SIZE = 32;
  return RAW_HEADER_SIZE + metadata.width * metadata.height * 2;
}

/**
 * A real photo, at whatever resolution the camera's own ISP can produce — not the downscaled
 * preview stream. See docs/protocol.md §"POST /capture/still": this is deliberately not raw
 * Bayer (the phone has no RAW ISP yet), just full-resolution and already demosaiced.
 */
export interface StillMetadata {
  iso: number;
  shutter: string;
  width: number;
  height: number;
}

export interface StillCapture {
  bytes: Uint8Array;
  metadata: StillMetadata | null;
  durationMs: number;
}

export async function captureStill(host: string): Promise<StillCapture> {
  const startedAt = Date.now();

  const response = await fetch(`http://${host}:${CAMERA_PORT}/capture/still`, { method: 'POST' });
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`Still capture failed: HTTP ${response.status}${detail ? ` — ${detail}` : ''}`);
  }

  let metadata: StillMetadata | null = null;
  const raw = response.headers.get('X-Camera-Metadata');
  if (raw) {
    try {
      metadata = JSON.parse(raw) as StillMetadata;
    } catch {
      metadata = null; // a capture with unreadable metadata is still a valid capture
    }
  }

  const buffer = await response.arrayBuffer();
  return { bytes: new Uint8Array(buffer), metadata, durationMs: Date.now() - startedAt };
}
