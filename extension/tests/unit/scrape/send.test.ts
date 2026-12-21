// F10 review B4: seq on every message, retries keep their seq, the receiver drops stale seq.
import { describe, expect, it } from 'vitest';
import { isNewer, makeSender, seqSource } from '../../../lib/timeline-send';
import type { TimelineMessage } from '../../../lib/meta';

const msg = (id: string): TimelineMessage => ({ type: 'timeline', event: { kind: 'track', youtube_id: id, title: id, artist: null } });

/** The background's rule (entrypoints/background.ts): apply only if seq > last applied. */
function receiver() {
  const applied: TimelineMessage[] = [];
  let last: number | undefined;
  return {
    applied,
    deliver(m: TimelineMessage) {
      if (!isNewer(last, m.seq)) return { dropped: true };
      last = m.seq;
      applied.push(m);
      return { ok: true };
    },
    get latest() {
      return applied.at(-1);
    },
  };
}

describe('seq source', () => {
  it('strictly increasing even with a frozen or backwards clock', () => {
    let t = 1000;
    const next = seqSource(() => t);
    const a = next();
    t = 999;
    const b = next();
    const c = next();
    expect(a).toBe(1_000_000);
    expect(b).toBeGreaterThan(a);
    expect(c).toBeGreaterThan(b);
  });
  it('a reloaded page (later clock) is newer than the previous page', () => {
    const page1 = seqSource(() => 5000);
    const page2 = seqSource(() => 5200);
    expect(page2()).toBeGreaterThan(page1());
  });
});

describe('isNewer', () => {
  it('drops equal and older, accepts newer and unsequenced', () => {
    expect(isNewer(10, 10)).toBe(false);
    expect(isNewer(10, 9)).toBe(false);
    expect(isNewer(10, 11)).toBe(true);
    expect(isNewer(undefined, 1)).toBe(true);
    expect(isNewer(10, undefined)).toBe(true);
  });
});

describe('reordered retries: the newest state wins', () => {
  it('B fails once, C lands, B retry arrives late -> B dropped, C is latest', async () => {
    const r = receiver();
    let failB = true;
    let releaseRetry!: () => void;
    const retryGate = new Promise<void>((res) => (releaseRetry = res));
    const send = makeSender({
      seq: seqSource(),
      wait: () => retryGate,
      transport: async (m) => {
        if (m.event.youtube_id === 'B' && failB) {
          failB = false;
          throw new Error('Could not establish connection. Receiving end does not exist.');
        }
        return r.deliver(m);
      },
    });
    await send(msg('A'));
    const pB = send(msg('B')); // first attempt fails, waits for retry
    await Promise.resolve();
    await send(msg('C'));
    releaseRetry();
    await pB;
    expect(r.latest!.event.youtube_id).toBe('C');
    expect(r.applied.map((m) => m.event.youtube_id)).toEqual(['A', 'C']);
  });

  it('a retry that is delivered late even though the sender did not skip it is still dropped by the receiver', () => {
    const r = receiver();
    const next = seqSource();
    const b = { ...msg('B'), seq: next() };
    const c = { ...msg('C'), seq: next() };
    r.deliver(c);
    expect(r.deliver(b)).toEqual({ dropped: true });
    expect(r.deliver(b)).toEqual({ dropped: true }); // a duplicate retry too
    expect(r.latest!.event.youtube_id).toBe('C');
  });

  it('retry keeps the original seq; context invalidated stops the sender', async () => {
    const seen: number[] = [];
    let n = 0;
    const send = makeSender({
      wait: async () => {},
      transport: async (m) => {
        seen.push(m.seq!);
        if (n++ === 0) throw new Error('Receiving end does not exist');
      },
    });
    await send(msg('A'));
    expect(seen).toHaveLength(2);
    expect(seen[0]).toBe(seen[1]);
    let orphaned = 0;
    const calls: string[] = [];
    const dead = makeSender({
      wait: async () => {},
      onOrphaned: () => orphaned++,
      transport: async (m) => {
        calls.push(m.event.youtube_id!);
        throw new Error('Extension context invalidated.');
      },
    });
    await dead(msg('A'));
    await dead(msg('B'));
    expect(calls).toEqual(['A']);
    expect(orphaned).toBe(1);
  });
});
