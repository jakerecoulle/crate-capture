// In/out mark controller used by the offscreen document: serial, double-press safe, commit-or-keep,
// and stall-safe (a ring query that times out gives a red CAPTURE_STALLED result, keeps the in mark,
// and never blocks later marks). Unit-tested in tests/unit/mark-controller.test.ts.

import type { InMark, MarkedWith } from './mark';
import { afterCommit, createSerialQueue, heardFrame, nextMark } from './capture-guard';
import { RingClosedError, RingTimeoutError, type RingClient } from './ring-client';

export interface MarkDeps {
  /** the current ring client, undefined when not armed (a re-arm installs a new one) */
  ring: () => RingClient | undefined;
  sampleRate: () => number;
  latencyFor: (offsetMs: number) => number;
  capture: (im: InMark | undefined, outFrame: number, via: MarkedWith, swTime: number, latencyMs: number) => Promise<{ ok: boolean; phase?: string }>;
  onIn?: () => void;
}

export interface StalledResult {
  ok: false;
  phase: 'failed';
  code: 'CAPTURE_STALLED';
  error: string;
  marked_with: MarkedWith;
  message: string;
}

function stalled(e: unknown, via: MarkedWith, hadIn: boolean): StalledResult | undefined {
  if (!(e instanceof RingTimeoutError || e instanceof RingClosedError)) return undefined;
  return {
    ok: false,
    phase: 'failed',
    code: 'CAPTURE_STALLED',
    error: e.message,
    marked_with: via,
    message: `Capture is not responding (${e.message}). ${
      hadIn ? 'Your in mark is kept. ' : ''
    }Press {shortcut} again; if it keeps failing, re-arm the tab.`,
  };
}

export function createMarkController(d: MarkDeps) {
  const serial = createSerialQueue();
  let inMark: InMark | undefined;

  async function frameNow(offsetMs: number) {
    const ring = d.ring();
    if (!ring) return undefined;
    const s = await ring.query<{ frame: number }>({ type: 'mark' });
    const latencyMs = d.latencyFor(offsetMs);
    return { raw: s.frame, latencyMs, frame: heardFrame(s.frame, latencyMs, d.sampleRate()) };
  }

  return {
    get inMark() {
      return inMark;
    },
    /** Disarm / re-arm: forget the in mark. */
    reset() {
      inMark = undefined;
    },
    /** Toggle: first press = in, second = out (capture). */
    mark(via: MarkedWith, swTime: number, offsetMs: number) {
      return serial(async () => {
        const hadIn = !!inMark;
        try {
          const f = await frameNow(offsetMs);
          if (!f) return { ok: false, phase: 'not-armed' };
          const sr = d.sampleRate();
          const step = nextMark(inMark, f.frame, sr, swTime, via);
          if (step.kind === 'in') {
            inMark = step.inMark;
            d.onIn?.();
            return { ok: true, phase: 'in', frame: f.frame, rawFrame: f.raw, latencyMs: f.latencyMs, sampleRate: sr };
          }
          if (step.kind === 'ignored') return { ok: true, phase: 'ignored', reason: step.reason };
          // The in mark is consumed only when the capture is committed (M1).
          const r = await d.capture(step.inMark, f.frame, via, swTime, f.latencyMs);
          inMark = afterCommit(inMark, r.ok);
          return r;
        } catch (e) {
          const s = stalled(e, via, hadIn);
          if (s) return s; // in mark untouched
          throw e;
        }
      });
    },
    /** Out with no in: the last 30 s. A pending in mark is left alone. */
    last30(swTime: number, offsetMs: number) {
      return serial(async () => {
        try {
          const f = await frameNow(offsetMs);
          if (!f) return { ok: false, phase: 'not-armed' };
          return await d.capture(undefined, f.frame, 'last30', swTime, f.latencyMs);
        } catch (e) {
          const s = stalled(e, 'last30', false);
          if (s) return s;
          throw e;
        }
      });
    },
  };
}
