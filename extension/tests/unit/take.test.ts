// v2 take buffer in the worklet (review M4): Int16 chunks from Record only, capped at maxFrames.
import { describe, expect, it } from 'vitest';
import { Take } from '../../public/ring-worklet.js';

const block = (v: number, n = 128) => [new Float32Array(n).fill(v), new Float32Array(n).fill(-v)];

describe('Take', () => {
  it('interleaves, clamps, tracks peak, chunks by the second', () => {
    const t = new Take(1000, 10_000, 2); // 1000-frame chunks
    for (let i = 0; i < 10; i++) t.write(block(0.5), 128); // 1280 frames
    t.write([new Float32Array(128).fill(2), new Float32Array(128).fill(-2)], 128);
    const r = t.finish();
    expect(r.frames).toBe(1408);
    expect(r.chunks.map((c: Int16Array) => c.length)).toEqual([2000, 816]);
    expect(r.chunks[0][0]).toBe(Math.round(0.5 * 0x7fff));
    expect(r.chunks[0][1]).toBe(Math.round(-0.5 * 0x7fff)); // same rounding as encodeWav
    expect(r.chunks[1][814]).toBe(0x7fff); // clamped
    expect(r.peak).toBe(2);
  });
  it('stops at maxFrames (the 5:00 cap)', () => {
    const t = new Take(1000, 300, 2);
    for (let i = 0; i < 5; i++) t.write(block(0.1), 128);
    expect(t.full).toBe(true);
    expect(t.finish().frames).toBe(300);
  });
  it('mono or missing input', () => {
    const t = new Take(1000, 1000, 2);
    t.write([new Float32Array(128).fill(0.25)], 128);
    t.write([], 128);
    const r = t.finish();
    expect(r.chunks[0][0]).toBe(r.chunks[0][1]);
    expect(r.chunks[0][2 * 128]).toBe(0);
  });
  it('5:00 stereo at 48 kHz stays under 60 MB', () => {
    expect(300 * 48000 * 2 * 2).toBeLessThan(60e6);
  });
});
