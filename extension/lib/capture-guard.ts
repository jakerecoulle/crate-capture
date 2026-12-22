// Pure capture-safety logic used by the offscreen document (unit-tested in tests/unit/capture-guard.test.ts):
// - mark latency (M3), the in/out state machine with double-press guard and commit-or-keep (M1, minor 5),
// - capture failure codes (M1),
// - stream-ended / stalled-ring watchdog with a timed-out ring query (M4, re-review R2).

import type { InMark, MarkedWith } from './mark';

/** An out mark this soon after the in mark is a double press: ignored, the in mark stays. */
export const MIN_REGION_MS = 100;
export const WATCHDOG_MS = 1000;
export const STALL_MS = 3000;
export const ASK_TIMEOUT_MS = 1000;

// ---- M3: mark latency ----

/**
 * Delay between a frame entering the ring and the user hearing it: outputLatency when the browser reports
 * it (> 0), else baseLatency, plus the user's mark_offset_ms. Never negative (schema: mark_latency_ms >= 0).
 */
export function markLatencyMs(
  lat: { outputLatency?: number | null; baseLatency?: number | null },
  offsetMs: number,
): number {
  const out = lat.outputLatency;
  const device = typeof out === 'number' && out > 0 ? out : lat.baseLatency || 0;
  return Math.max(0, device * 1000 + (Number.isFinite(offsetMs) ? offsetMs : 0));
}

/** The ring frame the user was hearing: `frame` shifted earlier by the latency, never below 0 or above `frame`. */
export function heardFrame(frame: number, latencyMs: number, sampleRate: number): number {
  const shift = Math.round((latencyMs / 1000) * sampleRate);
  return Math.max(0, Math.min(frame, frame - shift));
}

// ---- M1 + minor 5: mark state machine ----

export type MarkStep =
  | { kind: 'in'; inMark: InMark }
  | { kind: 'ignored'; reason: string }
  | { kind: 'out'; inMark: InMark };

/** Decide what a toggle press does. The caller commits an `out` and then calls afterCommit(). */
export function nextMark(
  inMark: InMark | undefined,
  frame: number,
  sampleRate: number,
  at: number,
  via: MarkedWith,
): MarkStep {
  if (!inMark) return { kind: 'in', inMark: { frame, at, via } };
  if (frame - inMark.frame < (MIN_REGION_MS / 1000) * sampleRate) {
    return { kind: 'ignored', reason: `out less than ${MIN_REGION_MS} ms after in (double press)` };
  }
  return { kind: 'out', inMark };
}

/** The in mark after a capture attempt: consumed only when the capture was committed, kept for a retry otherwise. */
export function afterCommit(inMark: InMark | undefined, committed: boolean): InMark | undefined {
  return committed ? undefined : inMark;
}

/** Run async jobs strictly one at a time (a double press can never see a stale in mark). */
export function createSerialQueue() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const p = tail.then(fn, fn);
    tail = p.catch(() => undefined);
    return p;
  };
}

// ---- M1: failure codes ----

export type CaptureFailureCode = 'STORAGE_QUOTA' | 'CAPTURE_SAVE_FAILED' | 'CAPTURE_STALLED';

export function captureErrorCode(e: unknown): CaptureFailureCode {
  const name = (e as { name?: string } | null)?.name;
  if (name === 'QuotaExceededError') return 'STORAGE_QUOTA';
  if (name === 'RingTimeoutError' || name === 'RingClosedError') return 'CAPTURE_STALLED'; // the ring read timed out
  return 'CAPTURE_SAVE_FAILED';
}

export interface CaptureFailure {
  ok: false;
  phase: 'failed';
  code: CaptureFailureCode;
  error: string;
  marked_with: MarkedWith;
}

/** Run a capture; any throw becomes a CaptureFailure (never an unhandled rejection that only gets logged). */
export async function guardCapture<T>(via: MarkedWith, fn: () => Promise<T>): Promise<T | CaptureFailure> {
  try {
    return await fn();
  } catch (e) {
    const err = e as { name?: string; message?: string };
    return { ok: false, phase: 'failed', code: captureErrorCode(e), error: `${err?.name ?? 'Error'}: ${err?.message ?? e}`, marked_with: via };
  }
}

/** The user-facing text for a failed save, worded by how the capture was triggered (re-review R4). */
export function failureMessage(f: Pick<CaptureFailure, 'error' | 'marked_with'>): string {
  const retry =
    f.marked_with === 'last30'
      ? 'Press "Save last 30 s" again to retry.'
      : 'Your in mark is kept: press {shortcut} again to retry while the audio is still in the last 3 minutes.';
  return `Capture NOT saved (${f.error}). ${retry}`;
}

// ---- M4: watchdog ----

/** Resolve with the promise's value, or `undefined` after `ms` (calling onTimeout). */
export function withTimeout<T>(p: Promise<T>, ms: number, onTimeout?: () => void): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      onTimeout?.();
      resolve(undefined);
    }, ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

export interface StallState {
  lastFrame: number;
  lastMove: number;
}

/** One watchdog observation. `frame` undefined = the ring did not answer in time (counts as no progress). */
export function stallCheck(s: StallState, frame: number | undefined, now: number, stallMs = STALL_MS): 'ok' | 'stalled' {
  if (frame !== undefined && frame !== s.lastFrame) {
    s.lastFrame = frame;
    s.lastMove = now;
    return 'ok';
  }
  return now - s.lastMove > stallMs ? 'stalled' : 'ok';
}

export interface WatchdogDeps {
  /** current ring frame (worklet round trip); may never resolve if the worklet is dead */
  readFrame: () => Promise<number>;
  /** the capture track's readyState is 'ended' */
  trackEnded: () => boolean;
  onEnded: (reason: string) => void;
  now?: () => number;
  intervalMs?: number;
  stallMs?: number;
  askTimeoutMs?: number;
}

/** Fires onEnded exactly once: track ended, or the ring frame did not advance for stallMs. */
export function startWatchdog(d: WatchdogDeps): () => void {
  const now = d.now ?? Date.now;
  const state: StallState = { lastFrame: -1, lastMove: now() };
  let busy = false;
  let fired = false;
  const fire = (reason: string) => {
    if (fired) return;
    fired = true;
    clearInterval(timer);
    d.onEnded(reason);
  };
  const timer = setInterval(async () => {
    if (busy || fired) return;
    busy = true;
    try {
      if (d.trackEnded()) return fire('track ended');
      const frame = await withTimeout(d.readFrame(), d.askTimeoutMs ?? ASK_TIMEOUT_MS);
      if (stallCheck(state, frame, now(), d.stallMs ?? STALL_MS) === 'stalled') {
        fire(frame === undefined ? 'ring not answering' : 'ring stalled');
      }
    } catch (e) {
      fire(`ring error: ${String(e)}`);
    } finally {
      busy = false;
    }
  }, d.intervalMs ?? WATCHDOG_MS);
  return () => {
    fired = true;
    clearInterval(timer);
  };
}
