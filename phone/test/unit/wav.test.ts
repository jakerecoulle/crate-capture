// Contract rule 5: 16-bit PCM WAV, ≤ 2 channels; PCM16 WAV passes through (#166); 5:00 cap (#167).
import { describe, expect, it } from 'vitest';
import { BadAudioError, encodeWav, isPassThrough, parseWav, prepareAudio, toInt16, TooLongError, wavSeconds } from '../../src/wav';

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


function wavBytes(o: { format?: number; ch?: number; rate?: number; bits?: number; seconds?: number; list?: number }) {
  const { format = 1, ch = 2, rate = 44100, bits = 16, seconds = 0.01, list = 0 } = o;
  const ba = ch * bits / 8;
  const data = Math.round(seconds * rate) * ba;
  const extra = list ? 8 + list : 0;
  const b = Buffer.alloc(44 + extra + data);
  b.write('RIFF', 0); b.writeUInt32LE(b.length - 8, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(format, 20); b.writeUInt16LE(ch, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * ba, 28);
  b.writeUInt16LE(ba, 32); b.writeUInt16LE(bits, 34);
  let o2 = 36;
  if (list) { b.write('LIST', o2); b.writeUInt32LE(list, o2 + 4); o2 += 8 + list; }
  b.write('data', o2); b.writeUInt32LE(data, o2 + 4);
  return b;
}

describe('WAV pass-through and length (#166, #167)', () => {
  it('parses the header, skipping other chunks', () => {
    const w = parseWav(wavBytes({ ch: 1, rate: 22050, seconds: 2, list: 30 }))!;
    expect(w).toMatchObject({ format: 1, channels: 1, sampleRate: 22050, bits: 16 });
    expect(wavSeconds(w)).toBeCloseTo(2, 5);
    expect(parseWav(Buffer.from('ID3 not a wav at all'))).toBeNull();
  });
  it('only PCM16 mono/stereo passes through', () => {
    expect(isPassThrough(parseWav(wavBytes({}))!)).toBe(true);
    expect(isPassThrough(parseWav(wavBytes({ ch: 1 }))!)).toBe(true);
    expect(isPassThrough(parseWav(wavBytes({ bits: 24 }))!)).toBe(false);
    expect(isPassThrough(parseWav(wavBytes({ format: 3, bits: 32 }))!)).toBe(false);
    expect(isPassThrough(parseWav(wavBytes({ ch: 6 }))!)).toBe(false);
  });
  it('a PCM16 WAV is returned untouched, with no decode', async () => {
    const src = new Blob([wavBytes({ rate: 22050, seconds: 1 })], { type: 'audio/x-wav' });
    let decodes = 0;
    const out = await prepareAudio(src, { decode: async (b) => { decodes++; return b; } });
    expect(decodes).toBe(0);
    expect(Buffer.from(await out.arrayBuffer()).equals(Buffer.from(await src.arrayBuffer()))).toBe(true);
    expect(out.type).toBe('audio/wav');
  });
  it('over 5:00 is refused before any decode (WAV header, known length, probed length)', async () => {
    const neverDecode = async (): Promise<Blob> => { throw new Error('decoded'); };
    const long = new Blob([wavBytes({ ch: 1, rate: 8000, seconds: 301 })]);
    await expect(prepareAudio(long, { decode: neverDecode })).rejects.toBeInstanceOf(TooLongError);
    const longFloat = new Blob([wavBytes({ format: 3, bits: 32, ch: 1, rate: 8000, seconds: 301 })]);
    await expect(prepareAudio(longFloat, { decode: neverDecode })).rejects.toBeInstanceOf(TooLongError);
    const m4a = new Blob([new Uint8Array(100)]);
    await expect(prepareAudio(m4a, { knownSeconds: 300.5, decode: neverDecode })).rejects.toThrow('Longer than 5:00 — nothing was sent');
    await expect(prepareAudio(m4a, { probe: async () => 400, decode: neverDecode })).rejects.toBeInstanceOf(TooLongError);
  });
  it('exactly 5:00 is fine; unknown length is checked after decode', async () => {
    const five = new Blob([wavBytes({ ch: 1, rate: 8000, seconds: 300 })]);
    await expect(prepareAudio(five)).resolves.toBeInstanceOf(Blob);
    const webm = new Blob([new Uint8Array(100)]);
    const decodedLong = async () => new Blob([wavBytes({ ch: 1, rate: 8000, seconds: 302 })]);
    await expect(prepareAudio(webm, { probe: async () => undefined, decode: decodedLong })).rejects.toBeInstanceOf(TooLongError);
    const decodedOk = async () => new Blob([wavBytes({ ch: 1, rate: 8000, seconds: 3 })]);
    await expect(prepareAudio(webm, { probe: async () => undefined, decode: decodedOk })).resolves.toBeInstanceOf(Blob);
  });
});
