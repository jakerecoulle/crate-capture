// Contract rule 5: the phone always sends 16-bit PCM WAV, ≤ 2 channels. A PCM16 WAV goes as is
// (#166); anything else is decoded in the browser at 48 kHz and re-encoded here. Over 5:00 is refused
// before any decode (#167): 5 min of 48 kHz stereo is about 58 MB.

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

export const MAX_SECONDS = 5 * 60; // #167: longer drops are refused before any decode
export const DECODE_RATE = 48_000; // #166: non-WAV input is decoded at 48 kHz

export class TooLongError extends Error {
  code = 'TOO_LONG';
  constructor() { super('Longer than 5:00 — nothing was sent'); }
}

export interface WavInfo {
  format: number; // 1 = PCM, 3 = float, 0xFFFE = extensible
  channels: number;
  sampleRate: number;
  bits: number;
  byteRate: number;
  dataBytes: number;
}

/** Parse a RIFF/WAVE header (walks the chunks). Null if it isn't a WAV. */
export function parseWav(head: Uint8Array, totalSize = head.length): WavInfo | null {
  const v = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const tag = (o: number) => String.fromCharCode(...head.subarray(o, o + 4));
  if (head.length < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null;
  let fmt: Omit<WavInfo, 'dataBytes'> | null = null;
  for (let o = 12; o + 8 <= head.length;) {
    const id = tag(o);
    const size = v.getUint32(o + 4, true);
    if (id === 'fmt ' && o + 24 <= head.length) {
      let format = v.getUint16(o + 8, true);
      if (format === 0xfffe && size >= 40 && o + 34 <= head.length) format = v.getUint16(o + 32, true); // extensible: sub-format
      fmt = { format, channels: v.getUint16(o + 10, true), sampleRate: v.getUint32(o + 12, true),
        byteRate: v.getUint32(o + 16, true), bits: v.getUint16(o + 22, true) };
    } else if (id === 'data') {
      if (!fmt || !fmt.byteRate) return null;
      const avail = totalSize - (o + 8);
      const dataBytes = size === 0 || size === 0xffffffff ? avail : Math.min(size, avail);
      return { ...fmt, dataBytes };
    }
    o += 8 + size + (size & 1);
  }
  return null;
}

/** Already what rule 5 asks for: 16-bit PCM, 1 or 2 channels. Sent untouched (#166). */
export const isPassThrough = (w: WavInfo): boolean =>
  w.format === 1 && w.bits === 16 && (w.channels === 1 || w.channels === 2);

export const wavSeconds = (w: WavInfo): number => w.dataBytes / w.byteRate;

/** Duration from the media element's metadata, without decoding. Undefined if unknown (e.g. webm). */
export function probeDuration(blob: Blob, timeoutMs = 4000): Promise<number | undefined> {
  return new Promise((resolve) => {
    const a = document.createElement('audio');
    const url = URL.createObjectURL(blob);
    const done = (d: number | undefined) => {
      window.clearTimeout(t);
      a.removeAttribute('src');
      a.load();
      URL.revokeObjectURL(url);
      resolve(d !== undefined && Number.isFinite(d) && d > 0 ? d : undefined);
    };
    const t = window.setTimeout(() => done(undefined), timeoutMs);
    a.preload = 'metadata';
    a.muted = true;
    a.onloadedmetadata = () => done(a.duration);
    a.onerror = () => done(undefined);
    a.src = url;
  });
}

export interface PrepareOptions {
  knownSeconds?: number; // a recording knows its own length
  maxSeconds?: number;
  probe?: (b: Blob) => Promise<number | undefined>;
  decode?: (b: Blob) => Promise<Blob>;
}

/**
 * Rule 5 + #166/#167: return the WAV to send. PCM16 WAV (≤ 2 ch) passes through untouched; anything
 * else is decoded at 48 kHz and re-encoded. Over 5:00 throws TooLongError before decoding.
 * Throws BadAudioError if it can't be read.
 */
export async function prepareAudio(blob: Blob, o: PrepareOptions = {}): Promise<Blob> {
  const max = o.maxSeconds ?? MAX_SECONDS;
  const w = parseWav(new Uint8Array(await blob.slice(0, 1 << 20).arrayBuffer()), blob.size);
  if (w) {
    if (wavSeconds(w) > max) throw new TooLongError();
    if (isPassThrough(w)) return blob.type === 'audio/wav' ? blob : new Blob([blob], { type: 'audio/wav' });
  } else {
    const secs = o.knownSeconds ?? (await (o.probe ?? probeDuration)(blob));
    if (secs !== undefined && secs > max) throw new TooLongError();
  }
  const out = await (o.decode ?? decodeToWav)(blob);
  // Unknown length up front (e.g. webm without a duration): check the decoded length.
  const ow = parseWav(new Uint8Array(await out.slice(0, 64).arrayBuffer()), out.size);
  if (ow && wavSeconds(ow) > max) throw new TooLongError();
  return out;
}

/** Decode at 48 kHz and encode PCM16 WAV (≤ 2 channels). Throws BadAudioError. */
export async function decodeToWav(blob: Blob): Promise<Blob> {
  const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  let ctx: AudioContext;
  try {
    ctx = new Ctx({ sampleRate: DECODE_RATE }); // nothing is connected to the output: decoding makes no sound
  } catch {
    ctx = new Ctx();
  }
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
