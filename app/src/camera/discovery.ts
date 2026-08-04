import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Network from 'expo-network';

/**
 * Finding the camera on the WiFi.
 *
 * Because the link is wireless rather than a cable, discovery is a permanent part of the
 * product rather than a testing convenience — there is no "plugged in" to detect.
 *
 * Strategy, cheapest first:
 *   1. the address that worked last time  (instant, and covers almost every launch)
 *   2. a scan of the local /24            (~2s, covers the camera moving or a first run)
 *   3. the user types it in               (always available, never needed in practice)
 *
 * Proper mDNS/Bonjour would replace step 2, but it needs a native module and therefore a
 * custom dev build. The scan gets the same result while the app still runs in Expo Go.
 */

export const CAMERA_PORT = 8080;

const STORAGE_KEY = 'diycamera.lastHost';
const PROBE_TIMEOUT_MS = 400;
/** Sockets in flight during a scan. High enough to finish fast, low enough not to exhaust the OS. */
const SCAN_CONCURRENCY = 48;

/**
 * Ask an address whether it is a camera.
 *
 * Checks the device signature rather than merely "something answered on 8080", so a printer or
 * a dev server on the same subnet cannot be mistaken for the camera.
 */
export async function probeHost(host: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(`http://${host}:${CAMERA_PORT}/status`, {
      signal: controller.signal,
    });
    if (!response.ok) return false;

    const body = await response.json();
    return typeof body?.device === 'string' && body.device.startsWith('diy-camera');
  } catch {
    return false; // refused, unreachable, timed out, or not JSON — all mean "not the camera"
  } finally {
    clearTimeout(timer);
  }
}

export async function loadLastHost(): Promise<string | null> {
  try {
    return await AsyncStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

export async function saveLastHost(host: string): Promise<void> {
  try {
    await AsyncStorage.setItem(STORAGE_KEY, host);
  } catch {
    // Losing the cached address costs one subnet scan next launch. Not worth surfacing.
  }
}

/**
 * Probe every address on this device's /24, in batches, and return the first camera found.
 *
 * Unreachable LAN addresses usually stall until the timeout rather than refusing quickly (no
 * host means no RST, just a silent ARP failure), so the timeout — not the network — sets the
 * pace. Batching keeps the worst case near 2s while bounding open sockets.
 */
export async function scanSubnet(onProgress?: (scanned: number, total: number) => void) {
  const ownIp = await Network.getIpAddressAsync();
  if (!ownIp || ownIp === '0.0.0.0') return null;

  const parts = ownIp.split('.');
  if (parts.length !== 4) return null;
  const prefix = parts.slice(0, 3).join('.');
  const ownHostPart = Number(parts[3]);

  const candidates: string[] = [];
  for (let i = 1; i <= 254; i++) {
    if (i !== ownHostPart) candidates.push(`${prefix}.${i}`);
  }

  let scanned = 0;
  for (let i = 0; i < candidates.length; i += SCAN_CONCURRENCY) {
    const batch = candidates.slice(i, i + SCAN_CONCURRENCY);
    const results = await Promise.all(
      batch.map(async (host) => ((await probeHost(host)) ? host : null))
    );

    scanned += batch.length;
    onProgress?.(scanned, candidates.length);

    const found = results.find((host): host is string => host !== null);
    if (found) return found;
  }

  return null;
}

/** Last-known address first, then a scan. Returns null if no camera is on this network. */
export async function discoverCamera(
  onProgress?: (scanned: number, total: number) => void
): Promise<string | null> {
  const remembered = await loadLastHost();
  if (remembered && (await probeHost(remembered))) return remembered;

  return scanSubnet(onProgress);
}
