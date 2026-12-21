import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  afterCommit,
  ASK_TIMEOUT_MS,
  captureErrorCode,
  createSerialQueue,
  failureMessage,
  guardCapture,
  heardFrame,
  markLatencyMs,
  MIN_REGION_MS,
  nextMark,
  STALL_MS,
  stallCheck,
  startWatchdog,
  WATCHDOG_MS,
  withTimeout,
} from '../../lib/capture-guard';

const SR = 48000;
const quota = () => new DOMException('quota', 'QuotaExceededError');

describe('markLatencyMs / heardFrame (M3)', () => {
  it('uses outputLatency when > 0', () => expect(markLatencyMs({ outputLatency: 0.04, baseLatency: 0.01 }, 0)).toBeCloseTo(40));
  it('falls back to baseLatency when outputLatency is 0 or missing', () => {
    expect(markLatencyMs({ outputLatency: 0, baseLatency: 0.032 }, 0)).toBeCloseTo(32);
    expect(markLatencyMs({ baseLatency: 0.01 }, 0)).toBeCloseTo(10);
    expect(markLatencyMs({}, 0)).toBe(0);
  });
  it('adds the user offset and clamps to >= 0; ignores a non-finite offset', () => {
    expect(markLatencyMs({ baseLatency: 0.01 }, 200)).toBeCloseTo(210);
    expect(markLatencyMs({ baseLatency: 0.01 }, -500)).toBe(0);
    expect(markLatencyMs({ baseLatency: 0.01 }, NaN)).toBeCloseTo(10);
  });
  it('heardFrame shifts earlier, never below 0 and never later than the current frame', () => {
    expect(heardFrame(48000, 100, SR)).toBe(43200);
    expect(heardFrame(1000, 100, SR)).toBe(0);
    expect(heardFrame(1000, 0, SR)).toBe(1000);
    expect(heardFrame(1000, -50, SR)).toBe(1000);
  });
});

describe('nextMark / afterCommit (M1, minor 5)', () => {
  it('first press is in', () => {
    const s = nextMark(undefined, 1000, SR, 5, 'hotkey');
    expect(s).toEqual({ kind: 'in', inMark: { frame: 1000, at: 5, via: 'hotkey' } });
  });
  it(`an out less than ${MIN_REGION_MS} ms after the in is ignored (double press); exactly ${MIN_REGION_MS} ms is an out`, () => {
    const im = { frame: 1000, at: 0, via: 'hotkey' as const };
    expect(nextMark(im, 1000 + 0.099 * SR, SR, 1, 'hotkey').kind).toBe('ignored');
    expect(nextMark(im, 1000 + 0.1 * SR, SR, 1, 'hotkey')).toEqual({ kind: 'out', inMark: im });
  });
  it('a failed commit keeps the in mark; a successful one clears it', () => {
    const im = { frame: 1, at: 0, via: 'popup' as const };
    expect(afterCommit(im, false)).toBe(im);
    expect(afterCommit(im, true)).toBeUndefined();
  });
  it('the serial queue runs jobs one at a time, in order, and survives a rejection', async () => {
    const q = createSerialQueue();
    const log: string[] = [];
    let active = 0;
    const job = (name: string, fail = false) => async () => {
      active++;
      expect(active).toBe(1);
      await new Promise((r) => setTimeout(r, 5));
      log.push(name);
      active--;
      if (fail) throw new Error(name);
      return name;
    };
    const results = await Promise.allSettled([q(job('a')), q(job('b', true)), q(job('c'))]);
    expect(log).toEqual(['a', 'b', 'c']);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
  });
});

describe('capture failure (M1)', () => {
  it('QuotaExceededError → STORAGE_QUOTA, anything else → CAPTURE_SAVE_FAILED', () => {
    expect(captureErrorCode(quota())).toBe('STORAGE_QUOTA');
    expect(captureErrorCode(new DOMException('closed', 'InvalidStateError'))).toBe('CAPTURE_SAVE_FAILED');
    expect(captureErrorCode(new Error('x'))).toBe('CAPTURE_SAVE_FAILED');
    expect(captureErrorCode('string')).toBe('CAPTURE_SAVE_FAILED');
    expect(captureErrorCode(null)).toBe('CAPTURE_SAVE_FAILED');
    expect(captureErrorCode({ name: 'RingTimeoutError' })).toBe('CAPTURE_STALLED');
  });
  it('guardCapture turns a throw into a failure result and passes success through', async () => {
    expect(await guardCapture('hotkey', async () => ({ ok: true as const, n: 1 }))).toEqual({ ok: true, n: 1 });
    const f = await guardCapture('hotkey', async () => {
      throw quota();
    });
    expect(f).toEqual({ ok: false, phase: 'failed', code: 'STORAGE_QUOTA', error: 'QuotaExceededError: quota', marked_with: 'hotkey' });
  });
  it('the failure message is worded by how the capture was triggered (re-review R4)', () => {
    expect(failureMessage({ error: 'e', marked_with: 'hotkey' })).toMatch(/in mark is kept/);
    expect(failureMessage({ error: 'e', marked_with: 'last30' })).toMatch(/Save last 30 s" again/);
    expect(failureMessage({ error: 'e', marked_with: 'last30' })).not.toMatch(/in mark/);
  });
});

describe('stallCheck (M4)', () => {
  it('progress resets the clock; no progress for > STALL_MS is stalled; a timeout counts as no progress', () => {
    const s = { lastFrame: -1, lastMove: 0 };
    expect(stallCheck(s, 128, 1000)).toBe('ok');
    expect(s).toEqual({ lastFrame: 128, lastMove: 1000 });
    expect(stallCheck(s, 128, 1000 + STALL_MS)).toBe('ok');
    expect(stallCheck(s, undefined, 1000 + STALL_MS + 1)).toBe('stalled');
    expect(stallCheck(s, 256, 1000 + STALL_MS + 2)).toBe('ok');
  });
});

describe('withTimeout / startWatchdog with fake timers (M4, re-review R2)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('withTimeout resolves undefined after ms and calls onTimeout', async () => {
    const onTimeout = vi.fn();
    const p = withTimeout(new Promise<number>(() => undefined), 1000, onTimeout);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await p).toBeUndefined();
    expect(onTimeout).toHaveBeenCalledOnce();
    expect(await withTimeout(Promise.resolve(7), 1000)).toBe(7);
  });

  const run = (readFrame: () => Promise<number>, trackEnded = () => false) => {
    const onEnded = vi.fn();
    const stop = startWatchdog({ readFrame, trackEnded, onEnded, now: () => Date.now() });
    return { onEnded, stop };
  };

  it('a worklet that never answers is detected (the ring query times out)', async () => {
    const readFrame = vi.fn(() => new Promise<number>(() => undefined));
    const { onEnded } = run(readFrame);
    await vi.advanceTimersByTimeAsync(STALL_MS + WATCHDOG_MS + ASK_TIMEOUT_MS * 2);
    expect(onEnded).toHaveBeenCalledOnce();
    expect(onEnded.mock.calls[0][0]).toBe('ring not answering');
  });

  it('a ring frame that stops advancing is stalled', async () => {
    const { onEnded } = run(async () => 4096);
    await vi.advanceTimersByTimeAsync(STALL_MS + WATCHDOG_MS * 2);
    expect(onEnded).toHaveBeenCalledWith('ring stalled');
  });

  it('a track ended event fires at the next tick, once', async () => {
    let ended = false;
    let f = 0;
    const { onEnded } = run(async () => (f += 128), () => ended);
    await vi.advanceTimersByTimeAsync(WATCHDOG_MS * 3);
    expect(onEnded).not.toHaveBeenCalled();
    ended = true;
    await vi.advanceTimersByTimeAsync(WATCHDOG_MS * 5);
    expect(onEnded).toHaveBeenCalledOnce();
    expect(onEnded).toHaveBeenCalledWith('track ended');
  });

  it('an advancing ring never fires; stop() prevents later firing', async () => {
    let f = 0;
    const { onEnded, stop } = run(async () => (f += 48000));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onEnded).not.toHaveBeenCalled();
    stop();
    f = -1;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onEnded).not.toHaveBeenCalled();
  });

  it('a ring query that throws ends the capture', async () => {
    const { onEnded } = run(async () => {
      throw new Error('port closed');
    });
    await vi.advanceTimersByTimeAsync(WATCHDOG_MS);
    expect(onEnded.mock.calls[0][0]).toMatch(/ring error/);
  });
});
