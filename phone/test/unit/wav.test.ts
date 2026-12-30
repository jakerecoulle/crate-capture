// Contract rule 5: 16-bit PCM WAV, ≤ 2 channels, decoded sample rate.
import { describe, expect, it } from 'vitest';
import { BadAudioError, encodeWav, toInt16 } from '../../src/wav';

describe('encodeWav', () => {
  it('writes a valid RIFF/WAVE PCM16 header and interleaved samples', () => {
    const l = new Float32Array([0, 0.5, -0.5, 1]);
    const r = new Float32Array([1, -1, 0.25, 0]);
    const w = Buffer.from(encodeWav([l, r], 48000));
    expect(w.length).toBe(44 + 4 * 2 * 2);
    expect(w.toString('ascii', 0, 4)).toBe('RIFF');
    expect(w.readUInt32LE(4)).toBe(w.length - 8);
    expect(w.toString('ascii', 8, 16)).toBe('WAVEfmt ');
    expect(w.readUInt16LE(20)).toBe(1); // PCM
    expect(w.readUInt16LE(22)).toBe(2); // channels
    expect(w.readUInt32LE(24)).toBe(48000);
    expect(w.readUInt32LE(28)).toBe(48000 * 4);
    expect(w.readUInt16LE(32)).toBe(4);
    expect(w.readUInt16LE(34)).toBe(16);
    expect(w.toString('ascii', 36, 40)).toBe('data');
    expect(w.readUInt32LE(40)).toBe(16);
    const s = Array.from({ length: 8 }, (_, i) => w.readInt16LE(44 + 2 * i));
    expect(s).toEqual([0, 32767, 16384, -32768, -16384, 8192, 32767, 0]); // 0.5*32767 rounds to 16384
  });
  it('keeps mono mono and drops channels past 2', () => {
    const m = Buffer.from(encodeWav([new Float32Array(10)], 44100));
    expect(m.readUInt16LE(22)).toBe(1);
    expect(m.length).toBe(44 + 20);
    const six = Array.from({ length: 6 }, () => new Float32Array(3));
    expect(Buffer.from(encodeWav(six, 44100)).readUInt16LE(22)).toBe(2);
  });
  it("int16 round-trips exactly with Chromium's decode (s/32768 below 0, s/32767 above) and clamps", () => {
    for (const s of [-32768, -12345, -1, 0]) expect(toInt16(Math.fround(s / 32768))).toBe(s);
    for (const s of [1, 12345, 29139, 32767]) expect(toInt16(Math.fround(s / 32767))).toBe(s);
    expect(toInt16(2)).toBe(32767);
    expect(toInt16(-2)).toBe(-32768);
  });
  it('rejects no channels or a bad rate', () => {
    expect(() => encodeWav([], 48000)).toThrow(BadAudioError);
    expect(() => encodeWav([new Float32Array(1)], 0)).toThrow("Couldn't read that audio");
  });
});
