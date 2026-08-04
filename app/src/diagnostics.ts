/**
 * Logging for a pipeline that runs 20 times a second.
 *
 * Written after a black screen with no output at all: the renderer skipped every frame because
 * decoding failed, and every skip was a bare `return`. A silent failure path in a loop this hot is
 * not a style question — it is the difference between a one-line diagnosis and an afternoon.
 *
 * The reason those paths were silent is real, though, so the fix is not `console.log` everywhere:
 * a fault that repeats per frame would emit 20 lines a second and bury the one line that matters.
 * Hence the two rate-limited forms. Anything on the frame path must use one of them.
 */

type Level = 'log' | 'warn' | 'error';

const seen = new Set<string>();
const lastLoggedAt = new Map<string, number>();

function emit(level: Level, message: string, ...rest: unknown[]): void {
  // eslint-disable-next-line no-console
  console[level](`[camera] ${message}`, ...rest);
}

export function log(message: string, ...rest: unknown[]): void {
  emit('log', message, ...rest);
}

export function warn(message: string, ...rest: unknown[]): void {
  emit('warn', message, ...rest);
}

/**
 * Log the first time this key is seen and never again.
 *
 * For milestones — the shader compiled, the first frame painted, the canvas got a size. These are
 * the lines that tell you how far the pipeline got before it stopped.
 */
export function logOnce(key: string, message: string, ...rest: unknown[]): void {
  if (seen.has(key)) return;
  seen.add(key);
  emit('log', message, ...rest);
}

/**
 * Log at most once per interval per key.
 *
 * For faults that repeat per frame. A truncated JPEG on a flaky link is normal and should not be
 * reported 20 times a second; a truncated JPEG on *every* frame is the bug, and one line every two
 * seconds is enough to see that while leaving the console readable.
 */
export function warnThrottled(key: string, intervalMs: number, message: string, ...rest: unknown[]): void {
  const now = Date.now();
  const last = lastLoggedAt.get(key);
  if (last !== undefined && now - last < intervalMs) return;
  lastLoggedAt.set(key, now);
  emit('warn', message, ...rest);
}

/** Let a recovered condition report itself again if it recurs. */
export function resetOnce(key: string): void {
  seen.delete(key);
  lastLoggedAt.delete(key);
}

export function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
