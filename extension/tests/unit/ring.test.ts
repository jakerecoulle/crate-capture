import { describe, expect, it } from 'vitest';
// @ts-expect-error plain JS worklet module
import { Ring } from '../../public/ring-worklet.js';

const block = (start: number, n: number, k = 1) => Float32Array.from({ length: n }, (_, i) => k * (start + i));

function feed(ring: any, frames: number, q = 128) {
  for (let t = 0; t < frames; t += q) ring.write([block(t, q), block(t, q, -1)], q);
}

describe('Ring', () => {
  it('reads back exactly what was written before wrap', () => {
    const r = new Ring(1024, 2);
    feed(r, 512);
    const out = r.read(100, 300);
    expect([out.start, out.end]).toEqual([100, 300]);
    expect(Array.from(out.channels[0])).toEqual(Array.from(block(100, 200)));
    expect(Array.from(out.channels[1])).toEqual(Array.from(block(100, 200, -1)));
  });

  it('wraps around and keeps only the last capacity frames', () => {
    const r = new Ring(1000, 2); // not a multiple of 128: writes straddle the end
    feed(r, 128 * 30); // 3840 frames
    expect(r.total).toBe(3840);
    expect(r.oldest).toBe(2840);
    const out = r.read(2900, 3840); // spans the wrap point
    expect(Array.from(out.channels[0])).toEqual(Array.from(block(2900, 940)));
  });

  it('clamps reads to the held window', () => {
    const r = new Ring(1000, 2);
    feed(r, 3840);
    const out = r.read(0, 99999);
    expect([out.start, out.end]).toEqual([2840, 3840]);
    expect(out.channels[0][0]).toBe(2840);
  });

  it('writes silence when there is no input and duplicates mono', () => {
    const r = new Ring(512, 2);
    r.write([], 128);
    r.write([block(0, 128)], 128);
    const out = r.read(0, 256);
    expect(out.channels[0].subarray(0, 128).every((x: number) => x === 0)).toBe(true);
    expect(Array.from(out.channels[1].subarray(128))).toEqual(Array.from(block(0, 128)));
  });
});
