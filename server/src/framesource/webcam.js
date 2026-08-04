import { spawn } from 'node:child_process';

import sharp from 'sharp';

import { drawText, fillRect } from './overlay.js';

/**
 * Live frames from a real camera, via ffmpeg.
 *
 * The point of this source is not the webcam itself — it is real *photons*. The test pattern is
 * synthetic and low-entropy, which makes JPEG encoding cheap and frame sizes small and uniform.
 * Real optical data is noisy and detailed, so frames get bigger and less predictable, and the
 * link has to cope with that variance. Better to learn how the pipeline behaves on real images
 * now than to discover it when a sensor is also new and possibly broken.
 *
 * ffmpeg emits raw RGB rather than MJPEG deliberately, so frames go through exactly the same
 * overlay-and-encode path as the test pattern. That keeps the burned-in counter working (so
 * latency stays measurable) and means the JPEG encode cost we measure is our encoder on real
 * image entropy, not ffmpeg's.
 */

/**
 * A camera free-runs at its own rate while the controller samples it — which is how real image
 * sensors work, and why this source hands back whatever the most recent complete frame is rather
 * than trying to synchronise with the broadcast loop.
 */
/**
 * ffmpeg's implicit avfoundation default is 29.97fps (an NTSC rate), which Mac cameras reject
 * outright — they advertise exactly 15 and 30. Requesting 30 explicitly is what makes this work
 * on a stock Mac; override with --capture-fps if a device disagrees.
 */
const DEFAULT_CAPTURE_FPS = 30;

export function createWebcam({
  width,
  height,
  quality,
  fps,
  device = '0',
  captureFps,
  captureSize,
  caption,
}) {
  const inputFps = captureFps ?? DEFAULT_CAPTURE_FPS;
  // Pin the *output* rate to what we actually broadcast. Without this ffmpeg free-runs: measured
  // at ~600fps on a stock Mac, which is 550 MB/s of raw RGB into a 64 KB pipe. Node cannot drain
  // that, so ffmpeg blocks on write and every frame that does arrive is enormously stale — the
  // viewfinder freezes while the caption composited on top keeps counting, which makes it look
  // like a rendering bug when it is nothing of the kind.
  //
  // Same lesson as the network and the renderer: never let a fast producer queue into a slow
  // consumer. Here the fix belongs at the producer, because the pipe cannot be told to drop.
  //
  // Aim modestly *above* the broadcast rate rather than exactly at it. Matching them exactly
  // costs ~15% of frames: the two clocks drift, and any tick that lands before the next capture
  // finds nothing new and is skipped. Half again as fast keeps a fresh frame always waiting,
  // capped at what the camera can actually deliver.
  const outputFps = fps ? Math.min(inputFps, Math.ceil(fps * 1.5)) : inputFps;
  const frameBytes = width * height * 3;

  let latest = null;
  let framesReceived = 0;
  let lastServed = -1;
  let pending = [];
  let pendingBytes = 0;
  let stderrTail = '';
  let fatal = null;

  const args = [
    '-hide_banner',
    '-loglevel', 'error',
    '-f', 'avfoundation',
    '-framerate', String(inputFps),
    // Ask the device for a specific mode instead of taking whatever it opens with.
    //
    // Without this, ffmpeg accepts the camera's default, and on this Mac that default is
    // *square* (1552x1552) — a Continuity Camera mode. Scaled into a 16:9 frame that left 44% of
    // every transmitted frame as black pillarbox, and the actual picture was a small square in
    // the middle. It looked like a soft, low-resolution preview; it was really a correct preview
    // of the wrong capture mode. Nothing reported it because nothing was failing.
    //
    // If a device does not support the requested mode, ffmpeg refuses and lists the ones it does,
    // which the exit handler below surfaces. Failing loudly beats silently capturing a square.
    '-video_size', String(captureSize ?? `${width}x${height}`),
    '-i', String(device),
    // Letterbox rather than stretch. A preview with the wrong geometry would quietly mislead
    // every judgement about the lens and framing that this source exists to support.
    '-vf', `scale=${width}:${height}:force_original_aspect_ratio=decrease,` +
           `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:black`,
    '-pix_fmt', 'rgb24',
    '-fps_mode', 'cfr',
    '-r', String(outputFps),
    '-f', 'rawvideo',
    '-',
  ];

  const proc = spawn('ffmpeg', args);

  proc.stdout.on('data', (chunk) => {
    pending.push(chunk);
    pendingBytes += chunk.length;

    // The pipe delivers arbitrary chunk boundaries; frames are a fixed size, so slice them out
    // as they complete and keep the remainder for next time.
    while (pendingBytes >= frameBytes) {
      const buf = pending.length === 1 ? pending[0] : Buffer.concat(pending, pendingBytes);

      // Copy, because nextFrame draws the caption into its working buffer and must never write
      // through into the bytes ffmpeg is still filling.
      latest = Buffer.from(buf.subarray(0, frameBytes));
      framesReceived++;

      const rest = buf.subarray(frameBytes);
      pending = rest.length ? [Buffer.from(rest)] : [];
      pendingBytes = rest.length;
    }
  });

  proc.stderr.on('data', (chunk) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-800);
  });

  // Insurance against the above regressing silently. A flooded pipe presents as a frozen picture
  // with perfectly healthy statistics, which is close to undiagnosable from the phone — so if
  // ffmpeg ever ignores -r again, make it say so here.
  let warnedRunaway = false;
  let lastCheckAt = Date.now();
  let lastCheckCount = 0;

  const rateWatch = setInterval(() => {
    const now = Date.now();
    const rate = ((framesReceived - lastCheckCount) * 1000) / (now - lastCheckAt);
    lastCheckCount = framesReceived;
    lastCheckAt = now;

    if (!warnedRunaway && rate > outputFps * 2) {
      warnedRunaway = true;
      console.warn(
        `[webcam] ffmpeg is delivering ~${rate.toFixed(0)}fps against a requested ${outputFps}. ` +
          'The pipe will back up and the image will appear frozen while the frame counter keeps ' +
          'climbing. Check the -r / -fps_mode arguments.'
      );
    }
  }, 2000);
  rateWatch.unref(); // must never hold the process open on its own

  proc.on('error', (err) => {
    fatal =
      err.code === 'ENOENT'
        ? 'ffmpeg not found. Install it with: brew install ffmpeg'
        : `ffmpeg failed to start: ${err.message}`;
  });

  proc.on('exit', (code) => {
    if (code === 0 || fatal) return;
    fatal =
      `ffmpeg exited (code ${code}).\n\n${stderrTail.trim()}\n\n` +
      'Common causes, in order of likelihood:\n' +
      '  - unsupported capture size: we request the preview size by default, and ffmpeg lists ' +
      'the modes the device does support above — pick one with --capture-size=1920x1080\n' +
      '  - unsupported capture rate: those same modes list their rates, ' +
      'so pick one with --capture-fps=15\n' +
      '  - wrong device index: list them with  ' +
      'ffmpeg -f avfoundation -list_devices true -i ""  then pass --device=N\n' +
      '  - camera permission: System Settings > Privacy & Security > Camera, for the terminal ' +
      'running this server';
  });

  const frame = Buffer.allocUnsafe(frameBytes);

  /**
   * Count the uniformly-black rows or columns at both edges of a frame.
   *
   * We measure the *symptom* rather than asking ffmpeg what the camera's native size is, because
   * the symptom is what actually costs anything and it needs no extra process, no ffprobe
   * dependency, and no parsing of a log line that `-loglevel error` suppresses anyway.
   */
  const countBlackBands = (buf, horizontal) => {
    const outer = horizontal ? height : width;
    const inner = horizontal ? width : height;

    const bandIsBlack = (index) => {
      for (let k = 0; k < inner; k++) {
        const i = (horizontal ? index * width + k : k * width + index) * 3;
        // Not exactly zero: JPEG-sourced capture and sensor noise leave a few levels of dither
        // in what the pad filter wrote as black.
        if (buf[i] > 8 || buf[i + 1] > 8 || buf[i + 2] > 8) return false;
      }
      return true;
    };

    let leading = 0;
    while (leading < outer / 2 && bandIsBlack(leading)) leading++;
    let trailing = 0;
    while (trailing < outer / 2 && bandIsBlack(outer - 1 - trailing)) trailing++;
    return leading + trailing;
  };

  /**
   * Say so, loudly, when the camera's aspect ratio does not match the requested frame.
   *
   * This went unnoticed for a whole milestone: a 16:9 camera scaled into a 4:3 frame spent 25% of
   * every transmitted frame on black bars, and then the phone cropped them straight back off. The
   * visible picture was a 360-line image stretched over a 1179-pixel-tall screen. Nothing was
   * broken, nothing was logged, and the result just looked soft.
   */
  const reportLetterbox = (buf, w, h) => {
    const blackRows = countBlackBands(buf, true);
    const blackCols = countBlackBands(buf, false);
    if (blackRows === 0 && blackCols === 0) return;

    const wasted = blackRows > 0 ? blackRows / h : blackCols / w;
    const usable = blackRows > 0 ? `${w}x${h - blackRows}` : `${w - blackCols}x${h}`;
    console.warn(
      `[camera] Aspect mismatch: ${(wasted * 100).toFixed(0)}% of every frame is black bars ` +
        `(${blackRows > 0 ? `${blackRows}px of rows` : `${blackCols}px of columns`}).\n` +
        `[camera]   Real picture is only ${usable}, and bandwidth is being spent on the bars.\n` +
        `[camera]   Set --width/--height to your camera's aspect ratio to recover it.`
    );
  };

  let checkedLetterbox = false;

  return {
    name: 'webcam',

    /**
     * Reports a dead capture process even when nobody is watching. Without this a broken camera
     * looks like a perfectly healthy server right up until a phone connects and gets nothing.
     */
    checkHealth() {
      if (fatal) throw new Error(fatal);
    },

    async nextFrame(seq, timestampMs) {
      if (fatal) throw new Error(fatal);

      // Nothing captured yet — the camera takes a moment to warm up.
      if (!latest) return null;

      // The broadcast loop can outrun the camera. Sending the same frame twice would waste
      // bandwidth and, worse, make the phone's frame counter advance while the image sat still,
      // which would corrupt exactly the latency reading this overlay exists to provide.
      if (framesReceived === lastServed) return null;
      lastServed = framesReceived;

      latest.copy(frame);

      // Checked once, on real pixels, before anything is drawn over them.
      if (!checkedLetterbox) {
        checkedLetterbox = true;
        reportLetterbox(frame, width, height);
      }

      if (caption) drawCaption(frame, width, height, seq, timestampMs);

      return sharp(frame, { raw: { width, height, channels: 3 } }).jpeg({ quality }).toBuffer();
    },

    stop() {
      clearInterval(rateWatch);
      proc.kill('SIGKILL');
    },
  };
}

/** Same caption as the test pattern, so latency is read the same way whatever the source. */
function drawCaption(buf, width, height, seq, timestampMs) {
  const stripHeight = 40;
  const scale = 4;
  const text = `#${String(seq).padStart(6, '0')}  t=${String(timestampMs).padStart(8, '0')}ms`;

  fillRect(buf, width, height, 0, height - stripHeight, width, stripHeight, [0, 0, 0], 0.65);
  drawText(buf, width, height, text, 10, height - stripHeight + 6, scale, [0, 255, 102]);
}
