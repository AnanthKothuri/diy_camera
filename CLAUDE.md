# DIY Camera

An interchangeable-lens digital camera whose computing lives on a phone. The camera carries
optics, sensor, controls and its own WiFi radio; the phone does live view, RAW processing,
storage and editing. The phone is the camera's OS, not the camera. Full narrative/rationale is
in `README.md` (long, detailed — read it for "why", this file is for orientation).

## Repo layout

| | |
|---|---|
| `server/` | Mock camera (Node). Emits byte-for-byte what real firmware must emit. `framesource/` is a registry (testpattern default, webcam via ffmpeg) — swapping in real hardware means adding one file here. |
| `app/` | Expo React Native app (**SDK 54 — see app/AGENTS.md, do not upgrade**). Finds the camera, renders live view, applies the look. |
| `docs/protocol.md` | **The specification.** The camera⇄phone wire contract. Mock and app are both implementations of this; it is authoritative over either. |

Three files must change together (they describe the same bytes from three directions):
`server/src/framing.js`, `app/src/camera/framing.ts`, `docs/protocol.md`.

## Non-negotiable design rules

- **No base64, ever, on the wire.** Binary frames only — base64 costs a constrained camera SoC
  ~33% of WiFi bandwidth. The phone decodes JPEG bytes straight off the socket via
  `Skia.Image.MakeImageFromEncoded`.
- **Drop frames, never queue them.** Backpressure anywhere (WS send buffer, image decode, an
  ffmpeg pipe) must drop the stale frame rather than buffer — buffering makes latency grow
  unboundedly. This exact bug has recurred three times in three different queues; reach for
  this rule first whenever a fast producer feeds a slower consumer.
- **Preview and capture are independent paths**, mirroring a real mirrorless camera: the EVF
  never sees RAW. Live view is a downscaled JPEG stream; `/capture` returns full-res undemosaiced
  Bayer data (see `docs/protocol.md`).
- **Every spatial style parameter (grain size, vignette radius, etc.) is a fraction of the
  frame, never pixels** — otherwise it looks right in the 720p preview and vanishes/breaks at
  real sensor resolution.
- **The viewfinder never crops** — it letterboxes. Cover-fit would show a different picture than
  what gets captured.
- Expo native modules: always `npx expo install`, never plain `npm install` (Expo Go ships fixed
  builds; a version mismatch fails only on-device, not in the terminal).

## Style pipeline (MVP 2)

`app/src/style/` is plain TypeScript, no React/Skia/react-native imports (only `render.ts`
touches Skia) — this is what makes `npm run test:style` (`node --test`) possible for numeric
colour code that would otherwise fail as "the picture looks a bit wrong."

Recipe (JSON) → baked into a **65³ LUT** (33³ was tried and measured insufficient — see README
for the error-analysis writeup) → one GPU shader pass, live in the viewfinder; the same shader
renders both the preview (`drawStyled`) and the export (`renderToBytes` calls `drawStyled`), so
what you see is structurally what you get. Capture bakes the recipe into real JPEG bytes plus a
`.recipe.json` sidecar; re-export from the sidecar is non-destructive.

`style/fuji.ts` is the only file that knows Fujifilm film-sim naming exists — it converts Fuji's
settings vocabulary into this project's own physical parameters, keeping that boundary out of
the document format.

Known perf issue: LUT bake takes ~4.5s on-device (Hermes has no JIT) vs 144ms on a laptop, and is
currently synchronous — freezes the viewfinder on preset switch. Not yet fixed.

## Status

- **MVP 1 (Wireless Viewfinder)** and **MVP 2 (Style Pipeline)**: done.
- **Not yet built**: RAW ISP (demosaic, AWB, colour matrix — needed for full-res exports; mock's
  synthetic Bayer frame is already demosaicable), real hardware (target: Raspberry Pi Zero 2 W +
  IMX477, replacing only the frame source), deconvolution sharpening, opponent-colour hue work.
- **Open decision, not yet made**: real camera joins the home WiFi (mDNS/onboarding) vs runs its
  own SoftAP the phone joins (works anywhere, no internet needed while shooting).

## Running it

```bash
cd server && npm install && npm run dev      # terminal 1 — the camera
cd app && npm install && npx expo start      # terminal 2 — the app
```
Both devices on the same WiFi. Scan the Expo QR with **Expo Go**. See README for server flags,
webcam frame source setup, and debugging endpoints (`/status`, `/preview.jpg`).
