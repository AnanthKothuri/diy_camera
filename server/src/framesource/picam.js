import { spawn } from 'node:child_process';

/**
 * Live frames from the Pi's own camera module (IMX477 HQ Camera), via a picamera2 helper.
 *
 * Node has no libcamera bindings, so a Python helper (picam_helper.py) is the standard way
 * anything outside Python drives a Pi camera — the same shape as webcam.js's ffmpeg child
 * process. That helper owns the only open handle to the sensor: libcamera allows exactly one
 * owner, so this source and the helper must be started and stopped as a pair.
 *
 * Frames arrive on stdout as a concatenated MJPEG byte stream (JPEG after JPEG, no envelope),
 * because the helper's own JpegEncoder (libjpeg-turbo) already did the encode in the process
 * that had the frame in memory. Re-encoding raw RGB in Node with sharp — webcam.js's approach,
 * fine on a Mac's CPU — would cost noticeably more on this board, for no benefit.
 *
 * A second, independent channel (fd 3 out, stdin in) carries on-demand full-resolution still
 * captures — see captureStill(). It never competes with the preview stream on stdout, and the
 * helper keeps the same one camera handle open for both; that is the whole reason this and the
 * still capture share a process instead of being two.
 *
 * --caption is not supported here yet: it requires pixel access to composite text, which this
 * source deliberately never has (see above). testpattern and webcam already cover that debug aid.
 */

const HELPER = new URL('./picam_helper.py', import.meta.url).pathname;

const SOI = Buffer.from([0xff, 0xd8]);
const EOI = Buffer.from([0xff, 0xd9]);

// Measured ~0.4s for switch-mode + full-res encode on this hardware; generous margin since this
// is local IPC, not a network round trip — a capture that blows through this is stuck, not slow.
const CAPTURE_TIMEOUT_MS = 8000;

export function createPicam({ width, height, quality, fps, caption }) {
  if (caption) {
    console.warn('[picam] --caption is not supported on this source yet; ignoring.');
  }

  let latest = null;
  let framesReceived = 0;
  let lastServed = -1;
  let buffered = Buffer.alloc(0);
  let stderrTail = '';
  let fatal = null;
  let exited = false;

  let captureBuffer = Buffer.alloc(0);
  let pendingCapture = null; // { resolve, reject, timer }

  // No -u: it swaps sys.stdout.buffer for a raw, unbuffered io.FileIO, which picamera2's
  // FileOutput rejects (it requires io.BufferedIOBase). Not needed anyway — FileOutput calls
  // flush() after every single frame, so nothing sits in Python's buffer waiting to be written.
  //
  // stdio[3] is the extra pipe still-capture responses arrive on; stdin carries the "CAPTURE"
  // command the other way.
  const proc = spawn(
    'python3',
    [HELPER, '--width', String(width), '--height', String(height), '--fps', String(fps), '--quality', String(quality)],
    { stdio: ['pipe', 'pipe', 'pipe', 'pipe'] }
  );

  proc.stdout.on('data', (chunk) => {
    buffered = buffered.length ? Buffer.concat([buffered, chunk]) : chunk;

    for (;;) {
      const start = buffered.indexOf(SOI);
      if (start < 0) {
        // No frame start anywhere in what's buffered. Keep only a possible dangling first byte
        // of a marker split across this chunk boundary — everything else here cannot be part
        // of a real frame.
        buffered = buffered.length > 1 ? buffered.subarray(buffered.length - 1) : buffered;
        return;
      }
      if (start > 0) buffered = buffered.subarray(start); // drop any preamble before the first SOI

      const end = buffered.indexOf(EOI, 2);
      if (end < 0) return; // frame still arriving

      latest = Buffer.from(buffered.subarray(0, end + 2));
      framesReceived++;
      buffered = buffered.subarray(end + 2);
    }
  });

  // Framing: <4B LE metadata length><metadata JSON><4B LE JPEG length><JPEG bytes>. Fixed-size
  // length prefixes rather than a delimiter because the payload is arbitrary binary — a JPEG can
  // legitimately contain any byte sequence, so nothing found inside it can be trusted as an
  // end marker the way the preview stream's SOI/EOI can.
  proc.stdio[3].on('data', (chunk) => {
    captureBuffer = captureBuffer.length ? Buffer.concat([captureBuffer, chunk]) : chunk;

    for (;;) {
      if (captureBuffer.length < 4) return;
      const metaLen = captureBuffer.readUInt32LE(0);
      if (captureBuffer.length < 4 + metaLen + 4) return;
      const jpegLen = captureBuffer.readUInt32LE(4 + metaLen);
      const total = 4 + metaLen + 4 + jpegLen;
      if (captureBuffer.length < total) return;

      const metaBytes = captureBuffer.subarray(4, 4 + metaLen);
      const jpegBytes = Buffer.from(captureBuffer.subarray(4 + metaLen + 4, total));
      captureBuffer = captureBuffer.subarray(total);

      const pending = pendingCapture;
      pendingCapture = null;
      if (!pending) continue; // nothing waiting for this — captures are strictly one at a time

      clearTimeout(pending.timer);
      let metadata;
      try {
        metadata = JSON.parse(metaBytes.toString('utf8'));
      } catch {
        pending.reject(new Error('picam helper sent unparseable capture metadata'));
        continue;
      }
      if (metadata.error) {
        pending.reject(new Error(`Still capture failed: ${metadata.error}`));
        continue;
      }
      pending.resolve({ jpeg: jpegBytes, metadata });
    }
  });

  proc.stderr.on('data', (chunk) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-800);
  });

  proc.on('error', (err) => {
    fatal =
      err.code === 'ENOENT'
        ? 'python3 not found on this machine.'
        : `picam helper failed to start: ${err.message}`;
  });

  proc.on('exit', (code) => {
    exited = true;
    if (pendingCapture) {
      clearTimeout(pendingCapture.timer);
      pendingCapture.reject(new Error('picam helper exited during a still capture'));
      pendingCapture = null;
    }
    if (code === 0 || fatal) return;
    fatal =
      `picam helper exited (code ${code}).\n\n${stderrTail.trim()}\n\n` +
      'Common causes:\n' +
      '  - no camera module detected: check with rpicam-hello --list-cameras\n' +
      '  - camera already claimed by another process (only one process may hold it at a time —\n' +
      '    including a leftover copy of this helper from an unclean shutdown)\n' +
      '  - picamera2 not installed for this python3: sudo apt install python3-picamera2';
  });

  return {
    name: 'picam',

    /**
     * Reports a dead capture process even when nobody is watching, same reasoning as webcam.js:
     * a broken camera should look broken from boot, not only once a phone connects and gets
     * nothing.
     */
    checkHealth() {
      if (fatal) throw new Error(fatal);
    },

    async nextFrame() {
      if (fatal) throw new Error(fatal);

      // Nothing captured yet — the sensor and 3A (exposure/AWB) are still settling.
      if (!latest) return null;

      // The broadcast loop can outrun the camera. Serving the same frame twice would waste
      // bandwidth and advance the phone's frame counter over a picture that hasn't changed.
      if (framesReceived === lastServed) return null;
      lastServed = framesReceived;

      return latest;
    },

    /**
     * One full-resolution, fully processed (demosaiced, colour-corrected) JPEG straight off the
     * sensor's own ISP — not raw Bayer. See picam_helper.py's handle_capture for why: this is
     * viewable today with no phone-side RAW pipeline, which is real, separate work.
     *
     * The live preview keeps running underneath; see handle_capture for how.
     */
    captureStill() {
      if (fatal) return Promise.reject(new Error(fatal));
      if (exited) return Promise.reject(new Error('picam helper is not running'));
      if (pendingCapture) return Promise.reject(new Error('A capture is already in progress'));

      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingCapture = null;
          reject(new Error('Still capture timed out'));
        }, CAPTURE_TIMEOUT_MS);

        pendingCapture = { resolve, reject, timer };
        proc.stdin.write('CAPTURE\n');
      });
    },

    stop() {
      proc.kill('SIGTERM'); // gives the helper a chance to release the camera cleanly
      setTimeout(() => {
        if (!exited) proc.kill('SIGKILL');
      }, 1500).unref();
    },
  };
}
