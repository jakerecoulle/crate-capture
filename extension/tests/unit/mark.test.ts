import { describe, expect, it } from 'vitest';
import { resolveRegion, toBufferFrames, type InMark } from '../../lib/mark';

const SR = 48000;
const inAt = (frame: number): InMark => ({ frame, at: 0, via: 'hotkey' });

describe('resolveRegion', () => {
  it('uses [in, out) with the out trigger as marked_with', () => {
    expect(resolveRegion(inAt(1000), 5000, SR, 0, 'global_hotkey')).toEqual({
      inFrame: 1000,
      outFrame: 5000,
      markedWith: 'global_hotkey',
      clamped: false,
    });
  });

  it('out with no in = the last 30 s, marked last30', () => {
    const r = resolveRegion(undefined, 100 * SR, SR, 0, 'hotkey')!;
    expect(r.outFrame - r.inFrame).toBe(30 * SR);
    expect(r.markedWith).toBe('last30');
    expect(r.clamped).toBe(false);
  });

  it('last30 with less than 30 s in the ring takes what the ring holds, not clamped', () => {
    const r = resolveRegion(undefined, 10 * SR, SR, 0, 'popup')!;
    expect([r.inFrame, r.outFrame, r.clamped]).toEqual([0, 10 * SR, false]);
  });

  it('an in mark that fell out of the ring is clamped to the oldest held frame', () => {
    const oldest = 20 * SR;
    const r = resolveRegion(inAt(0), 200 * SR, SR, oldest, 'hotkey')!;
    expect([r.inFrame, r.clamped]).toEqual([oldest, true]);
    expect((r.outFrame - r.inFrame) / SR).toBe(180);
  });

  it('empty region (out <= in) is null', () => {
    expect(resolveRegion(inAt(500), 500, SR, 0, 'hotkey')).toBeNull();
    expect(resolveRegion(inAt(600), 500, SR, 0, 'hotkey')).toBeNull();
    expect(resolveRegion(undefined, 0, SR, 0, 'hotkey')).toBeNull();
  });

  it('converts to buffer-relative frames', () => {
    const r = resolveRegion(inAt(7_200_000 + 1000), 8_400_000 + 1000, SR, 1000, 'hotkey')!;
    expect(toBufferFrames(r, 1000)).toEqual({ in_frame: 7_200_000, out_frame: 8_400_000 });
  });
});
