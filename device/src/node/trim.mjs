// Silence trim for drops (D6, B2): cut head and tail below -60 dBFS, keep 50 ms of pad on each side.
// The kept frames are copied byte for byte (no re-encode). A drop whose kept audio is under 0.2 s is SILENT.
import { parseWav, peakAbs, sliceWav } from "./wavio.mjs";

export const TRIM_DEFAULTS = { thresholdDb: -60, padMs: 50, minKeepS: 0.2 };
const CHUNK = 8192;

function firstLoud(buf, info, thr) {
  for (let a = 0; a < info.frames; a += CHUNK) {
    const p = peakAbs(buf, info, a, Math.min(info.frames, a + CHUNK));
    for (let i = 0; i < p.length; i++) if (p[i] > thr) return a + i;
  }
  return -1;
}
function lastLoud(buf, info, thr) {
  for (let b = info.frames; b > 0; b -= CHUNK) {
    const a = Math.max(0, b - CHUNK), p = peakAbs(buf, info, a, b);
    for (let i = p.length - 1; i >= 0; i--) if (p[i] > thr) return a + i;
  }
  return -1;
}

// -> {silent, wav, info, head_ms, tail_ms, dur_s, in_dur_s}
export function trimSilence(buf, opts = {}) {
  const { thresholdDb, padMs, minKeepS } = { ...TRIM_DEFAULTS, ...opts };
  const info = parseWav(buf);
  const sr = info.sampleRate, inDur = info.frames / sr;
  const thr = Math.pow(10, thresholdDb / 20);
  const first = firstLoud(buf, info, thr);
  const ms = (frames) => Math.round((frames / sr) * 1000);
  if (first < 0) return { silent: true, wav: null, info, head_ms: ms(info.frames), tail_ms: 0, dur_s: 0, in_dur_s: inDur };
  const last = lastLoud(buf, info, thr);
  const pad = Math.round((padMs / 1000) * sr);
  const a = Math.max(0, first - pad), b = Math.min(info.frames, last + 1 + pad);
  const dur = (b - a) / sr;
  const out = { silent: dur < minKeepS, info, head_ms: ms(a), tail_ms: ms(info.frames - b), dur_s: Math.round(dur * 1000) / 1000, in_dur_s: inDur };
  out.wav = out.silent ? null : (a === 0 && b === info.frames ? buf : sliceWav(buf, info, a, b));
  return out;
}
