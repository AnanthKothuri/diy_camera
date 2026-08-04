/**
 * Camera state — the settings a real body would hold in its controller and expose to the phone.
 *
 * MVP 1 does not let the phone change any of this; it exists so /status and the status control
 * message carry the same shape they will carry once exposure control is real, and so the app's
 * HUD has something honest to render.
 */

const bootTime = Date.now();

export const state = {
  iso: 400,
  shutter: '1/125',
  aperture: 'f/2.8',
  mode: 'manual',
};

/** Milliseconds since camera boot. The protocol's timestamps are boot-relative, never wall-clock. */
export function cameraTimestamp() {
  return Date.now() - bootTime;
}

export function snapshot() {
  return { ...state };
}
