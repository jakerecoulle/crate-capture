// Contract rule 5: the phone always sends 16-bit PCM WAV. Every recording or picked file is decoded
// in the browser (decodeAudioData) and re-encoded here, at the decoded sample rate, ≤ 2 channels.

export class BadAudioError extends Error {
  code = 'BAD_AUDIO';
  constructor() { super("Couldn't read that audio"); }
}

/**
 * Float [-1, 1] → int16, clamped. Asymmetric like the decoder (Chromium reads PCM16 as s/32768
 * below zero and s/32767 above), so a 16-bit WAV round-trips bit-exact.
 */
export function toInt16(f: number): number {
  const s = Math.round(f < 0 ? f * 32768 : f * 32767);
  return s > 32767 ? 32767 : s < -32768 ? -32768 : s;
}

/** RIFF/WAVE, PCM format 1, 16-bit little endian, interleaved. Takes at most the first 2 channels. */
export function encodeWav(channels: Float32Array[], sampleRate: number): Uint8Array {
  const ch = channels.slice(0, 2);
  if (!ch.length || !Number.isInteger(sampleRate) || sampleRate <= 0) throw new BadAudioError();
  const frames = ch[0].length;
  const dataBytes = frames * ch.length * 2;
  const out = new Uint8Array(44 + dataBytes);
  const v = new DataView(out.buffer);
  const str = (o: number, s: string) => { for (let i = 0; i < s.length; i++) out[o + i] = s.charCodeAt(i); };
  str(0, 'RIFF'); v.setUint32(4, 36 + dataBytes, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, ch.length, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * ch.length * 2, true);
  v.setUint16(32, ch.length * 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, dataBytes, true);
  let o = 44;
  for (let i = 0; i < frames; i++) {
    for (const c of ch) { v.setInt16(o, toInt16(c[i] ?? 0), true); o += 2; }
  }
  return out;
}

/** Decode any audio the browser can read and return it as a WAV blob. Throws BadAudioError. */
export async function toWav(blob: Blob): Promise<Blob> {
  const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new Ctx(); // nothing is connected to the output: decoding makes no sound
  try {
    const buf = await ctx.decodeAudioData(await blob.arrayBuffer());
    if (!buf.length) throw new BadAudioError();
    const chans = Array.from({ length: Math.min(2, buf.numberOfChannels) }, (_, i) => buf.getChannelData(i));
    return new Blob([encodeWav(chans, buf.sampleRate) as BlobPart], { type: 'audio/wav' });
  } catch {
    throw new BadAudioError();
  } finally {
    void ctx.close().catch(() => {});
  }
}
