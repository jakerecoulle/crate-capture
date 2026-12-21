// Deterministic test signal + analysis helpers for the capture e2e test.

/** Stereo test loop: different sines per channel + band-limited noise (makes alignment unique) + 1 kHz clicks every 0.5 s. */
export function makeSource(sr: number, seconds: number): Float32Array[] {
  const n = Math.round(sr * seconds);
  const chans: Float32Array[] = [];
  for (const [ch, f, seed] of [[0, 220, 12345], [1, 330, 67890]] as const) {
    const x = new Float32Array(n);
    let s = seed >>> 0;
    const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32) * 2 - 1;
    // 4 cascaded one-pole low-passes at ~1.5 kHz → band-limited noise
    const a = Math.exp((-2 * Math.PI * 1500) / sr);
    const st = [0, 0, 0, 0];
    for (let i = 0; i < n; i++) {
      let v = rnd();
      for (let k = 0; k < 4; k++) v = st[k] = (1 - a) * v + a * st[k];
      const t = i / sr;
      let click = 0;
      const tc = t % 0.5;
      if (ch === 0 && tc < 0.005) click = 0.3 * Math.sin(2 * Math.PI * 1000 * tc) * Math.sin((Math.PI * tc) / 0.005) ** 2;
      x[i] = 0.3 * Math.sin(2 * Math.PI * f * t) + 1.2 * v + click;
    }
    chans.push(x);
  }
  // fade loop seam is unnecessary for correlation; keep peak < 1
  let peak = 0;
  for (const c of chans) for (const v of c) peak = Math.max(peak, Math.abs(v));
  for (const c of chans) for (let i = 0; i < n; i++) c[i] *= 0.8 / peak;
  return chans;
}

/** Catmull-Rom sample of a periodic signal at fractional index p. */
function at(x: Float32Array, p: number): number {
  const n = x.length;
  const i = Math.floor(p);
  const t = p - i;
  const g = (k: number) => x[(((i + k) % n) + n) % n];
  const p0 = g(-1), p1 = g(0), p2 = g(1), p3 = g(2);
  return p1 + 0.5 * t * (p2 - p0 + t * (2 * p0 - 5 * p1 + 4 * p2 - p3 + t * (3 * (p1 - p2) + p3 - p0)));
}

export function fft(re: Float64Array, im: Float64Array, inverse = false) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((inverse ? 2 : -2) * Math.PI) / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const ar = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci;
        const ai = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
        re[i + k + len / 2] = re[i + k] - ar;
        im[i + k + len / 2] = im[i + k] - ai;
        re[i + k] += ar;
        im[i + k] += ai;
        const t = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = t;
      }
    }
  }
}

export interface Match {
  lagSamples: number; // offset into the source loop (source sample units, fractional)
  gain: number;
  correlation: number;
  snrDb: number;
  rms: number;
}

/**
 * Compare a captured channel (rate srC) with the source channel (rate srS; periodic unless hintSec is given).
 * Finds the loop offset by FFT cross-correlation on a window, refines it to sub-sample,
 * then measures gain, Pearson correlation and SNR over the whole capture.
 */
export function compare(
  cap: Float32Array,
  srC: number,
  src: Float32Array,
  srS: number,
  hintSec?: number, // approximate source time of cap[0]; enables a ±searchSec window search
  searchSec = 1.5,
): Match {
  const ratio = srS / srC; // source samples per captured sample
  const L = src.length;
  const k0 = hintSec === undefined ? 0 : Math.max(0, Math.round((hintSec - searchSec) * srS));
  const K = hintSec === undefined ? L : Math.round(2 * searchSec * srS);
  const W = Math.min(Math.floor((cap.length - 4) * ratio), 1 << 17);
  const N = 1 << Math.ceil(Math.log2(W + K));
  const capAt = (p: number) => {
    const i = Math.floor(p), t = p - i;
    const g = (k: number) => cap[Math.min(cap.length - 1, Math.max(0, i + k))];
    const p0 = g(-1), p1 = g(0), p2 = g(1), p3 = g(2);
    return p1 + 0.5 * t * (p2 - p0 + t * (2 * p0 - 5 * p1 + 4 * p2 - p3 + t * (3 * (p1 - p2) + p3 - p0)));
  };
  const cr = new Float64Array(N), ci = new Float64Array(N);
  for (let n = 0; n < W; n++) cr[n] = capAt(n / ratio);
  const sr = new Float64Array(N), si = new Float64Array(N);
  for (let n = 0; n < N; n++) {
    const j = k0 + n;
    sr[n] = hintSec === undefined ? src[j % L] : j < L ? src[j] : 0;
  }
  fft(cr, ci);
  fft(sr, si);
  for (let k = 0; k < N; k++) {
    const r = sr[k] * cr[k] + si[k] * ci[k]; // S * conj(C)
    const i = si[k] * cr[k] - sr[k] * ci[k];
    sr[k] = r;
    si[k] = i;
  }
  fft(sr, si, true);
  let best = 0;
  for (let k = 1; k < K; k++) if (sr[k] > sr[best]) best = k;
  const y0 = sr[Math.max(0, best - 1)], y1 = sr[best], y2 = sr[best + 1];
  const lag0 = k0 + best + (0.5 * (y0 - y2)) / (y0 - 2 * y1 + y2 || 1);

  // Fine: evaluate over the whole capture at capture rate; golden-section on lag for max correlation.
  const stats = (lag: number) => {
    let ss = 0, cc = 0, sc = 0;
    for (let n = 0; n < cap.length; n++) {
      const s = at(src, lag + n * ratio);
      ss += s * s;
      cc += cap[n] * cap[n];
      sc += s * cap[n];
    }
    return { ss, cc, sc, corr: sc / Math.sqrt(ss * cc || 1) };
  };
  let lo = lag0 - 1, hi = lag0 + 1;
  for (let it = 0; it < 30; it++) {
    const m1 = lo + (hi - lo) * 0.382, m2 = lo + (hi - lo) * 0.618;
    if (stats(m1).corr < stats(m2).corr) lo = m1;
    else hi = m2;
  }
  const lag = (lo + hi) / 2;
  const { ss, cc, sc, corr } = stats(lag);
  const gain = sc / ss;
  const err = cc - 2 * gain * sc + gain * gain * ss;
  return {
    lagSamples: lag,
    gain,
    correlation: corr,
    snrDb: 10 * Math.log10((gain * gain * ss) / Math.max(err, 1e-30)),
    rms: Math.sqrt(cc / cap.length),
  };
}

/** Pure stereo sine (same on both channels). */
export function makeSine(sr: number, seconds: number, freq: number, amp = 0.5): Float32Array[] {
  const n = Math.round(sr * seconds);
  const x = Float32Array.from({ length: n }, (_, i) => amp * Math.sin((2 * Math.PI * freq * i) / sr));
  return [x, x.slice()];
}

/** Dominant frequency (Hz) of x[from, from+n) with a Hann window, zero-padded ×4, parabolic peak interpolation. */
export function peakFrequency(x: Float32Array, sr: number, from = 0, len = x.length - from): number {
  const n = Math.min(len, x.length - from);
  const N = 1 << Math.ceil(Math.log2(n * 4));
  const re = new Float64Array(N), im = new Float64Array(N);
  for (let i = 0; i < n; i++) re[i] = x[from + i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1)));
  fft(re, im);
  const mag = (k: number) => Math.log(Math.hypot(re[k], im[k]) + 1e-12);
  let best = 1;
  for (let k = 2; k < N / 2; k++) if (Math.hypot(re[k], im[k]) > Math.hypot(re[best], im[best])) best = k;
  const a = mag(best - 1), b = mag(best), c = mag(best + 1);
  const delta = (0.5 * (a - c)) / (a - 2 * b + c || 1);
  return ((best + delta) * sr) / N;
}

export function rms(x: Float32Array, from = 0, to = x.length): number {
  let s = 0;
  for (let i = from; i < to; i++) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, to - from));
}
