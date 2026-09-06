#!/usr/bin/env python3
"""
Streams JPEG frames from the Pi's camera module to stdout as one concatenated MJPEG byte
stream — no envelope, just JPEG after JPEG, split by SOI/EOI on the Node side (see picam.js).

Also serves on-demand full-resolution still captures without ever giving up the camera: Node
writes "CAPTURE\n" to this process's stdin, and the response (metadata JSON, then the JPEG)
comes back on fd 3, length-prefixed. See write_response() for the exact framing.

Must run under the system python3, not a venv: picamera2 wraps libcamera's native bindings,
which are installed as system packages (python3-picamera2) and generally are not importable
from an isolated virtualenv without --system-site-packages.

This process owns the only open handle to the camera. libcamera allows exactly one owner, so
nothing else on the Pi may open the camera while this is running — including a second copy of
this script left over from an unclean shutdown.
"""
import argparse
import json
import os
import sys

import simplejpeg
from picamera2 import Picamera2
from picamera2.encoders import JpegEncoder
from picamera2.outputs import FileOutput

CAPTURE_RESPONSE_FD = 3


def shutter_string(exposure_us):
    if not exposure_us or exposure_us <= 0:
        return 'unknown'
    return f'1/{round(1_000_000 / exposure_us)}'


def write_response(out, metadata, jpeg_bytes):
    """Length-prefixed metadata JSON, then length-prefixed JPEG bytes, both 4-byte LE lengths."""
    meta_bytes = json.dumps(metadata).encode('utf-8')
    out.write(len(meta_bytes).to_bytes(4, 'little'))
    out.write(meta_bytes)
    out.write(len(jpeg_bytes).to_bytes(4, 'little'))
    out.write(jpeg_bytes)
    out.flush()


def handle_capture(picam2, quality, response_out):
    """
    Full-resolution still, without disturbing the live preview stream.

    switch_mode_and_capture_request briefly reconfigures the sensor to its still mode, grabs one
    request, and switches back — all while the video encoder keeps running underneath. This is
    the documented supported pattern for "grab a full-res still while recording", not a manual
    stop/start dance: doing that manually risks leaving the encoder detached from the stream.

    Deliberately not raw Bayer: this returns whatever libcamera's own ISP produces (demosaiced,
    white-balanced, colour-corrected), same as the preview path just at full sensor resolution.
    A phone-side RAW pipeline is real, separate work — see docs/protocol.md's note on this
    endpoint — and this exists so a shutter press produces a real, viewable, full-resolution
    photo today rather than waiting on that.
    """
    try:
        still_config = picam2.create_still_configuration(main={'format': 'RGB888'})
        request = picam2.switch_mode_and_capture_request(still_config)
        try:
            array = request.make_array('main')
            meta = request.get_metadata()
        finally:
            request.release()

        jpeg_bytes = simplejpeg.encode_jpeg(array, quality=quality, colorspace='BGR')

        analogue_gain = meta.get('AnalogueGain', 1.0)
        digital_gain = meta.get('DigitalGain', 1.0)
        metadata = {
            # A common approximation (base ISO 100 scaled by total sensor gain) — this sensor
            # does not report a ratings-board ISO number directly, only the gain that produces it.
            'iso': round(100 * analogue_gain * digital_gain),
            'shutter': shutter_string(meta.get('ExposureTime')),
            'width': array.shape[1],
            'height': array.shape[0],
        }
        write_response(response_out, metadata, jpeg_bytes)
    except Exception as e:  # noqa: BLE001 — must always answer Node, never hang the request
        print(f'[picam_helper] capture failed: {e}', file=sys.stderr, flush=True)
        write_response(response_out, {'error': str(e)}, b'')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--width', type=int, required=True)
    parser.add_argument('--height', type=int, required=True)
    parser.add_argument('--fps', type=float, required=True)
    parser.add_argument('--quality', type=int, required=True)
    args = parser.parse_args()

    picam2 = Picamera2()
    video_config = picam2.create_video_configuration(
        main={'size': (args.width, args.height), 'format': 'RGB888'},
        buffer_count=4,
        controls={'FrameRate': args.fps},
    )
    picam2.configure(video_config)

    # JpegEncoder does the encode with libjpeg-turbo, once, in the same process that already
    # has the frame in memory — not raw pixels shipped over a pipe for the caller to re-encode.
    # That re-encode is what webcam.js does for a Mac's ffmpeg feed, and it is real CPU this
    # board does not have to spare.
    encoder = JpegEncoder(q=args.quality)
    output = FileOutput(sys.stdout.buffer)

    def release_camera():
        # Must release the camera before the process exits, or libcamera can leave the sensor
        # claimed — the *next* run then fails with "Device or resource busy" until the Pi
        # reboots, which is a nasty thing to discover mid-shoot.
        try:
            picam2.stop_recording()
        finally:
            picam2.close()

    import signal

    def shutdown(signum, frame):
        release_camera()
        sys.exit(0)

    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)

    picam2.start_recording(encoder, output)
    print(f'[picam_helper] ready {args.width}x{args.height} @ {args.fps}fps q{args.quality}',
          file=sys.stderr, flush=True)

    response_out = os.fdopen(CAPTURE_RESPONSE_FD, 'wb')

    # Blocks the main thread on commands from Node; the encoder above runs on picamera2's own
    # background thread, so this loop never competes with frame delivery. Stdin closing (Node
    # exiting) ends the loop and falls through to the same release path SIGTERM uses.
    for line in sys.stdin:
        if line.strip() == 'CAPTURE':
            handle_capture(picam2, args.quality, response_out)

    release_camera()


if __name__ == '__main__':
    main()
