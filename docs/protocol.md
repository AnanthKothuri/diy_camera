# DIY Camera Wire Protocol

Version 1.

This document is **the specification**, not documentation of an implementation. The mock camera in [server/](../server/) emits exactly this, and real camera firmware must emit exactly this. The phone app is written against this document alone and does not know or care which side of that line it is talking to.

Transport is **WiFi**. The camera carries its own radio and serves HTTP + WebSocket directly to the phone.

## Design constraints

Every choice below is constrained by what a small camera SoC can actually do:

- **No base64 on the camera.** It would waste 33% of constrained WiFi bandwidth and MCU cycles. All bulk data is binary, and if a client needs base64 the client pays for it. As of the style pipeline no client does: the phone renders through Skia, which decodes the JPEG bytes straight off the socket. The constraint cost nothing in the end.
- **No per-frame JSON.** Parsing a JSON envelope per frame is real CPU on both ends. Frame metadata rides in a fixed binary header instead.
- **Fixed-size, little-endian, aligned headers.** Directly castable to a struct on an MCU.
- **Frames are dropped, never queued.** See [Backpressure](#backpressure).

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/status` | Camera identity and state. Also the discovery probe. |
| `GET` | `/preview.jpg` | One bare JPEG frame. Debug aid — not used by the app. |
| `WS` | `/preview` | Live view stream. |
| `POST` | `/capture` | Capture one RAW frame. |

---

## `GET /status`

Returns JSON. Must be cheap and dependency-free — the app fires this at up to 254 addresses at once during a subnet scan, so it doubles as the discovery probe.

```json
{
  "device": "diy-camera-mock",
  "protocol": 1,
  "streaming": true,
  "clients": 1,
  "preview": { "width": 640, "height": 480, "fps": 20, "format": "jpeg" },
  "state": { "iso": 400, "shutter": "1/125", "aperture": "f/2.8", "mode": "manual" }
}
```

`protocol` is the version of this document the device implements. A client seeing an unknown value should refuse to stream rather than guess.

Discovery relies on `device` starting with `diy-camera` — that is the signature that distinguishes our camera from any other device that happens to answer on port 8080.

---

## `WS /preview`

The live view stream. Connect and frames start flowing; there is no subscribe handshake.

### Message framing

WebSocket already delimits messages, so one message is one unit, and the text/binary distinction separates the two kinds with no parsing needed to tell them apart:

- **Binary** message → one preview frame
- **Text** message → one JSON control message

```js
ws.binaryType = 'arraybuffer';
ws.onmessage = (e) => typeof e.data === 'string'
  ? handleControl(JSON.parse(e.data))
  : handleFrame(e.data);
```

### Binary: preview frame

A 16-byte little-endian header followed immediately by the encoded image payload.

| Offset | Size | Type | Field |
|---|---|---|---|
| 0 | 4 | char[4] | Magic, ASCII `DIYP` |
| 4 | 1 | u8 | Protocol version (`1`) |
| 5 | 1 | u8 | Payload format (`1` = JPEG) |
| 6 | 2 | u16 | Reserved, zero |
| 8 | 4 | u32 | Frame sequence number, monotonic from 0 |
| 12 | 4 | u32 | Camera timestamp, ms since camera boot |
| 16 | … | bytes | Payload (JPEG) |

The header exists so that sequence and timestamp arrive **atomically with the pixels** they describe. That is what makes frame loss and end-to-end latency exactly measurable rather than estimated, and it is what real firmware does — the alternative, a separate metadata message, can be reordered or dropped independently of its frame.

`seq` gaps are normal and expected: they are dropped frames, and counting them is how a client measures link quality. `timestamp` is relative to camera boot and is **not** wall-clock; a client measures latency from the *delta* between successive frames' arrival vs. their timestamps, not by subtracting from its own clock.

### Text: control messages

JSON objects with a `t` discriminator. Clients must ignore unknown `t` values rather than erroring, so the protocol can grow.

**`status`** — emitted roughly every 500ms, decoupled from the frame rate:

```json
{
  "t": "status",
  "seq": 1234,
  "fps": 19.8,
  "dropped": 3,
  "state": { "iso": 400, "shutter": "1/125", "aperture": "f/2.8", "mode": "manual" }
}
```

`dropped` is cumulative since connect, counted by the camera. A client showing this to the user gets an honest link-quality readout that no client-side measurement can reconstruct.

---

## `POST /capture`

Captures one full-resolution RAW frame — the sensor's actual output, undemosaiced.

The preview stream and the capture path are **independent**. This mirrors real mirrorless cameras, which never send RAW to the EVF: live view is always a downscaled processed preview, and RAW is reserved for the shutter press. Capture does not interrupt the preview stream.

Response is `application/octet-stream`: a 32-byte little-endian header followed by the Bayer plane.

| Offset | Size | Type | Field |
|---|---|---|---|
| 0 | 4 | char[4] | Magic, ASCII `DIYR` |
| 4 | 1 | u8 | Protocol version (`1`) |
| 5 | 1 | u8 | Bit depth (`12`) |
| 6 | 1 | u8 | CFA pattern (`0` = RGGB) |
| 7 | 1 | u8 | Reserved, zero |
| 8 | 4 | u32 | Width in pixels |
| 12 | 4 | u32 | Height in pixels |
| 16 | 2 | u16 | Black level |
| 18 | 2 | u16 | White level |
| 20 | 4 | u32 | Camera timestamp, ms since boot |
| 24 | 8 | — | Reserved, zero |
| 32 | … | u16[] | Bayer data, row-major, little-endian |

Payload is `width × height` 16-bit little-endian samples — one value per photosite, **not** per pixel. Values are left-aligned within the stated bit depth, so a 12-bit sensor yields values in `[blackLevel, whiteLevel]` with `whiteLevel = 4095`. Demosaicing is entirely the phone's job.

Exposure metadata is mirrored into the `X-Camera-Metadata` response header as JSON, so a client can record shot settings without parsing the binary:

```
X-Camera-Metadata: {"iso":400,"shutter":"1/125","aperture":"f/2.8","timestamp":128340}
```

### Why not DNG

DNG is a TIFF container with a large tag surface, and writing a valid one is a meaningful chunk of work that would sit on the *camera* — the most constrained device in the system. This format is what the sensor and controller actually produce, and both ends are ours. Converting to DNG is a phone-side export concern, where there is CPU to spare and a real imaging library available.

---

## `POST /capture/still`

**Not part of the RAW specification above** — an additional capability of *this* camera, not a requirement every firmware must implement. A frame source only exposes it if real hardware backs it; the mock does not.

The phone has no RAW ISP yet (demosaic, black level, white balance, colour matrix) — that is real, separate work (see the repo README, *Where this goes next*). Until it exists, a shutter press needs a different way to produce a full-resolution, viewable photo today: this endpoint returns whatever the camera's own ISP produces at its full sensor resolution — demosaiced and colour-corrected, exactly like the preview path, just not downscaled. It exists to be deleted (or kept alongside) the day the RAW pipeline lands; it is not the last word on capture quality.

Response is `image/jpeg` — the full-resolution frame, already encoded. Exposure metadata rides in `X-Camera-Metadata`, same convention as `/capture`:

```
X-Camera-Metadata: {"iso":788,"shutter":"1/15","width":4056,"height":3040}
```

Like `/capture`, this does not interrupt the live preview — the mechanism differs (a real camera briefly reconfigures its sensor mode and switches back around one capture; nothing here is buffered ahead of time), but the guarantee is the same one **Backpressure** below states for everything else in this document: the viewfinder must not stall for a shutter press.

---

## Backpressure

**The camera must drop frames rather than queue them.**

If the phone cannot keep up — and over WiFi it periodically will not — buffered frames make latency grow without bound until the viewfinder is seconds stale and useless. A viewfinder that drops frames feels fine. One that buffers them does not.

Before sending each frame, the camera checks how much data is still outbound on the socket and skips the frame if the link is already behind:

```js
if (ws.bufferedAmount > 2 * lastFrameSize) { dropped++; return; }
```

Skipped frames increment `dropped` and create a gap in `seq`. Both are visible to the client, which is the point: link quality becomes observable rather than silently degrading into lag.

This rule applies equally to real firmware. It is the single most important behaviour in this document.
