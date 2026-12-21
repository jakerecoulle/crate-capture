// Alert conditions keyed by code (review B1 ruling).
import { describe, expect, it } from 'vitest';
import { active, dismiss, mirror, raise, resolve, resolveSource, type AlertSet } from '../../../lib/alerts';

describe('alert conditions', () => {
  it('notifies once per activation; re-raises only refresh it', () => {
    let s: AlertSet = {};
    const r1 = raise(s, 'SERVICE_UNREACHABLE', 'a', 'poll', 1);
    expect(r1.notify).toBe(true);
    const r2 = raise(r1.set, 'SERVICE_UNREACHABLE', 'b', 'upload', 2);
    expect(r2.notify).toBe(false); // upload alert + poll alert → one notification (review S2)
    s = r2.set;
    expect(s.SERVICE_UNREACHABLE).toMatchObject({ message: 'b', at: 1, updated: 2, sources: ['poll', 'upload'] });
  });
  it('clears only when every source has recovered', () => {
    let s = raise({}, 'SERVICE_UNREACHABLE', 'a', 'poll', 1).set;
    s = raise(s, 'SERVICE_UNREACHABLE', 'a', 'upload', 2).set;
    const r1 = resolve(s, 'SERVICE_UNREACHABLE', 'poll');
    expect(r1.cleared).toBe(false);
    expect(r1.set.SERVICE_UNREACHABLE.sources).toEqual(['upload']);
    const r2 = resolve(r1.set, 'SERVICE_UNREACHABLE', 'upload');
    expect(r2.cleared).toBe(true);
    expect(r2.set).toEqual({});
    expect(resolve(r2.set, 'SERVICE_UNREACHABLE', 'upload').cleared).toBe(false); // clears exactly once
  });
  it('a re-arm (capture source) never clears SERVICE_UNREACHABLE, and an outage never hides a capture alert', () => {
    let s = raise({}, 'SERVICE_UNREACHABLE', 'down', 'poll', 1).set;
    s = raise(s, 'CAPTURE_STREAM_ENDED', 'ended', 'capture', 2).set;
    expect(mirror(s)!.code).toBe('CAPTURE_STREAM_ENDED'); // newest shown, both active
    const r = resolveSource(s, 'capture');
    expect(r.cleared).toEqual(['CAPTURE_STREAM_ENDED']);
    expect(Object.keys(r.set)).toEqual(['SERVICE_UNREACHABLE']);
    expect(mirror(r.set)!.code).toBe('SERVICE_UNREACHABLE');
  });
  it('dismiss keeps the condition active', () => {
    const s = dismiss(raise({}, 'SERVICE_UNREACHABLE', 'a', 'poll', 1).set, 'SERVICE_UNREACHABLE');
    expect(active(s)).toHaveLength(1);
    expect(s.SERVICE_UNREACHABLE.dismissed).toBe(true);
    expect(mirror(s)!.code).toBe('SERVICE_UNREACHABLE');
    expect(dismiss(s, 'NOPE')).toBe(s);
  });
  it('active() is newest first; mirror() is undefined when nothing is active', () => {
    let s = raise({}, 'A', 'a', 'capture', 1).set;
    s = raise(s, 'B', 'b', 'outbox', 5).set;
    expect(active(s).map((a) => a.code)).toEqual(['B', 'A']);
    expect(mirror({})).toBeUndefined();
    expect(mirror(undefined)).toBeUndefined();
  });
});
