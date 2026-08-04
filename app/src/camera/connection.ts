import { CAMERA_PORT, discoverCamera, saveLastHost } from './discovery';
import { decodeFrame } from './framing';
import type { CameraStatus, ConnectionState, PreviewFrame, StreamStats } from './types';

/**
 * The camera link.
 *
 * Owns discovery, the WebSocket, reconnection and link measurement. Deliberately free of React
 * so the transport can be reasoned about (and later swapped for the real camera, or for a
 * GPU-side renderer) without touching UI code.
 */

const INITIAL_BACKOFF_MS = 250;
const MAX_BACKOFF_MS = 5000;
/**
 * Consecutive failures before we throw away the cached address and scan again. The camera's
 * DHCP lease can move it, and retrying a stale address forever would look like a dead camera.
 */
const FAILURES_BEFORE_REDISCOVER = 3;
const STATS_INTERVAL_MS = 500;

export interface ConnectionCallbacks {
  onState?: (state: ConnectionState) => void;
  onFrame?: (frame: PreviewFrame) => void;
  onStatus?: (status: CameraStatus) => void;
  onStats?: (stats: StreamStats) => void;
  onHost?: (host: string | null) => void;
}

const EMPTY_STATS: StreamStats = {
  fps: 0,
  seq: 0,
  dropped: 0,
  gaps: 0,
  latencyMs: 0,
  kbPerSec: 0,
};

export class CameraConnection {
  private callbacks: ConnectionCallbacks;
  private ws: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private statsTimer: ReturnType<typeof setInterval> | null = null;

  private stopped = true;
  private host: string | null = null;
  private backoffMs = INITIAL_BACKOFF_MS;
  private consecutiveFailures = 0;
  private state: ConnectionState = 'idle';

  // Link measurement, reset per connection.
  private frameTimes: number[] = [];
  private byteTimes: { at: number; bytes: number }[] = [];
  private lastSeq = -1;
  private gaps = 0;
  private cameraDropped = 0;
  private minSkew: number | null = null;
  private latencyMs = 0;

  constructor(callbacks: ConnectionCallbacks = {}) {
    this.callbacks = callbacks;
  }

  /** Begin discovering and streaming. Safe to call when already running. */
  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.backoffMs = INITIAL_BACKOFF_MS;
    this.consecutiveFailures = 0;

    this.statsTimer = setInterval(() => this.emitStats(), STATS_INTERVAL_MS);
    void this.openConnection();
  }

  /** Tear everything down. Must be called on unmount or timers outlive the component. */
  stop(): void {
    this.stopped = true;
    this.clearReconnectTimer();

    if (this.statsTimer) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }

    if (this.ws) {
      // Drop handlers before closing: a close we asked for must not trigger a reconnect.
      this.ws.onopen = null;
      this.ws.onmessage = null;
      this.ws.onerror = null;
      this.ws.onclose = null;
      this.ws.close();
      this.ws = null;
    }

    this.setState('idle');
    this.callbacks.onStats?.(EMPTY_STATS);
  }

  /** Point at a specific address, skipping discovery. Used by the manual-entry fallback. */
  setHost(host: string): void {
    this.host = host.trim() || null;
    this.callbacks.onHost?.(this.host);
    this.consecutiveFailures = 0;
    this.backoffMs = INITIAL_BACKOFF_MS;

    if (this.stopped) {
      this.start();
      return;
    }

    // Force the current socket shut so the next attempt uses the new address immediately.
    this.clearReconnectTimer();
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.onerror = null;
      this.ws.close();
      this.ws = null;
    }
    void this.openConnection();
  }

  getHost(): string | null {
    return this.host;
  }

  // --- internals ---

  private async openConnection(): Promise<void> {
    if (this.stopped) return;

    if (!this.host) {
      this.setState('discovering');
      const found = await discoverCamera();
      if (this.stopped) return;

      if (!found) {
        this.scheduleReconnect();
        return;
      }

      this.host = found;
      this.callbacks.onHost?.(found);
      void saveLastHost(found);
    }

    this.setState(this.consecutiveFailures > 0 ? 'reconnecting' : 'connecting');

    const ws = new WebSocket(`ws://${this.host}:${CAMERA_PORT}/preview`);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    ws.onopen = () => {
      if (this.stopped) return;
      this.backoffMs = INITIAL_BACKOFF_MS;
      this.consecutiveFailures = 0;
      this.resetMeasurements();
      this.setState('streaming');
    };

    ws.onmessage = (event) => {
      if (this.stopped) return;
      if (typeof event.data === 'string') this.handleControl(event.data);
      else this.handleFrame(event.data as ArrayBuffer);
    };

    // onerror always precedes onclose for a failed socket; reconnecting is onclose's job alone,
    // otherwise a single failure schedules two attempts and the backoff halves every time.
    ws.onerror = () => {};

    ws.onclose = () => {
      if (this.stopped) return;
      this.ws = null;
      this.consecutiveFailures++;

      if (this.consecutiveFailures >= FAILURES_BEFORE_REDISCOVER) {
        this.host = null;
        this.callbacks.onHost?.(null);
      }

      this.scheduleReconnect();
    };
  }

  private handleFrame(buffer: ArrayBuffer): void {
    const frame = decodeFrame(buffer);
    if (!frame) return;

    const now = Date.now();

    if (this.lastSeq >= 0 && frame.seq !== this.lastSeq + 1) this.gaps++;
    this.lastSeq = frame.seq;

    // Camera timestamps are boot-relative, so this skew is meaningless in absolute terms. Its
    // *minimum* over the session is the best transit we have seen, and everything above that is
    // queueing. Reporting the excess is what makes "latency is growing" visible.
    const skew = now - frame.timestampMs;
    if (this.minSkew === null || skew < this.minSkew) this.minSkew = skew;
    this.latencyMs = skew - this.minSkew;

    this.frameTimes.push(now);
    this.byteTimes.push({ at: now, bytes: buffer.byteLength });

    // The payload is a view onto the received buffer. Nothing copies it: the renderer decodes
    // straight from these bytes.
    this.callbacks.onFrame?.({
      seq: frame.seq,
      timestampMs: frame.timestampMs,
      bytes: frame.payload,
    });
  }

  private handleControl(raw: string): void {
    let message: any;
    try {
      message = JSON.parse(raw);
    } catch {
      return; // malformed control traffic is not worth dropping the stream over
    }

    // Unknown message types are ignored by design, so the protocol can grow without breaking
    // older clients. docs/protocol.md §"Text: control messages".
    if (message?.t !== 'status') return;

    this.cameraDropped = message.dropped ?? 0;
    this.callbacks.onStatus?.(message as CameraStatus);
  }

  private emitStats(): void {
    const cutoff = Date.now() - 1000;
    while (this.frameTimes.length && this.frameTimes[0] < cutoff) this.frameTimes.shift();
    while (this.byteTimes.length && this.byteTimes[0].at < cutoff) this.byteTimes.shift();

    const bytes = this.byteTimes.reduce((total, entry) => total + entry.bytes, 0);

    this.callbacks.onStats?.({
      fps: this.frameTimes.length,
      seq: Math.max(0, this.lastSeq),
      dropped: this.cameraDropped,
      gaps: this.gaps,
      latencyMs: Math.round(this.latencyMs),
      kbPerSec: Math.round(bytes / 1024),
    });
  }

  private resetMeasurements(): void {
    // Must happen per connection: the camera's boot-relative clock restarts with it, which would
    // otherwise leave minSkew calibrated against a clock that no longer exists.
    this.frameTimes = [];
    this.byteTimes = [];
    this.lastSeq = -1;
    this.gaps = 0;
    this.cameraDropped = 0;
    this.minSkew = null;
    this.latencyMs = 0;
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;

    this.setState('reconnecting');
    this.clearReconnectTimer();

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.openConnection();
    }, this.backoffMs);

    this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private setState(state: ConnectionState): void {
    if (this.state === state) return;
    this.state = state;
    this.callbacks.onState?.(state);
  }
}
