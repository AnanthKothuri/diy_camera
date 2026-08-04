/** Shared types for the camera link. Mirrors docs/protocol.md. */

export type ConnectionState =
  | 'idle'
  | 'discovering'
  | 'connecting'
  | 'streaming'
  | 'reconnecting';

/** Exposure settings the camera reports. MVP 1 is read-only. */
export interface CameraState {
  iso: number;
  shutter: string;
  aperture: string;
  mode: string;
}

/** Payload of the `{"t":"status"}` control message. */
export interface CameraStatus {
  seq: number;
  fps: number;
  /** Frames the *camera* chose to drop because the link was behind. Cumulative since connect. */
  dropped: number;
  state: CameraState;
}

/** Link health, measured on this end. Rendered by the HUD. */
export interface StreamStats {
  /**
   * Frames per second *received*, over a one-second sliding window.
   *
   * Not the same as frames painted — the renderer drops frames it cannot keep up with, and the
   * difference between the two is the whole point of showing both. See Viewfinder.
   */
  fps: number;
  /** Sequence number of the most recent frame received. */
  seq: number;
  /** Frames the camera dropped (from its status messages) — not measurable from this side. */
  dropped: number;
  /** Sequence discontinuities seen here. Should track `dropped`; a divergence means WiFi loss. */
  gaps: number;
  /**
   * Excess latency in ms above the best transit time seen this session.
   *
   * Camera timestamps are boot-relative, so absolute latency is not computable without a clock
   * sync we deliberately do not do. What matters instead is whether latency *grows*: flat means
   * healthy, steadily rising means frames are being buffered somewhere and the viewfinder is
   * drifting into the past. Absolute latency is read off the burned-in counter with your eyes.
   */
  latencyMs: number;
  /** Throughput, to tell a slow link apart from a slow phone. */
  kbPerSec: number;
}

export interface PreviewFrame {
  seq: number;
  timestampMs: number;
  /**
   * The JPEG exactly as the camera sent it — a view onto the received buffer, never copied.
   *
   * This used to be a `data:image/jpeg;base64,...` string, because <Image> could not be given
   * anything else. That cost a base64 encode and a multi-megabyte string allocation on every
   * frame, on the JS thread, purely to satisfy the renderer. Skia takes the bytes directly, so
   * the whole step is gone.
   */
  bytes: Uint8Array;
}
