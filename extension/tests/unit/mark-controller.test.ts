import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMarkController } from '../../lib/mark-controller';
import { createRingClient, RING_QUERY_TIMEOUT_MS, type RingClient } from '../../lib/ring-client';

const SR = 48000;

/** A fake armed capture: ring frames advance 1 s per answered query unless the worklet is stalled. */
function harness() {
  const h = {
    stalled: false,
    frame: 0,
    ring: undefined as RingClient | undefined,
    captures: [] as { inFrame?: number; outFrame: number; via: string }[],
    captureOk: true,
    arm() {
      h.ring?.close('re-armed');
      const port = {
        postMessage(msg: any) {
          if (!h.stalled) queueMicrotask(() => client.onMessage({ id: msg.id, frame: (h.frame += SR) }));
        },
      };
      const client = createRingClient(port);
      h.ring = client;
      ctl.reset();
    },
    disarm() {
      h.ring?.close('disarmed');
      h.ring = undefined;
      ctl.reset();
    },
  };
  const ctl = createMarkController({
    ring: () => h.ring,
    sampleRate: () => SR,
    latencyFor: () => 0,
    capture: async (im, outFrame, via) => {
      h.captures.push({ inFrame: im?.frame, outFrame, via });
      return { ok: h.captureOk };
    },
  });
  return { h, ctl };
}

describe('mark controller (stall safety)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('mark during a stall → CAPTURE_STALLED red result, in mark kept; re-arm → marking works again', async () => {
    const { h, ctl } = harness();
    h.arm();
    expect((await ctl.mark('hotkey', 0, 0)).phase).toBe('in');
    const kept = ctl.inMark;

    h.stalled = true;
    const p = ctl.mark('hotkey', 1, 0);
    await vi.advanceTimersByTimeAsync(RING_QUERY_TIMEOUT_MS);
    const r: any = await p;
    expect(r).toMatchObject({ ok: false, phase: 'failed', code: 'CAPTURE_STALLED', marked_with: 'hotkey' });
    expect(r.message).toMatch(/in mark is kept/);
    expect(ctl.inMark).toBe(kept);
    expect(h.captures).toHaveLength(0);

    // Re-arm (new worklet): the serial queue is not blocked and marks work.
    h.stalled = false;
    h.arm();
    expect(ctl.inMark).toBeUndefined();
    expect((await ctl.mark('hotkey', 2, 0)).phase).toBe('in');
    expect((await ctl.mark('hotkey', 3, 0)).ok).toBe(true);
    expect(h.captures).toHaveLength(1);
  });

  it('a mark queued behind a stalled one is not stuck', async () => {
    const { h, ctl } = harness();
    h.arm();
    h.stalled = true;
    const a = ctl.mark('hotkey', 0, 0);
    const b = ctl.mark('hotkey', 1, 0);
    await vi.advanceTimersByTimeAsync(RING_QUERY_TIMEOUT_MS * 2);
    expect([(await a as any).code, (await b as any).code]).toEqual(['CAPTURE_STALLED', 'CAPTURE_STALLED']);
    h.stalled = false;
    expect((await ctl.mark('hotkey', 2, 0)).phase).toBe('in'); // same arm, worklet recovered
  });

  it('stop() with a mark pending → the mark settles at once as CAPTURE_STALLED (no timeout wait)', async () => {
    const { h, ctl } = harness();
    h.arm();
    h.stalled = true;
    const p = ctl.mark('popup', 0, 0);
    await Promise.resolve();
    h.disarm();
    const r: any = await p; // no timer advance
    expect(r).toMatchObject({ ok: false, code: 'CAPTURE_STALLED' });
    expect(r.error).toMatch(/disarmed/);
    expect((await ctl.mark('popup', 1, 0)).phase).toBe('not-armed');
  });

  it('last30 during a stall → CAPTURE_STALLED, wording without an in mark', async () => {
    const { h, ctl } = harness();
    h.arm();
    h.stalled = true;
    const p = ctl.last30(0, 0);
    await vi.advanceTimersByTimeAsync(RING_QUERY_TIMEOUT_MS);
    const r: any = await p;
    expect(r).toMatchObject({ code: 'CAPTURE_STALLED', marked_with: 'last30' });
    expect(r.message).not.toMatch(/in mark/);
  });

  it('commit-or-keep and double press still hold', async () => {
    const { h, ctl } = harness();
    h.arm();
    await ctl.mark('hotkey', 0, 0);
    h.captureOk = false;
    expect((await ctl.mark('hotkey', 1, 0)).ok).toBe(false);
    expect(ctl.inMark).toBeDefined();
    h.captureOk = true;
    expect((await ctl.mark('hotkey', 2, 0)).ok).toBe(true);
    expect(ctl.inMark).toBeUndefined();
    expect(h.captures.map((c) => c.inFrame)).toEqual([SR, SR]); // retry used the original in mark
  });
});
