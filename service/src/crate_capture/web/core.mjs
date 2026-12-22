// Pure logic of the /label page (no DOM, no audio): unit-tested under node (tests/unit/reviews/core_test.mjs).
// The verdict rules mirror crate_capture/reviews.py: a chosen number within 2% of the shown value is
// "correct", of 2x "double", of 0.5x "half"; otherwise "wrong" with the value (the server refuses anything else).

export const TOL = 0.02;
export const BPM_MIN = 20;
export const BPM_MAX = 400;
export const TONICS = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
export const KEYS = TONICS.flatMap((t) => [`${t} major`, `${t} minor`]);
const LETTER = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
export const C4_HZ = 261.6256;

export function close(a, b) {
  return Number.isFinite(a) && Number.isFinite(b) && b > 0 && Math.abs(a / b - 1) <= TOL;
}

export function round1(x) {
  return Math.round(x * 10) / 10;
}

/** "F# minor" / "Gb minor" / "Bb major" -> {tonic, mode}; null for anything else (a mode is required). */
export function parseKey(name) {
  if (typeof name !== 'string') return null;
  const m = /^\s*([A-G])([#b]?)\s+(major|minor)\s*$/.exec(name);
  if (!m) return null;
  let t = LETTER[m[1]];
  if (m[2] === '#') t += 1;
  if (m[2] === 'b') t -= 1;
  return { tonic: (t + 12) % 12, mode: m[3] };
}

export function keyName(k) {
  return k ? `${TONICS[k.tonic]} ${k.mode}` : null;
}

export function relativeKey(name) {
  const k = parseKey(name);
  if (!k) return null;
  return k.mode === 'major'
    ? keyName({ tonic: (k.tonic + 9) % 12, mode: 'minor' })
    : keyName({ tonic: (k.tonic + 3) % 12, mode: 'major' });
}

export function sameKey(a, b) {
  const x = parseKey(a);
  const y = parseKey(b);
  return !!x && !!y && x.tonic === y.tonic && x.mode === y.mode;
}

/** Drone frequency: the tonic in one fixed octave, C4..B4 (A4 = 440 Hz). */
export function tonicHz(name) {
  const k = parseKey(name);
  return k ? C4_HZ * 2 ** (k.tonic / 12) : null;
}

/** The review fields for a chosen BPM against the shown value. */
export function bpmAnswer(value, shownBpm) {
  if (!Number.isFinite(value) || value < BPM_MIN || value > BPM_MAX) return null;
  if (Number.isFinite(shownBpm) && shownBpm > 0) {
    if (close(value, shownBpm)) return { bpm_verdict: 'correct' };
    if (close(value, 2 * shownBpm)) return { bpm_verdict: 'double' };
    if (close(value, shownBpm / 2)) return { bpm_verdict: 'half' };
  }
  return { bpm_verdict: 'wrong', true_bpm: round1(value) };
}

/** What a BPM answer resolves to (shown next to each button, T05). */
export function bpmResolves(answer, shownBpm) {
  if (!answer) return null;
  if (answer.true_bpm !== undefined) return answer.true_bpm;
  const f = { correct: 1, double: 2, half: 0.5 }[answer.bpm_verdict];
  return f && Number.isFinite(shownBpm) ? round1(shownBpm * f) : null;
}

/** The review fields for a chosen key name (or "none" for atonal) against the shown key. */
export function keyAnswer(name, shownKey) {
  if (name === 'none') return { key_verdict: 'wrong', atonal: true };
  const k = parseKey(name);
  if (!k) return null;
  const canon = keyName(k);
  if (shownKey && sameKey(canon, shownKey)) return { key_verdict: 'correct' };
  if (shownKey && sameKey(canon, relativeKey(shownKey))) return { key_verdict: 'relative' };
  return { key_verdict: 'wrong', true_key: canon };
}

/** Typed BPM: "87.5" or "87,5" -> 87.5; anything else (units, ranges, out of 20..400) -> null. */
export function parseTypedBpm(text) {
  if (typeof text !== 'string') return null;
  const t = text.trim().replace(',', '.');
  if (!/^\d{1,3}(\.\d+)?$/.test(t)) return null;
  const v = Number(t);
  return v >= BPM_MIN && v <= BPM_MAX ? v : null;
}

/** Tap tempo: >= 4 taps, median interval, rounded to 0.1; a gap > 2 s starts over. */
export class Tapper {
  constructor(minTaps = 4, resetMs = 2000) {
    this.minTaps = minTaps;
    this.resetMs = resetMs;
    this.taps = [];
  }
  tap(tMs) {
    const last = this.taps[this.taps.length - 1];
    if (last !== undefined && (tMs - last > this.resetMs || tMs <= last)) this.taps = [];
    this.taps.push(tMs);
    return this.estimate();
  }
  estimate() {
    if (this.taps.length < this.minTaps) return null;
    const iv = this.taps.slice(1).map((t, i) => t - this.taps[i]).sort((a, b) => a - b);
    const mid = iv.length >> 1;
    const med = iv.length % 2 ? iv[mid] : (iv[mid - 1] + iv[mid]) / 2;
    const bpm = round1(60000 / med);
    return bpm >= BPM_MIN && bpm <= BPM_MAX ? bpm : null;
  }
  reset() {
    this.taps = [];
  }
}

/** Beat k of the analysed grid in clip time: anchor + k * 60 / bpm (k may be negative). */
export function beatTimes(anchor, bpm, from, to) {
  const p = 60 / bpm;
  const out = [];
  for (let k = Math.ceil((from - anchor) / p - 1e-9) + 0; anchor + k * p < to - 1e-9; k++) {
    out.push({ k, t: anchor + k * p });
  }
  return out;
}

/**
 * Clicks to schedule in the AudioContext window [t0, t1) for a clip looping from ctx time `start` with
 * length `len`. Clicks are tied to clip positions, so they stay in phase across loops even when the clip is
 * not a whole number of beats (T65). Accent on k % beatsPerBar == 0 (beat 1 = the analysed downbeat).
 */
export function clicksInWindow({ start, len, anchor, bpm, beatsPerBar = 4 }, t0, t1) {
  if (!(len > 0) || !(bpm > 0) || t1 <= t0) return [];
  const out = [];
  const n0 = Math.max(0, Math.floor((t0 - start) / len));
  for (let n = n0; start + n * len < t1; n++) {
    const base = start + n * len;
    const from = Math.max(0, t0 - base);
    const to = Math.min(len, t1 - base);
    if (to <= from) continue;
    for (const b of beatTimes(anchor, bpm, from, to)) {
      out.push({ time: base + b.t, accent: (((b.k % beatsPerBar) + beatsPerBar) % beatsPerBar) === 0 });
    }
  }
  return out;
}

/** BPM choices for the metronome and the buttons: shown, x2, /2, then the other candidates. */
export function bpmChoices(shownBpm, candidates = []) {
  const out = [];
  const add = (value, label) => {
    if (!Number.isFinite(value) || value < BPM_MIN || value > BPM_MAX) return;
    if (out.some((c) => Math.abs(c.value - value) < 1e-6)) return;
    out.push({ value: round1(value), label });
  };
  if (Number.isFinite(shownBpm)) {
    add(shownBpm, 'shown');
    add(shownBpm * 2, 'x2');
    add(shownBpm / 2, '/2');
  }
  for (const c of candidates) if (!out.some((o) => close(c, o.value))) add(c, 'candidate');
  return out;
}

/** Key choices for the drone: shown, relative, then the other candidates. */
export function keyChoices(shownKey, candidates = []) {
  const out = [];
  const add = (name, label) => {
    const k = parseKey(name);
    if (!k) return;
    const canon = keyName(k);
    if (out.some((o) => o.name === canon)) return;
    out.push({ name: canon, label, mode: k.mode, hz: tonicHz(canon) });
  };
  add(shownKey, 'shown');
  add(relativeKey(shownKey), 'relative');
  for (const c of candidates) add(c, 'candidate');
  return out;
}

/** A review/1 body from the page's answers; null when nothing was answered. */
export function buildReview({ reviewId, captureId, bpm, key, downbeatOk, group }) {
  if (!bpm && !key && typeof downbeatOk !== 'boolean') return null;
  const body = {
    review_id: reviewId,
    capture_id: captureId,
    path: null,
    // an audit item answered on the page is still the audit sample (counts in /status.audit, gold "audit")
    source: group === 'audit' ? 'audit' : 'label_page',
    bpm_verdict: 'skip',
    key_verdict: 'skip',
    ...(bpm || {}),
    ...(key || {}),
  };
  if (typeof downbeatOk === 'boolean') body.downbeat_ok = downbeatOk;
  return body;
}
