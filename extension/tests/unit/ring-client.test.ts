import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRingClient, RING_QUERY_TIMEOUT_MS, RingClosedError, RingTimeoutError } from '../../lib/ring-client';

/** A fake worklet port: answers with frame = n when `live`, otherwise stays silent. */
function fakePort() {
  const port = {
    live: true,
    frame: 0,
    sent: [] as any[],
    client: undefined as ReturnType<typeof createRingClient> | undefined,
    postMessage(msg: any) {
      port.sent.push(msg);
      if (port.live) queueMicrotask(() => port.client!.onMessage({ id: msg.id, frame: (port.frame += 128) }));
    },
  };
  port.client = createRingClient(port);
  return port;
}

describe('ring client', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('resolves an answered query and clears the pending slot', async () => {
    const p = fakePort();
    await expect(p.client!.query({ type: 'mark' })).resolves.toMatchObject({ frame: 128 });
    expect(p.client!.pendingCount).toBe(0);
  });

  it('a silent worklet → the query rejects with RingTimeoutError (CAPTURE_STALLED) after the timeout', async () => {
    const p = fakePort();
    p.live = false;
    const q = p.client!.query({ type: 'mark' });
    const settled = expect(q).rejects.toBeInstanceOf(RingTimeoutError);
    await vi.advanceTimersByTimeAsync(RING_QUERY_TIMEOUT_MS);
    await settled;
    await expect(q).rejects.toMatchObject({ code: 'CAPTURE_STALLED' });
    expect(p.client!.pendingCount).toBe(0);
  });

  it('per-query timeout overrides the default', async () => {
    const p = fakePort();
    p.live = false;
    let done = false;
    p.client!.query({ type: 'read' }, 5000).catch(() => (done = true));
    await vi.advanceTimersByTimeAsync(4999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
  });

  it('a late answer after a timeout is ignored', async () => {
    const p = fakePort();
    p.live = false;
    const q = p.client!.query({ type: 'mark' }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(RING_QUERY_TIMEOUT_MS);
    expect(await q).toBeInstanceOf(RingTimeoutError);
    expect(() => p.client!.onMessage({ id: p.sent[0].id, frame: 1 })).not.toThrow();
  });

  it('close() rejects every pending query at once and refuses new ones (stop with pending queries)', async () => {
    const p = fakePort();
    p.live = false;
    const qs = [p.client!.query({ type: 'mark' }), p.client!.query({ type: 'read' }, 5000), p.client!.query({ type: 'mark' })].map((q) => q.catch((e) => e));
    expect(p.client!.pendingCount).toBe(3);
    p.client!.close('disarmed');
    const errs = await Promise.all(qs); // no timer advance needed: they settle immediately
    errs.forEach((e) => expect(e).toBeInstanceOf(RingClosedError));
    expect(p.client!.pendingCount).toBe(0);
    await expect(p.client!.query({ type: 'mark' })).rejects.toBeInstanceOf(RingClosedError);
    await vi.advanceTimersByTimeAsync(10_000); // no stray timers fire afterwards
  });
});
