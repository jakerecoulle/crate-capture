// Minimal PCM WAV encoder/decoder (RIFF, WAVE_FORMAT_PCM, 16- or 24-bit, little-endian).
// The capture path always writes 24-bit (pcm_s24le) at the AudioContext rate; 16-bit is kept for tests.

export type BitDepth = 16 | 24;

export function encodeWav(channels: Float32Array[], sampleRate: number, bitDepth: BitDepth): ArrayBuffer {
  const nch = channels.length;
  const frames = nch ? channels[0].length : 0;
  const bps = bitDepth / 8;
  const blockAlign = nch * bps;
  const dataBytes = frames * blockAlign;
  const buf = new ArrayBuffer(44 + dataBytes);
  const v = new DataView(buf);
  const str = (o: number, s: string) => [...s].forEach((ch, i) => v.setUint8(o + i, ch.charCodeAt(0)));
  str(0, 'RIFF');
  v.setUint32(4, 36 + dataBytes, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, nch, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * blockAlign, true);
  v.setUint16(32, blockAlign, true);
  v.setUint16(34, bitDepth, true);
  str(36, 'data');
  v.setUint32(40, dataBytes, true);

  const max = bitDepth === 16 ? 0x7fff : 0x7fffff;
  let o = 44;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < nch; c++) {
      const x = Math.max(-1, Math.min(1, channels[c][i]));
      const s = Math.round(x * max); // symmetric; -1 → -max (never -max-1)
      if (bitDepth === 16) {
        v.setInt16(o, s, true);
      } else {
        v.setUint8(o, s & 0xff);
        v.setUint8(o + 1, (s >> 8) & 0xff);
        v.setInt8(o + 2, s >> 16);
      }
      o += bps;
    }
  }
  return buf;
}

export interface DecodedWav {
  sampleRate: number;
  bitDepth: number;
  channels: Float32Array[];
}

export function decodeWav(input: ArrayBuffer | Uint8Array): DecodedWav {
  const u8 = input instanceof Uint8Array ? input : new Uint8Array(input);
  const v = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const tag = (o: number) => String.fromCharCode(...u8.subarray(o, o + 4));
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('not a RIFF/WAVE file');
  let o = 12;
  let fmt: { nch: number; sr: number; bits: number } | undefined;
  while (o + 8 <= u8.length) {
    const id = tag(o);
    const size = v.getUint32(o + 4, true);
    const body = o + 8;
    if (id === 'fmt ') {
      if (v.getUint16(body, true) !== 1) throw new Error('not PCM');
      fmt = { nch: v.getUint16(body + 2, true), sr: v.getUint32(body + 4, true), bits: v.getUint16(body + 14, true) };
    } else if (id === 'data') {
      if (!fmt) throw new Error('data before fmt');
      const bps = fmt.bits / 8;
      const frames = Math.floor(size / (bps * fmt.nch));
      const chs = Array.from({ length: fmt.nch }, () => new Float32Array(frames));
      let p = body;
      for (let i = 0; i < frames; i++) {
        for (let c = 0; c < fmt.nch; c++) {
          if (fmt.bits === 16) chs[c][i] = v.getInt16(p, true) / 0x7fff;
          else if (fmt.bits === 24) chs[c][i] = ((v.getInt8(p + 2) << 16) | (v.getUint8(p + 1) << 8) | v.getUint8(p)) / 0x7fffff;
          else throw new Error(`unsupported bit depth ${fmt.bits}`);
          p += bps;
        }
      }
      return { sampleRate: fmt.sr, bitDepth: fmt.bits, channels: chs };
    }
    o = body + size + (size & 1);
  }
  throw new Error('no data chunk');
}

export const WAV_HEADER_BYTES = 44;

/** Read the 44-byte header that encodeWav writes. Throws on anything else. */
export function readHeader(input: ArrayBuffer | Uint8Array) {
  const u8 = input instanceof Uint8Array ? input : new Uint8Array(input);
  const v = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const tag = (o: number) => String.fromCharCode(...u8.subarray(o, o + 4));
  if (u8.byteLength < WAV_HEADER_BYTES || tag(0) !== 'RIFF' || tag(8) !== 'WAVE' || tag(12) !== 'fmt ' || tag(36) !== 'data') {
    throw new Error('not a canonical 44-byte PCM WAV');
  }
  const channels = v.getUint16(22, true);
  const bitDepth = v.getUint16(34, true);
  const dataBytes = v.getUint32(40, true);
  const blockAlign = channels * (bitDepth / 8);
  return { channels, sampleRate: v.getUint32(24, true), bitDepth, blockAlign, frames: dataBytes / blockAlign, dataBytes };
}

/**
 * Cut frames [inFrame, outFrame) out of a canonical WAV without re-encoding (byte-exact samples).
 * Used for "Download WAV" of the marked region from the stored whole-buffer WAV.
 */
export function sliceWav(input: ArrayBuffer | Uint8Array, inFrame: number, outFrame: number): ArrayBuffer {
  const u8 = input instanceof Uint8Array ? input : new Uint8Array(input);
  const h = readHeader(u8);
  const a = Math.max(0, Math.min(h.frames, Math.floor(inFrame)));
  const b = Math.max(a, Math.min(h.frames, Math.floor(outFrame)));
  const n = (b - a) * h.blockAlign;
  const out = new Uint8Array(WAV_HEADER_BYTES + n);
  out.set(u8.subarray(0, WAV_HEADER_BYTES), 0);
  out.set(u8.subarray(WAV_HEADER_BYTES + a * h.blockAlign, WAV_HEADER_BYTES + b * h.blockAlign), WAV_HEADER_BYTES);
  const v = new DataView(out.buffer);
  v.setUint32(4, 36 + n, true);
  v.setUint32(40, n, true);
  return out.buffer;
}

/** Absolute peak of channels over frames [from, to). 0 means pure digital silence. */
export function peakOf(channels: Float32Array[], from = 0, to = Infinity): number {
  let peak = 0;
  for (const ch of channels) {
    const end = Math.min(to, ch.length);
    for (let i = Math.max(0, from); i < end; i++) {
      const x = Math.abs(ch[i]);
      if (x > peak) peak = x;
    }
  }
  return peak;
}

/** SHA-256 hex digest (WebCrypto; available in extension pages, workers and Node ≥ 19). */
export async function sha256Hex(data: ArrayBuffer | Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', data as BufferSource);
  return Array.from(new Uint8Array(d), (x) => x.toString(16).padStart(2, '0')).join('');
}

/**
 * Canonical 44-byte PCM header for `frames` frames. v2 takes are Int16 (review M4): the WAV is this header
 * followed by the worklet's interleaved chunks, joined in a Blob with no extra copy of the audio.
 */
export function wavHeader(frames: number, channels: number, sampleRate: number, bitDepth: BitDepth): ArrayBuffer {
  const blockAlign = channels * (bitDepth / 8);
  const dataBytes = frames * blockAlign;
  const buf = new ArrayBuffer(44);
  const v = new DataView(buf);
  const str = (o: number, s: string) => [...s].forEach((ch, i) => v.setUint8(o + i, ch.charCodeAt(0)));
  str(0, 'RIFF');
  v.setUint32(4, 36 + dataBytes, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, channels, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * blockAlign, true);
  v.setUint16(32, blockAlign, true);
  v.setUint16(34, bitDepth, true);
  str(36, 'data');
  v.setUint32(40, dataBytes, true);
  return buf;
}
