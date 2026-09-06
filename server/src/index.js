import http from 'node:http';
import os from 'node:os';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';

import { packFrame } from './framing.js';
import { createFrameSource, availableSources } from './framesource/index.js';
import { captureRaw } from './capture.js';
import { cameraTimestamp, snapshot } from './state.js';

/**
 * Mock camera.
 *
 * Stands in for the camera body over WiFi and emits byte-for-byte what real firmware must emit.
 * Anywhere a shortcut would be easy in Node but impossible or wasteful on an embedded SoC, this
 * takes the embedded-realistic option instead — see docs/protocol.md §"Design constraints".
 */

const argv = parseArgs(process.argv.slice(2));
const config = {
  port: argv.port ?? 8080,
  fps: argv.fps ?? 20,
  // 16:9 at 720p. Not arbitrary: it is the native aspect of every webcam and phone sensor likely
  // to be on the other end, so nothing is spent on letterbox bars, and it is the aspect a phone
  // held in landscape actually wants. The previous 640x480 default meant a 16:9 camera was
  // letterboxed into 4:3 (a quarter of each frame black), then cropped back by the app — leaving
  // 360 real lines to cover a 1179-pixel-tall screen. Measured cost of the change: 2.46 → 5.27
  // Mbps, at 19.8fps with zero dropped frames.
  width: argv.width ?? 1280,
  height: argv.height ?? 720,
  quality: argv.quality ?? 70,
  source: argv.source ?? 'testpattern',
  rawWidth: argv['raw-width'] ?? 2048,
  rawHeight: argv['raw-height'] ?? 1536,
  // webcam only: avfoundation device index, and an optional capture rate to force when the
  // camera's default mode is not one ffmpeg picks well.
  device: argv.device ?? 0,
  captureFps: argv['capture-fps'] ?? null,
  // Capture mode to request from the device. Defaults to the preview size; override when the
  // camera does not offer that exact mode (ffmpeg lists the ones it does on failure).
  captureSize: argv['capture-size'] ?? null,
  // Burn the frame counter and camera clock into the image. Off by default so the viewfinder
  // shows a clean picture — but kept, because reading that counter against the app's own is what
  // distinguishes "the picture is stale" from "the app is not repainting", and those two failures
  // are otherwise indistinguishable from the phone.
  caption: argv.caption === true,
};

const source = createFrameSource(config.source, config);

const app = express();
app.use((req, res, next) => {
  // The camera serves one trusted client on a LAN and holds nothing worth protecting. Permissive
  // CORS costs nothing and lets you debug from a desktop browser alongside the phone.
  res.set('Access-Control-Allow-Origin', '*');
  next();
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/preview' });

/** Per-connection bookkeeping. `dropped` is what makes link quality visible to the phone. */
const clients = new Map();

let seq = 0;
let lastFrameSize = 0;
const sendTimes = [];

// --- HTTP ---

app.get('/status', (req, res) => {
  res.json({
    device: 'diy-camera-mock',
    protocol: 1,
    streaming: clients.size > 0,
    clients: clients.size,
    preview: { width: config.width, height: config.height, fps: config.fps, format: 'jpeg' },
    state: snapshot(),
  });
});

// Debug aid only — the app never calls this. It makes the frame source testable in a browser
// without needing a WebSocket client, which is the fastest way to isolate "is the generator
// broken" from "is the transport broken".
app.get('/preview.jpg', async (req, res, next) => {
  try {
    // Note: with a live source this consumes the pending frame, so hitting this endpoint while
    // streaming steals the occasional frame from the WebSocket. Fine for a debug aid.
    const jpeg = await source.nextFrame(seq, cameraTimestamp());
    if (!jpeg) {
      res.status(503).type('text/plain').send('No frame available yet — camera still warming up.');
      return;
    }
    res.type('image/jpeg').send(jpeg);
  } catch (err) {
    next(err);
  }
});

app.post('/capture', (req, res) => {
  const { buffer, metadata } = captureRaw({
    width: config.rawWidth,
    height: config.rawHeight,
    timestampMs: cameraTimestamp(),
    state: snapshot(),
  });

  res
    .type('application/octet-stream')
    .set('X-Camera-Metadata', JSON.stringify(metadata))
    .set('Access-Control-Expose-Headers', 'X-Camera-Metadata')
    .send(buffer);
});

// A real, additional capability of this specific camera — not part of the RAW spec above. See
// docs/protocol.md §"POST /capture/still". Only a frame source that owns real hardware can serve
// this, so it is optional per source rather than wired into every one of them.
app.post('/capture/still', async (req, res, next) => {
  if (!source.captureStill) {
    res
      .status(501)
      .type('text/plain')
      .send(`Frame source "${config.source}" does not support full-resolution still capture.`);
    return;
  }

  try {
    const { jpeg, metadata } = await source.captureStill();
    res
      .type('image/jpeg')
      .set('X-Camera-Metadata', JSON.stringify(metadata))
      .set('Access-Control-Expose-Headers', 'X-Camera-Metadata')
      .send(jpeg);
  } catch (err) {
    next(err);
  }
});

// --- WebSocket preview stream ---

wss.on('connection', (ws, req) => {
  clients.set(ws, { dropped: 0, sent: 0, connectedAt: Date.now() });
  console.log(`[preview] client connected from ${req.socket.remoteAddress} (${clients.size} total)`);

  ws.on('close', () => {
    const stats = clients.get(ws);
    clients.delete(ws);
    console.log(
      `[preview] client disconnected — sent ${stats?.sent ?? 0}, dropped ${stats?.dropped ?? 0} ` +
        `(${clients.size} remaining)`
    );
  });

  ws.on('error', (err) => console.warn('[preview] socket error:', err.message));
});

/**
 * Generate one frame and fan it out.
 *
 * Encoded once, sent many: JPEG encoding is the expensive part and it does not depend on which
 * client receives it.
 */
async function broadcastFrame() {
  // Before the early return, so a dead camera is reported whether or not anyone is connected.
  source.checkHealth?.();

  if (clients.size === 0) return; // nobody watching — don't burn CPU on frames nobody sees

  const timestamp = cameraTimestamp();
  const jpeg = await source.nextFrame(seq, timestamp);

  // A live source free-runs and may have nothing new since the last tick. Skip without consuming
  // a sequence number: seq gaps mean dropped frames, and inventing one here would show up on the
  // phone as link trouble that never happened.
  if (!jpeg) return;

  const packet = packFrame(jpeg, seq, timestamp);
  lastFrameSize = packet.length;

  for (const [ws, stats] of clients) {
    if (ws.readyState !== WebSocket.OPEN) continue;

    // Drop, never queue. If the link is already behind, adding another frame only makes the
    // viewfinder staler — and over WiFi this is routine, not an edge case.
    // docs/protocol.md §"Backpressure".
    if (ws.bufferedAmount > 2 * lastFrameSize) {
      stats.dropped++;
      continue;
    }

    ws.send(packet);
    stats.sent++;
  }

  seq = (seq + 1) >>> 0;
  trackSendRate();
}

function trackSendRate() {
  const now = Date.now();
  sendTimes.push(now);
  while (sendTimes.length && now - sendTimes[0] > 1000) sendTimes.shift();
}

function measuredFps() {
  return Number(sendTimes.length.toFixed(1));
}

/**
 * Self-rescheduling rather than setInterval: frame generation is async, and setInterval would
 * happily start a second one before the first finished, stacking work until the process falls
 * over. This paces itself to whatever the machine can actually sustain.
 */
async function frameLoop() {
  const interval = 1000 / config.fps;
  let consecutiveErrors = 0;

  for (;;) {
    const start = Date.now();
    try {
      await broadcastFrame();
      consecutiveErrors = 0;
    } catch (err) {
      // A source that cannot produce frames is not something to retry quietly forever — with a
      // real camera it means a permission or hardware problem, and a server that keeps running
      // while silently delivering nothing is far harder to diagnose than one that stops and says
      // why.
      if (consecutiveErrors === 0) console.error(`\n[preview] ${err.message}\n`);
      if (++consecutiveErrors >= 3) {
        console.error('[preview] frame source is not producing frames — shutting down.');
        shutdown(1);
      }
    }
    const elapsed = Date.now() - start;
    await sleep(Math.max(0, interval - elapsed));
  }
}

function shutdown(code = 0) {
  source.stop?.(); // live sources hold a child process that would otherwise outlive us
  process.exit(code);
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

/** Camera state, decoupled from the frame rate so it costs nothing per frame. */
function statusLoop() {
  setInterval(() => {
    if (clients.size === 0) return;
    for (const [ws, stats] of clients) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      ws.send(
        JSON.stringify({
          t: 'status',
          seq,
          fps: measuredFps(),
          dropped: stats.dropped,
          state: snapshot(),
        })
      );
    }
  }, 500);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --- boot ---

server.listen(config.port, '0.0.0.0', () => {
  const addresses = lanAddresses();
  console.log('');
  console.log('  DIY Camera — mock body');
  const sourceLabel =
    config.source === 'webcam' ? `webcam(device ${config.device})` : config.source;
  console.log(`  source ${sourceLabel}   preview ${config.width}x${config.height} @ ${config.fps}fps   raw ${config.rawWidth}x${config.rawHeight}`);
  console.log('');
  if (addresses.length === 0) {
    console.log('  No LAN address found — is WiFi on? The phone cannot reach a loopback-only server.');
  } else {
    // Printed prominently because it is the one thing you need to type into the phone the first
    // time; every run after that the app remembers it.
    for (const addr of addresses) console.log(`  http://${addr}:${config.port}`);
  }
  console.log('');
  console.log(`  sources available: ${availableSources().join(', ')}`);
  console.log('');

  frameLoop();
  statusLoop();
});

function lanAddresses() {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter((iface) => iface && iface.family === 'IPv4' && !iface.internal)
    .map((iface) => iface.address);
}

function parseArgs(args) {
  const out = {};
  for (const arg of args) {
    const match = /^--([\w-]+)(?:=(.*))?$/.exec(arg);
    if (!match) continue;
    const [, key, value] = match;
    if (value === undefined) out[key] = true;
    else out[key] = /^\d+$/.test(value) ? Number(value) : value;
  }
  return out;
}
