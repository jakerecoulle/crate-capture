// WAV read/write for the v2 device (B2). No dependencies.
//
//   parseWav(buf)             -> {format:"pcm"|"float", sampleRate, channels, bitDepth, blockAlign, frames, dataOffset, dataBytes}
//   readFrames(buf, info)     -> Float32Array[] one per channel, samples in [-1, 1]
//   peakAbs(buf, info, a, b)  -> per-frame max |sample| over channels for frames [a, b) (Float32Array)
//   sliceWav(buf, info, a, b) -> a new WAV holding frames [a, b), the original bytes copied as is (lossless)
//   encodeWav({sampleRate, bitDepth:16|24|32, float?}, channels[]) -> Buffer
//
// Handles RIFF chunks in any order, odd chunk padding, WAVE_FORMAT_EXTENSIBLE, PCM 8/16/24/32 and float 32/64.

export class WavError extends Error {
  constructor(message) { super(message); this.code = "BAD_AUDIO"; }
}

const FMT_PCM = 1, FMT_FLOAT = 3, FMT_EXT = 0xfffe;

export function parseWav(buf) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  if (buf.length < 12 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    throw new WavError("not a WAV file (no RIFF/WAVE header)");
  }
  let off = 12, fmt = null, dataOffset = -1, dataBytes = 0;
  while (off + 8 <= buf.length) {
    const id = buf.toString("ascii", off, off + 4);
    let size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === "fmt ") {
      if (size < 16) throw new WavError("fmt chunk too short");
      let tag = buf.readUInt16LE(body);
      const channels = buf.readUInt16LE(body + 2);
      const sampleRate = buf.readUInt32LE(body + 4);
      const blockAlign = buf.readUInt16LE(body + 12);
      const bitDepth = buf.readUInt16LE(body + 14);
      if (tag === FMT_EXT && size >= 40) tag = buf.readUInt16LE(body + 24);   // SubFormat GUID starts with the tag
      fmt = { tag, channels, sampleRate, blockAlign, bitDepth };
    } else if (id === "data") {
      dataOffset = body;
      // a streaming writer may leave size 0 or 0xFFFFFFFF: take what is there
      if (size === 0 || size === 0xffffffff || body + size > buf.length) size = buf.length - body;
      dataBytes = size;
    }
    off = body + size + (size & 1);
  }
  if (!fmt) throw new WavError("no fmt chunk");
  if (dataOffset < 0) throw new WavError("no data chunk");
  const { tag, channels, sampleRate, blockAlign, bitDepth } = fmt;
  let format;
  if (tag === FMT_PCM && [8, 16, 24, 32].includes(bitDepth)) format = "pcm";
  else if (tag === FMT_FLOAT && (bitDepth === 32 || bitDepth === 64)) format = "float";
  else throw new WavError(`unsupported WAV encoding (tag ${tag}, ${bitDepth} bit)`);
  if (!(channels >= 1) || !(sampleRate > 0) || blockAlign !== channels * (bitDepth / 8)) throw new WavError("inconsistent fmt chunk");
  const frames = Math.floor(dataBytes / blockAlign);
  return { format, sampleRate, channels, bitDepth, blockAlign, frames, dataOffset, dataBytes: frames * blockAlign };
}

function sampleReader(info) {
  const { format, bitDepth } = info;
  if (format === "float") return bitDepth === 32 ? (b, o) => b.readFloatLE(o) : (b, o) => b.readDoubleLE(o);
  if (bitDepth === 8) return (b, o) => (b[o] - 128) / 128;
  if (bitDepth === 16) return (b, o) => b.readInt16LE(o) / 32768;
  if (bitDepth === 24) return (b, o) => b.readIntLE(o, 3) / 8388608;
  return (b, o) => b.readInt32LE(o) / 2147483648;
}

export function readFrames(buf, info = parseWav(buf)) {
  const rd = sampleReader(info), bps = info.bitDepth / 8;
  const out = Array.from({ length: info.channels }, () => new Float32Array(info.frames));
  for (let f = 0, o = info.dataOffset; f < info.frames; f++) {
    for (let c = 0; c < info.channels; c++, o += bps) out[c][f] = rd(buf, o);
  }
  return out;
}

// Per-frame peak over channels, frames [a, b). Used by trim.mjs without a full float copy.
export function peakAbs(buf, info, a = 0, b = info.frames) {
  const rd = sampleReader(info), bps = info.bitDepth / 8;
  const out = new Float32Array(Math.max(0, b - a));
  for (let f = a, o = info.dataOffset + a * info.blockAlign; f < b; f++) {
    let m = 0;
    for (let c = 0; c < info.channels; c++, o += bps) { const v = Math.abs(rd(buf, o)); if (v > m) m = v; }
    out[f - a] = m;
  }
  return out;
}

function header(info, dataBytes) {
  const tag = info.format === "float" ? FMT_FLOAT : FMT_PCM;
  const h = Buffer.alloc(44);
  h.write("RIFF", 0, "ascii"); h.writeUInt32LE(36 + dataBytes + (dataBytes & 1), 4); h.write("WAVE", 8, "ascii");
  h.write("fmt ", 12, "ascii"); h.writeUInt32LE(16, 16); h.writeUInt16LE(tag, 20); h.writeUInt16LE(info.channels, 22);
  h.writeUInt32LE(info.sampleRate, 24); h.writeUInt32LE(info.sampleRate * info.blockAlign, 28);
  h.writeUInt16LE(info.blockAlign, 32); h.writeUInt16LE(info.bitDepth, 34);
  h.write("data", 36, "ascii"); h.writeUInt32LE(dataBytes, 40);
  return h;
}

export function sliceWav(buf, info, a, b) {
  a = Math.max(0, Math.min(a, info.frames)); b = Math.max(a, Math.min(b, info.frames));
  const start = info.dataOffset + a * info.blockAlign, end = info.dataOffset + b * info.blockAlign;
  const parts = [header(info, end - start), buf.subarray(start, end)];
  if ((end - start) & 1) parts.push(Buffer.alloc(1));
  return Buffer.concat(parts);
}

export function encodeWav({ sampleRate, bitDepth = 24, float = false }, channels) {
  const n = channels.length, frames = n ? channels[0].length : 0, bps = bitDepth / 8;
  const info = { format: float ? "float" : "pcm", sampleRate, channels: n, bitDepth, blockAlign: n * bps };
  const data = Buffer.alloc(frames * info.blockAlign);
  const clamp = (v) => (v > 1 ? 1 : v < -1 ? -1 : v);
  for (let f = 0, o = 0; f < frames; f++) {
    for (let c = 0; c < n; c++, o += bps) {
      const v = clamp(channels[c][f]);
      if (float) data.writeFloatLE(v, o);
      else if (bitDepth === 16) data.writeInt16LE(Math.round(v * 32767), o);
      else if (bitDepth === 24) data.writeIntLE(Math.round(v * 8388607), o, 3);
      else if (bitDepth === 32) data.writeInt32LE(Math.round(v * 2147483647), o);
      else throw new WavError("encodeWav: bitDepth 16, 24 or 32");
    }
  }
  return Buffer.concat([header(info, data.length), data]);
}

// A sine tone at `dbfs` (e.g. -40), used by the spike harness and the tests.
export function tone({ seconds, sampleRate = 44100, channels = 2, hz = 440, dbfs = -40, bitDepth = 24, padSilenceS = 0 }) {
  const amp = Math.pow(10, dbfs / 20), pad = Math.round(padSilenceS * sampleRate), n = Math.round(seconds * sampleRate);
  const ch = new Float32Array(pad + n + pad);
  for (let i = 0; i < n; i++) ch[pad + i] = amp * Math.sin((2 * Math.PI * hz * i) / sampleRate);
  return encodeWav({ sampleRate, bitDepth }, Array.from({ length: channels }, () => ch));
}
