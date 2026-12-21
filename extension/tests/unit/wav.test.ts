import { describe, expect, it } from 'vitest';
import { decodeWav, encodeWav } from '../../lib/wav';

const ramp = (n: number, k = 1) => Float32Array.from({ length: n }, (_, i) => k * Math.sin(i / 7));

describe('encodeWav', () => {
  it.each([16, 24] as const)('writes a valid %i-bit header and exact length', (bits) => {
    const L = ramp(1000), R = ramp(1000, -0.5);
    const buf = encodeWav([L, R], 48000, bits);
    const v = new DataView(buf);
    expect(buf.byteLength).toBe(44 + 1000 * 2 * (bits / 8));
    expect(v.getUint32(4, true)).toBe(buf.byteLength - 8);
    expect(v.getUint16(20, true)).toBe(1);
    expect(v.getUint16(22, true)).toBe(2);
    expect(v.getUint32(24, true)).toBe(48000);
    expect(v.getUint32(28, true)).toBe(48000 * 2 * (bits / 8));
    expect(v.getUint16(34, true)).toBe(bits);
    expect(v.getUint32(40, true)).toBe(1000 * 2 * (bits / 8));
  });

  it.each([
    [16, 1 / 0x7fff],
    [24, 1 / 0x7fffff],
  ] as const)('round-trips %i-bit within one LSB', (bits, lsb) => {
    const L = ramp(4800), R = ramp(4800, 0.25);
    const d = decodeWav(encodeWav([L, R], 44100, bits));
    expect(d.sampleRate).toBe(44100);
    expect(d.bitDepth).toBe(bits);
    for (const [src, out] of [[L, d.channels[0]], [R, d.channels[1]]] as const) {
      expect(out.length).toBe(src.length);
      let maxErr = 0;
      for (let i = 0; i < src.length; i++) maxErr = Math.max(maxErr, Math.abs(src[i] - out[i]));
      expect(maxErr).toBeLessThanOrEqual(lsb * 0.51);
    }
  });

  it('clips out-of-range samples and handles extremes', () => {
    const x = Float32Array.from([2, -2, 1, -1, 0]);
    const d24 = decodeWav(encodeWav([x], 8000, 24)).channels[0];
    expect(Array.from(d24)).toEqual([1, -1, 1, -1, 0]);
    const d16 = decodeWav(encodeWav([x], 8000, 16)).channels[0];
    expect(Array.from(d16)).toEqual([1, -1, 1, -1, 0]);
  });

  it('encodes zero frames', () => {
    const d = decodeWav(encodeWav([new Float32Array(0), new Float32Array(0)], 48000, 24));
    expect(d.channels.map((c) => c.length)).toEqual([0, 0]);
  });
});
