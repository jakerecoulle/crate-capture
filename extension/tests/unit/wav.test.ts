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

import { peakOf, readHeader, sha256Hex, sliceWav } from '../../lib/wav';
import { createHash } from 'node:crypto';

describe('sliceWav', () => {
  it('cuts a region byte-exactly and fixes the header', () => {
    const L = ramp(1000), R = ramp(1000, -0.5);
    const full = new Uint8Array(encodeWav([L, R], 44100, 24));
    const cut = new Uint8Array(sliceWav(full, 100, 350));
    const h = readHeader(cut);
    expect([h.frames, h.sampleRate, h.bitDepth, h.channels]).toEqual([250, 44100, 24, 2]);
    expect(new DataView(cut.buffer).getUint32(4, true)).toBe(cut.byteLength - 8);
    expect(cut.subarray(44)).toEqual(full.subarray(44 + 100 * 6, 44 + 350 * 6));
    const d = decodeWav(cut);
    expect(d.channels[0].length).toBe(250);
  });

  it('clamps out-of-range frames', () => {
    const full = encodeWav([ramp(10)], 8000, 24);
    expect(readHeader(sliceWav(full, -5, 99)).frames).toBe(10);
    expect(readHeader(sliceWav(full, 8, 3)).frames).toBe(0);
  });
});

describe('peakOf / sha256Hex / readHeader', () => {
  it('peak is 0 only for pure digital silence', () => {
    expect(peakOf([new Float32Array(100), new Float32Array(100)])).toBe(0);
    const x = new Float32Array(100);
    x[50] = -1e-7;
    expect(peakOf([new Float32Array(100), x])).toBeCloseTo(1e-7);
    expect(peakOf([x], 0, 50)).toBe(0); // range excludes the sample
  });

  it('sha256 matches node:crypto over the whole file', async () => {
    const buf = encodeWav([ramp(4800), ramp(4800, 0.3)], 48000, 24);
    expect(await sha256Hex(buf)).toBe(createHash('sha256').update(new Uint8Array(buf)).digest('hex'));
  });

  it('s24le header is byte-exact (48 kHz stereo, 1000 frames)', () => {
    const h = Buffer.from(encodeWav([new Float32Array(1000), new Float32Array(1000)], 48000, 24)).subarray(0, 44);
    const expected =
      '52494646' + '94170000' + '57415645' + '666d7420' + '10000000' + '0100' + '0200' + '80bb0000' + '00650400' + '0600' + '1800' + '64617461' + '70170000';
    // RIFF size = 36 + 6000 = 6036 (0x1794), data = 6000 (0x1770), byte rate 288000, block align 6, 24 bits
    expect(h.toString('hex')).toBe(expected);
  });

  it('readHeader rejects non-canonical files', () => {
    expect(() => readHeader(new Uint8Array(10))).toThrow();
  });
});

describe('wavHeader + Int16 chunks (v2 takes)', () => {
  it('decodes like encodeWav 16-bit', async () => {
    const { wavHeader } = await import('../../lib/wav');
    const l = new Float32Array([0, 0.5, -0.5, 1]);
    const r = new Float32Array([0.25, -0.25, 0, -1]);
    const inter = new Int16Array(8);
    for (let i = 0; i < 4; i++) {
      inter[2 * i] = Math.round(l[i] * 0x7fff);
      inter[2 * i + 1] = Math.round(r[i] * 0x7fff);
    }
    const bytes = new Uint8Array(await new Blob([wavHeader(4, 2, 44100, 16), inter.slice(0, 4), inter.slice(4)]).arrayBuffer());
    expect(Buffer.from(bytes)).toEqual(Buffer.from(encodeWav([l, r], 44100, 16)));
  });
});
