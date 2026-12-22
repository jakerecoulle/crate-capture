// crate-capture device panel (F14), runs in the same Node for Max process as main.mjs.
// Spec §5 "Panel (F14)"; rulings .team/design/wave3-rulings.md F14 A1-A10, F17 A3/A4, F12 A6/A7/A10.
//
// R1 first: the panel never decides a level and never hides one.
//   * an item leaves a list only when the service stops returning it (no optimistic removal)
//   * a failed POST keeps the item, shows the error, and a retry reuses the same review_id
//   * the service being down never reads as "nothing to review": counts show "?" and buttons are off
//   * calibrating is shown unless the service says calibrating=false; a failed /health never flips it off
//   * Apply writes the service's own name and colour; a corrected value can only lower the colour
//   * a plain Apply is not a label (A3); only an Apply with a value the user changed posts source=apply
//
// Max wiring (attachToMax): node.script receives "selection <json>", "drop <path...>" and "ui_* ..." messages,
// and sends "panel <widget> <args...>" to the patcher. See device/tools/f14_patcher.py.
import crypto from "node:crypto";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import { LEVELS, LEVEL_RGB, COLOR_INDEX, sanitizeName, checkPath, validateRequest, isFlagged } from "./plan.mjs";

export const UI_VERSION = "f14-1";
export const DEFAULTS = Object.freeze({
  debounceMs: 200,            // review.changed burst -> one reload
  selectionDebounceMs: 250,   // T51: ten selections in 1 s -> one request
  healthEveryMs: 60000,       // T40
  statusEveryMs: 30000,
  insertWaitMs: 30000,        // T31: no ack in 30 s -> "waiting for the set"
  promptMs: 30000,            // T17: an unanswered prompt is a No
  orphanEveryMs: 5000,
  orphanTries: 5,
  pageSize: 50,               // T24/T37
  confirmAllOver: 10,         // T37
  auditLimit: 500,
  leaseTtlS: 60,              // fallback only (same as the brain): the poll's ttl_s, then /status inserter.ttl_s, win (F6b)
});
export const KEY_TONICS = Object.freeze(["C", "Db", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"]);
export const KEY_NAMES = Object.freeze(KEY_TONICS.flatMap((t) => [`${t} major`, `${t} minor`]));
export const AUDIO_EXT = Object.freeze(["wav", "wave", "aif", "aiff", "flac", "mp3", "m4a", "aac", "ogg", "caf"]);
export const FAILED_TRACK_NAME = "? capture failed";
// "What the colors mean" (the panel's (i) toggle). The text lives in contracts/ui/legend.v1.json so the
// Chrome popup can reuse it; the copy below is only a fallback if that file is missing next to the device.
const LEGEND_FALLBACK = { title: "What the colors mean", items: [
  { icon: "🟢", label: "green", text: "confident: no banner." },
  { icon: "🟡", label: "yellow", text: "check this: banner, no sound." },
  { icon: "🔴", label: "red", text: "don't trust: immediate banner, plus a sound if enabled." },
  { icon: "⚠️", label: "service down", text: "service down for about 3 min: banner." },
  { icon: "🔔", label: "bundling", text: "captures within 10 s are bundled into one summary banner; a red always gets its own banner." },
] };
export function loadLegend(url = new URL("../../../contracts/ui/legend.v1.json", import.meta.url)) {
  try {
    const j = JSON.parse(fsSync.readFileSync(url, "utf8"));
    if (j && Array.isArray(j.items) && j.items.every((i) => typeof i.text === "string")) return j;
  } catch { /* fallback */ }
  return LEGEND_FALLBACK;
}
export const LEGEND = loadLegend();
// Plain-text form: the icon plus the word, so it still reads if the Max font has no emoji.
export function legendText(legend = LEGEND) {
  return [legend.title, ...legend.items.map((i) =>
    `${i.icon ?? ""} ${i.text.toLowerCase().startsWith(String(i.label).toLowerCase()) ? "" : i.label + ": "}${i.text}`.replace(/\s+/g, " ").trim())].join("\n");
}
const ANALYSIS_FAILED_CODES = ["ANALYZER_UNAVAILABLE", "ANALYSIS_FAILED"];
const SEP = " · ";
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isNum = (v) => typeof v === "number" && Number.isFinite(v);

// ------------------------------------------------------------------ formatting
// Mirrors service scoring/naming.fmt_bpm: an integer when within 0.05 of one, else one decimal.
export function fmtBpm(x) {
  if (!isNum(x)) return "??";
  const r = Math.round(x);
  if (Math.abs(x - r) <= 0.05 + 1e-9) return String(r);
  return (Math.round(x * 10) / 10).toFixed(1);
}
export function shortKey(k) {
  const m = /^(\S+) (major|minor)$/.exec(String(k ?? ""));
  return m ? `${m[1]} ${m[2] === "major" ? "maj" : "min"}` : "??";
}
export function relativeKey(k) {
  const m = /^(\S+) (major|minor)$/.exec(String(k ?? ""));
  if (!m) return null;
  const t = KEY_TONICS.indexOf(m[1]);
  if (t < 0) return null;
  return m[2] === "minor" ? `${KEY_TONICS[(t + 3) % 12]} major` : `${KEY_TONICS[(t + 9) % 12]} minor`;
}
export function parseBpmInput(s) {
  const str = typeof s === "number" ? String(s) : typeof s === "string" ? s.trim() : "";
  if (!/^\d{1,3}(\.\d+)?$/.test(str)) return { ok: false, error: "type a tempo between 20 and 400" };
  const v = Number(str);
  if (!(v >= 20 && v <= 400)) return { ok: false, error: "type a tempo between 20 and 400" };
  return { ok: true, value: v };
}
export function parseKeyInput(s) {
  const str = String(s ?? "").trim();
  return KEY_NAMES.includes(str) ? { ok: true, value: str } : { ok: false, error: "pick one of the 24 key names" };
}

// Short texts for the commonest codes; any other code is shown raw (T21: never dropped).
const REASON_TEXT = {
  EST_OCTAVE: "estimators differ by x2", OCTAVE_AMBIGUOUS: "tempo could be double", META_OCTAVE: "Samplette tempo is an octave",
  EST_DISAGREE: "estimators disagree", ESTIMATOR_CONFLICT: "estimators conflict", LOW_BEAT_CONF: "weak beats",
  TEMPO_DRIFT: "tempo drifts", DRIFT_SEVERE: "tempo drifts a lot", NO_BEATS: "no tempo found", AUDIO_SHORT: "under 30 s",
  EST_RELATIVE: "relative key possible", EST_PARALLEL: "major/minor unclear", EST_FIFTH: "a fifth apart",
  LOW_MARGIN: "key margin low", VERY_LOW_MARGIN: "key margin very low", KEY_FAILED: "no key found",
  DOWNBEAT_UNRELIABLE: "downbeat unsure", ANALYSIS_FAILED: "analysis failed", ANALYZER_UNAVAILABLE: "analyzer unavailable",
  INSERT_FAILED: "insert failed", WARP_FAILED: "warp failed", UNSAVED_CLIP: "clip not saved to a file",
  PREVIOUS_INSERT_FAILED: "a failed insert left a red track", WARP_UNAVAILABLE: "no warp", REGION_SPANS_TRACKS: "region spans two songs",
};
export function reasonText(code) {
  return REASON_TEXT[code] ? `${code} (${REASON_TEXT[code]})` : String(code);
}
// M1 (features.key = false): the service marks key `enabled: false`; the panel then never shows key
// values, reasons or key buttons. An older result without the flag still shows key.
export const keyOn = (result) => result?.key?.enabled !== false;

// Every non-green dimension's reasons, BPM first (T21).
export function reasonLines(result) {
  const out = [];
  if (!isObj(result)) return out;
  for (const dim of ["bpm", "key", "downbeat", "system"]) {
    if (dim === "key" && !keyOn(result)) continue;
    const d = result[dim];
    if (!isObj(d)) continue;
    const rs = Array.isArray(d.reasons) ? d.reasons : [];
    if (d.level !== "green" || rs.length) out.push(`${dim} ${d.level ?? "?"}: ${rs.length ? rs.map(reasonText).join(", ") : "no reason given"}`);
  }
  return out;
}

function age(iso, nowMs) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "?";
  const s = Math.max(0, Math.round((nowMs - t) / 1000));
  if (s < 90) return `${s} s`;
  if (s < 5400) return `${Math.round(s / 60)} min`;
  if (s < 172800) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / 86400)} d`;
}

// ------------------------------------------------------------------ lists
export const isFailedInsert = (c) => c?.state === "insert_failed";
const rank = (c) => (isFailedInsert(c) ? 0 : c?.level === "red" ? 1 : c?.level === "yellow" ? 2 : 3);
// A5: failed inserts, then red, then yellow; newest first within each.
export function sortReview(items) {
  return [...items].sort((a, b) => rank(a) - rank(b) || String(b.created_at).localeCompare(String(a.created_at)));
}
// Inbox and Insert all: oldest first (T35).
export function sortInbox(items) {
  return [...items].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
}
// Merge lists by capture_id, keeping the first copy.
export function mergeById(...lists) {
  const seen = new Set(), out = [];
  for (const l of lists) for (const c of l ?? []) {
    if (!c || typeof c.capture_id !== "string" || seen.has(c.capture_id)) continue;
    seen.add(c.capture_id); out.push(c);
  }
  return out;
}
export function itemTitle(c) {
  const d = c?.result?.display;
  return sanitizeName(d?.track_name || c?.capture_id || "?");
}
export function itemRow(c, nowMs, extra = "") {
  const tag = isFailedInsert(c) ? "FAILED" : c?.level === "red" ? "RED" : c?.level === "yellow" ? "YELLOW" : c?.level === "green" ? "GREEN" : "NO LEVEL";
  const name = c?.result?.display?.clip_name ? ` | ${sanitizeName(c.result.display.clip_name)}` : "";
  return `${tag} ${itemTitle(c)}${name} | ${age(c?.created_at, nowMs)}${extra ? " | " + extra : ""}`;
}

// ------------------------------------------------------------------ review bodies (T03/T04/T23)
// press = {dim: "bpm"|"key"|"both", action, value?}. The dimension the user did not act on is "skip" (T04).
// Returns {ok, body} | {ok:false, error}. Skip is not posted at all (T05, F17 A1).
export function reviewBody(press, { capture_id = null, path = null, source, review_id, result }) {
  if (!["needs_review", "audit", "apply"].includes(source)) return { ok: false, error: `bad source ${source}` };
  if (!(capture_id || path)) return { ok: false, error: "no capture or path" };
  const body = { review_id, capture_id: capture_id ?? null, path: path ?? null, source, bpm_verdict: "skip", key_verdict: "skip" };
  const bpm = result?.bpm?.value, key = result?.key?.value;
  const p = press ?? {};
  if (p.action === "skip") return { ok: false, error: "skip is not posted", skip: true };
  if (p.dim === "key" && !keyOn(result)) return { ok: false, error: "key is off in this version" };
  if (p.dim === "both" && !keyOn(result)) {
    // BPM-only MVP: Confirm confirms the BPM; key stays "skip"
    if (p.action !== "confirm") return { ok: false, error: "both dimensions can only be confirmed together" };
    if (!isNum(bpm)) return { ok: false, error: "nothing to confirm: no BPM" };
    body.bpm_verdict = "correct";
    return { ok: true, body };
  }
  if (p.dim === "both") {
    if (p.action !== "confirm") return { ok: false, error: "both dimensions can only be confirmed together" };
    if (!isNum(bpm) || !KEY_NAMES.includes(key)) return { ok: false, error: "nothing to confirm: a value is missing" };
    body.bpm_verdict = "correct"; body.key_verdict = "correct";
    return { ok: true, body };
  }
  if (p.dim === "bpm") {
    if (p.action === "confirm") { if (!isNum(bpm)) return { ok: false, error: "no BPM to confirm" }; body.bpm_verdict = "correct"; }
    else if (p.action === "double" || p.action === "half") {
      if (!isNum(bpm)) return { ok: false, error: "no BPM value" };
      body.bpm_verdict = p.action;
      body.true_bpm = Math.round((p.action === "double" ? bpm * 2 : bpm / 2) * 1000) / 1000;
    } else if (p.action === "pick" || p.action === "type") {
      const v = parseBpmInput(p.value);
      if (!v.ok) return v;
      body.bpm_verdict = "wrong"; body.true_bpm = v.value;
    } else return { ok: false, error: `unknown BPM action ${p.action}` };
    return { ok: true, body };
  }
  if (p.dim === "key") {
    if (p.action === "confirm") { if (!KEY_NAMES.includes(key)) return { ok: false, error: "no key to confirm" }; body.key_verdict = "correct"; }
    else if (p.action === "relative") {
      const r = relativeKey(key);
      if (!r) return { ok: false, error: "no key value" };
      body.key_verdict = "relative"; body.true_key = r;
    } else if (p.action === "pick") {
      const k = parseKeyInput(p.value);
      if (!k.ok) return k;
      if (k.value === key) body.key_verdict = "correct";
      else { body.key_verdict = "wrong"; body.true_key = k.value; }
    } else return { ok: false, error: `unknown key action ${p.action}` };
    return { ok: true, body };
  }
  return { ok: false, error: `unknown dimension ${p.dim}` };
}
const pressKey = (p) => `${p?.dim}|${p?.action}|${p?.value ?? ""}`;

// ------------------------------------------------------------------ calibrating (T12)
// health: last /health body or null; failed: the last call failed. prev: the previous state.
export function calibratingState(health, failed, prev = null) {
  if (failed) {
    const was = prev?.calibrating;
    return { calibrating: was === false ? "unknown" : true, known: false, text: was === false ? "calibration unknown (service unreachable)" : "calibrating" };
  }
  if (isObj(health) && health.calibrating === false) return { calibrating: false, known: true, text: "" };
  return { calibrating: true, known: true, text: "calibrating" };
}
// How a level reads next to the calibrating state (T12/T41).
export function levelWords(level, cal) {
  if (level !== "green") return level ?? "no level";
  if (cal?.calibrating === false) return "green";
  if (cal?.calibrating === "unknown") return "green (calibration unknown)";
  return "green, calibrating, not verified";
}

// ------------------------------------------------------------------ analyze-in-Live
// What can be analyzed from a selection (T52/T53). Returns {ok, path} | {ok:false, code?, message, level?}.
export function analyzable(sel) {
  if (!isObj(sel) || sel.kind === "none") return { ok: false, message: "Select an audio clip to analyze it." };
  if (sel.kind === "error") return { ok: false, message: `cannot read the selection: ${sel.message ?? "?"}` };
  if (sel.kind === "midi") return { ok: false, message: "cannot analyze: this is a MIDI clip." };
  if (sel.kind !== "audio") return { ok: false, message: "cannot analyze this selection." };
  if (!sel.file_path) {
    return { ok: false, code: "UNSAVED_CLIP", level: "red",
      message: "red UNSAVED_CLIP: this clip has no file on disk. Save or consolidate it, then select it again." };
  }
  const bad = checkPath(sel.file_path, { wav: false });
  if (bad) return { ok: false, message: `cannot analyze: ${bad.message}` };
  return { ok: true, path: sel.file_path };
}

// Seconds from the file start for a beat on a warped clip: piecewise linear over the warp markers.
export function beatToSeconds(beat, markers) {
  const m = (markers ?? []).filter((x) => isNum(x?.beat_time) && isNum(x?.sample_time)).sort((a, b) => a.beat_time - b.beat_time);
  if (m.length < 2 || !isNum(beat)) return null;
  let i = 0;
  while (i < m.length - 2 && beat > m[i + 1].beat_time) i++;
  const a = m[i], b = m[i + 1];
  if (!(b.beat_time > a.beat_time)) return null;
  return a.sample_time + (beat - a.beat_time) * (b.sample_time - a.sample_time) / (b.beat_time - a.beat_time);
}
// m4: the region from the clip's start/end markers. null = whole file (and why).
export function regionFromClip(sel) {
  if (!isObj(sel) || !isNum(sel.start_marker) || !isNum(sel.end_marker)) return { region: null, note: "whole file (no clip markers)" };
  let a, b;
  if (sel.warping === 1) {
    a = beatToSeconds(sel.start_marker, sel.warp_markers);
    b = beatToSeconds(sel.end_marker, sel.warp_markers);
    if (a === null || b === null) return { region: null, note: "whole file (warp markers unreadable)" };
  } else { a = sel.start_marker; b = sel.end_marker; }
  const dur = isNum(sel.sample_length) && isNum(sel.sample_rate) && sel.sample_rate > 0 ? sel.sample_length / sel.sample_rate : null;
  a = Math.max(0, a);
  if (dur !== null && b > dur && b - dur <= 0.005) b = dur;
  if (!(b > a) || (dur !== null && b > dur)) return { region: null, note: "whole file (clip markers outside the file)" };
  if (dur !== null && a <= 0.01 && dur - b <= 0.01) return { region: null, note: "whole file" };
  const r3 = (x) => Math.round(x * 1000) / 1000;
  return { region: { start_s: r3(a), end_s: r3(b) }, note: `region ${r3(a)}-${r3(b)} s` };
}

// live.drop / Finder drop (T57, A7). args: Max atoms. Returns {ok, path, note} | {ok:false, message}.
export function normalizeDrop(args) {
  const toks = (Array.isArray(args) ? args : [args]).map((a) => String(a));
  const starts = (t) => t.startsWith("/") || t.startsWith("file:") || /^[^/:]+:\//.test(t);
  const paths = [];
  for (const t of toks) {
    if (!paths.length || starts(t)) paths.push(t);
    else paths[paths.length - 1] += " " + t;   // Max split a path at a space
  }
  const conv = (p) => {
    if (p.startsWith("file:")) {
      try { return decodeURIComponent(new URL(p).pathname); } catch { return null; }
    }
    const m = /^[^/:]+:(\/.*)$/.exec(p);
    return m ? m[1] : p;
  };
  const files = paths.map(conv).filter((p) => p !== null);
  if (!files.length) return { ok: false, message: "nothing was dropped" };
  const audio = files.filter((p) => {
    const ext = /\.([A-Za-z0-9]+)$/.exec(p)?.[1]?.toLowerCase();
    return !p.endsWith("/") && ext && AUDIO_EXT.includes(ext);
  });
  if (!audio.length) {
    const p = files[0];
    const what = p.endsWith("/") || !/\.[A-Za-z0-9]+$/.test(p) ? "a folder" : /\.als$/i.test(p) ? "a Live set" : /\.amxd$/i.test(p) ? "a device" : "not an audio file";
    return { ok: false, message: `cannot analyze ${what}: drop one audio file` };
  }
  const bad = checkPath(audio[0], { wav: false });
  if (bad) return { ok: false, message: `cannot analyze: ${bad.message}` };
  return { ok: true, path: audio[0], note: files.length > 1 ? `analyzing the first audio file of ${files.length} dropped` : "" };
}

// ------------------------------------------------------------------ Apply (T08/T09/T16/T58-T63)
// Can this result be written to a clip at all? {ok} | {ok:false, code, message}.
export function checkResultForApply(result, { healthVersion = null } = {}) {
  const no = (code, message) => ({ ok: false, code, message });
  if (!isObj(result)) return no("NO_RESULT", "no result: analyze again");
  if (!LEVELS.includes(result.level)) return no("NO_LEVEL", "the result has no level: analyze again");
  for (const dim of ["bpm", "key", "downbeat", "system"]) {
    if (!LEVELS.includes(result[dim]?.level)) return no("NO_LEVEL", `the result has no ${dim} level: analyze again`);
  }
  if (healthVersion && result.analyzer_version?.service !== healthVersion) {
    return no("VERSION_MISMATCH", `result from analyzer ${result.analyzer_version?.service ?? "?"}, service is ${healthVersion}: analyze again`);
  }
  const d = result.display;
  if (!isObj(d) || typeof d.clip_name !== "string" || !sanitizeName(d.clip_name)) return no("NO_NAME", "the result has no clip name");
  if (d.color_rgb !== LEVEL_RGB[result.level]) return no("COLOR_MISMATCH", `colour ${d.color_rgb} is not the ${result.level} colour`);
  const flagged = isFlagged(sanitizeName(d.clip_name));
  if (result.level === "green" && flagged) return no("NAME_FLAG_MISMATCH", "a green name with ? or !");
  if (result.level !== "green" && !flagged) return no("NAME_FLAG_MISMATCH", `a ${result.level} name without ?`);
  const w = result.warp;
  if (!isObj(w)) return no("NO_WARP", "the result has no warp");
  if (w.mode === "none") {
    if (result.level === "green") return no("NO_WARP", "an unwarped result can never be green");
    return { ok: true };
  }
  if (w.mode !== "markers" || !Array.isArray(w.markers) || w.markers.length < 2) return no("NO_WARP", "warp needs at least 2 markers");
  let prev = null;
  for (const m of w.markers) {
    if (!isNum(m?.beat_time) || !isNum(m?.sample_time) || m.sample_time < 0) return no("BAD_MARKER", "a warp marker is not finite");
    if (prev && !(m.beat_time > prev.beat_time && m.sample_time > prev.sample_time)) return no("BAD_MARKER", "warp markers do not increase");
    prev = m;
  }
  return { ok: true };
}
export const isAnalysisFailure = (result) =>
  ANALYSIS_FAILED_CODES.some((c) => (result?.system?.reasons ?? []).includes(c)) && result?.warp?.mode === "none";
// m5 reconcile: an existing clip whose analysis failed only gets a "? " prefix (idempotent).
export function failedExistingName(original) {
  const o = sanitizeName(String(original ?? "").replace(/\s+/g, " ").trim());
  if (o.startsWith("? ")) return o;
  return o ? sanitizeName(`? ${o}`) : "?";
}
// The tempo the clip name shows (name BPM == warp BPM); x2 and /2 apply to it, in the name and the label.
// M1 octave crop: the markers are written at region.octave.low, so x2 / /2 scale from that tempo.
export const overrideBase = (result) => {
  const low = result?.warp?.region?.octave?.low;
  if (isNum(low)) return low;
  return isNum(result?.bpm?.warp_bpm) ? result.bpm.warp_bpm : result?.bpm?.value;
};
export const realMarkerCount = (markers) => Math.max(0, (Array.isArray(markers) ? markers.length : 0) - 1);  // minus Live's tail

// override = {bpm: "double"|"half"|null, key: "<Tonic> major|minor"|null}
// Returns {ok, request, name, level, needsConfirm, replacesName, labelled} | {ok:false, code, message}.
export function planApply({ result, analyzed, override = null, confirmReplace = false, id, healthVersion = null }) {
  const chk = checkResultForApply(result, { healthVersion });
  if (!chk.ok) return chk;
  if (!isObj(analyzed) || !Number.isInteger(analyzed.clip_id) || analyzed.clip_id <= 0 || typeof analyzed.file_path !== "string") {
    return { ok: false, code: "NO_CLIP", message: "Apply needs a clip in the set (a dropped file is only analyzed)" };
  }
  const ov = override && (override.bpm || override.key) ? override : null;
  let level = result.level, name, markers = result.warp.mode === "markers" ? result.warp.markers.map((m) => ({ ...m })) : [];
  if (isAnalysisFailure(result)) {
    if (ov) return { ok: false, code: "NO_VALUE", message: "analysis failed: there is no value to correct" };
    name = failedExistingName(analyzed.name);
    level = "red";
  } else if (ov) {
    if (ov.bpm && !["double", "half"].includes(ov.bpm)) return { ok: false, code: "BAD_OVERRIDE", message: "Apply can only take x2 or /2 of the tempo" };
    if (ov.key && !KEY_NAMES.includes(ov.key)) return { ok: false, code: "BAD_OVERRIDE", message: "unknown key" };
    if (ov.key && !keyOn(result)) return { ok: false, code: "BAD_OVERRIDE", message: "key is off in this version" };
    const [bpmPart0, keyPart0 = "?? key"] = sanitizeName(result.display.clip_name).replace(/ [!?]$/, "").split(SEP);
    let bpmPart = bpmPart0, keyPart = keyPart0.replace(/ !$/, "");
    if (ov.bpm) {
      const base = overrideBase(result);
      if (!isNum(base)) return { ok: false, code: "NO_VALUE", message: "no tempo to double or halve" };
      if (!markers.length) return { ok: false, code: "NO_WARP", message: "no warp to rescale" };
      const f = ov.bpm === "double" ? 2 : 0.5;
      markers = markers.map((m) => ({ beat_time: m.beat_time * f, sample_time: m.sample_time }));
      bpmPart = `${fmtBpm(base * f)} BPM`;
    }
    if (ov.key) keyPart = shortKey(ov.key);
    // a user-corrected green was a wrong green: shown yellow, never green (R1); other levels keep theirs
    if (level === "green") level = "yellow";
    name = keyOn(result) ? `${bpmPart}${SEP}${keyPart}` : bpmPart.replace(/ !$/, "");
    if (!name.includes("?")) name += " ?";
    if ((result.system?.level === "red") && !name.endsWith("!")) name += " !";
    name = sanitizeName(name);
  } else {
    name = sanitizeName(result.display.clip_name);
  }
  const sel = "$selected_clip";
  const ops = [];
  if (markers.length) {
    ops.push(["set_warping", sel, 1], ["remove_existing_warp_markers", sel]);
    for (const m of markers) ops.push(["add_warp_marker", sel, m.beat_time, m.sample_time]);
  }
  ops.push(["set_clip_color", sel, LEVEL_RGB[level]], ["set_clip_name", sel, name], ["readback", { level }]);
  const request = { id, mode: "apply", confirm_replace: !!confirmReplace,
    expect: { clip_id: analyzed.clip_id, file_path: analyzed.file_path }, ops };
  const bad = validateRequest(request);
  if (bad) return { ok: false, ...bad };
  return { ok: true, request, name, level, labelled: !!ov,
    needsConfirm: markers.length > 0 && realMarkerCount(analyzed.warp_markers) > 2,
    replacesName: analyzed.name && analyzed.name !== name ? analyzed.name : null };
}
// The readback after an Apply must match what was planned.
export function checkApplyReadback(res, plan) {
  const rb = res?.readback;
  if (!isObj(rb)) return "no readback";
  if (Array.isArray(rb.checks)) {
    const f = rb.checks.filter((c) => !c || c.ok !== true);
    if (f.length) return "checks failed: " + f.map((c) => c?.name).join(", ");
  }
  if (rb.clip_name !== plan.name) return `clip name ${JSON.stringify(rb.clip_name)} is not ${JSON.stringify(plan.name)}`;
  if (rb.color_index !== COLOR_INDEX[plan.level]) return `colour index ${rb.color_index} is not ${COLOR_INDEX[plan.level]} (${plan.level})`;
  return null;
}

// ------------------------------------------------------------------ render (pure)
// state -> list of panel messages: [widget, ...args]. No "verified/confirmed/accurate" wording unless
// the service said calibrating=false (T41).
export function render(s) {
  const out = [];
  const n = s.now;
  const down = s.service.ok === false;
  const cal = s.cal ?? { calibrating: true, text: "calibrating" };
  out.push(["badge", cal.text || ""]);
  // status line: service and lease
  let st = s.brainStatus ? `device ${s.brainStatus}` : "device starting";
  if (down) st = `service down, lists may be stale (last update ${s.service.listsAt ? age(new Date(s.service.listsAt).toISOString(), n) + " ago" : "never"})`;
  else if (s.lease?.observer) st = s.lease.waitS > 0 ? `waiting for lease (${s.lease.waitS} s): another set or an earlier run holds the inserter`
    : "observer: another Live set holds the inserter lease";
  if (s.uiError) st += " | UI error (inserts continue)";
  if (s.supState && s.supState !== "running") st += ` | ${s.supState}`;
  out.push(["status", st]);
  // banner: wrong green first, then the newest error
  const wg = s.wrongGreen ?? { count: 0, acked: 0 };
  if (wg.count > wg.acked) out.push(["banner", `A green was wrong (${wg.count} so far): do not trust green results until you check them.`]);
  else if (s.lastError) out.push(["banner", s.lastError]);
  else out.push(["banner", ""]);
  // counts: never 0 when we do not know (T13)
  const rv = s.review ?? [], au = s.audit ?? [], ib = s.inbox ?? [];
  const red = rv.filter((c) => rank(c) <= 1).length, yel = rv.filter((c) => rank(c) === 2).length;
  out.push(["counts", down || !s.service.listsAt ? "Review ? | Audit ? | Inbox ?" : `Review ${rv.length} (${red} red, ${yel} yellow) | Audit ${au.length} | Inbox ${ib.length}`]);
  // the open tab
  const tab = s.tab ?? "review";
  out.push(["tab", tab]);
  out.push(["list", "clear"]);
  const listFor = { review: rv, audit: au, inbox: ib }[tab];
  const off = (b) => (down ? 0 : b ? 1 : 0);
  if (listFor) {
    const shown = listFor.slice(0, s.shown?.[tab] ?? DEFAULTS.pageSize);
    for (const c of shown) {
      const p = s.posting?.get(c.capture_id);
      const ins = s.inserting?.get(c.capture_id);
      const extra = p?.error ? `not saved, retry: ${p.error}` : p?.inFlight ? "saving" : ins ? ins.state : "";
      out.push(["list", "append", itemRow(c, n, extra)]);
    }
    if (listFor.length > shown.length) out.push(["list", "append", `show more (${shown.length} of ${listFor.length})`]);
    if (!down && s.service.listsAt && !listFor.length) {
      out.push(["list", "append", { review: "Nothing to review.", audit: "No greens to audit.", inbox: "Inbox empty." }[tab]]);
    }
    if (down) out.push(["list", "append", "service down: this list may be stale"]);
  }
  // detail of the selected item
  const selId = s.selected?.[tab];
  const item = listFor?.find((c) => c.capture_id === selId) ?? null;
  const lines = [];
  if (item) {
    const r = item.result;
    lines.push(itemTitle(item));
    if (r) {
      lines.push(`${r.display?.clip_name ?? ""} (${levelWords(r.level, cal)})`);
      lines.push(...reasonLines(r));
      if (r.bpm?.candidates?.length) lines.push(`BPM candidates: ${r.bpm.candidates.map(fmtBpm).join(", ")}`);
      if (keyOn(r) && r.key?.candidates?.length) lines.push(`key candidates: ${r.key.candidates.join(", ")}`);
    } else lines.push("no result yet");
    if (isFailedInsert(item)) lines.push(`insert failed: ${item.last_error?.code ?? "INSERT_FAILED"} ${item.last_error?.message ?? ""}`.trim());
    if (tab === "audit") lines.push(cal.calibrating !== false ? "Confirm this green (1 in 5 greens are audited)." : "Audit: confirm this green.");
    if (tab === "inbox") lines.push(`${item.state === "inboxed" ? "inboxed" : item.state}: ${s.inboxWhy?.(item) ?? ""}`, "Inserts into the set that holds the lease.");
    const p = s.posting?.get(item.capture_id);
    if (p?.error) lines.push(`Answer not saved: ${p.error}. Press it again to retry.`);
    if (s.notes?.get(item.capture_id)) lines.push(s.notes.get(item.capture_id));
  }
  out.push(["detail", lines.join("\n")]);
  // buttons
  const rr = item?.result;
  const reviewable = !!item && (tab === "review" || tab === "audit") && !!rr;
  const observer = !!s.lease?.observer;
  out.push(["button", "bpm", off(reviewable && isNum(rr?.bpm?.value))]);
  const kOn = keyOn(rr);
  out.push(["button", "key", off(reviewable && kOn && KEY_NAMES.includes(rr?.key?.value))]);
  out.push(["button", "confirm", off(reviewable && isNum(rr?.bpm?.value) && (!kOn || KEY_NAMES.includes(rr?.key?.value)))]);
  out.push(["button", "retry", off(!!item && isFailedInsert(item) && !observer)]);
  out.push(["button", "insert", off(tab === "inbox" && !!item && !observer)]);
  out.push(["button", "insert_all", off(tab === "inbox" && ib.length > 0 && !observer && !s.insertAll?.running)]);
  out.push(["button", "cancel_all", s.insertAll?.running ? 1 : 0]);
  out.push(["button", "dismiss", off(tab === "inbox" && !!item)]);
  if (observer && tab === "inbox") out.push(["note", "Insert is off: another set holds the inserter lease."]);
  else if (s.insertAll?.summary) out.push(["note", s.insertAll.summary]);
  else out.push(["note", ""]);
  // analysis
  const a = s.analysis ?? {};
  const al = [];
  if (a.message) al.push(a.message);
  if (a.inFlight) al.push(`analyzing ${a.inFlight.label}...`);
  const res = a.result;
  if (res) {
    if (a.analyzed?.name !== undefined && a.selectionMismatch) al.push(`result is for "${a.analyzed.name ?? a.analyzed.file_path}", not the selected clip`);
    al.push(`${res.display?.clip_name ?? "?"} (${levelWords(res.level, cal)})`);
    al.push(keyOn(res) ? `BPM ${fmtBpm(res.bpm?.value)} ${res.bpm?.level ?? "?"} | key ${res.key?.value ?? "??"} ${res.key?.level ?? "?"}`
      : `BPM ${fmtBpm(res.bpm?.value)} ${res.bpm?.level ?? "?"}`);
    al.push(...reasonLines(res));
    if (res.bpm?.candidates?.length) al.push(`BPM candidates: ${res.bpm.candidates.map(fmtBpm).join(", ")}`);
    if (keyOn(res) && res.key?.candidates?.length) al.push(`key candidates: ${res.key.candidates.join(", ")}`);
    if (a.samplette) al.push(`Samplette: ${a.samplette}`);
    if (a.regionNote) al.push(a.regionNote);
    if (a.override?.bpm || a.override?.key) al.push(`your change: ${[a.override.bpm, a.override.key].filter(Boolean).join(", ")} (Apply saves it as a label)`);
    if (a.replacesName) al.push(`Apply replaces the name "${a.replacesName}"`);
  }
  if (a.applyMessage) al.push(a.applyMessage);
  out.push(["analysis", al.join("\n")]);
  out.push(["button", "apply", off(!!a.applyEnabled)]);
  out.push(["prompt", a.prompt ? a.prompt.text : ""]);
  out.push(["legend", s.legendOpen ? legendText(s.legend ?? LEGEND) : ""]);
  return out;
}

// ------------------------------------------------------------------ controller
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createUi({ brain, client, out = () => {}, config = {}, now = () => Date.now(), uuid = () => crypto.randomUUID(),
  fsx = { stat: (p) => fs.stat(p) }, log = () => {} } = {}) {
  if (!client) throw new Error("createUi needs a client");
  const cfg = { ...DEFAULTS, ...config };
  const s = {
    now: now(), tab: "review", service: { ok: null, listsAt: 0, error: null }, cal: calibratingState(null, false),
    health: null, brainStatus: null, lease: { observer: false, waitS: 0 }, review: [], audit: [], inbox: [],
    selected: {}, shown: {}, posting: new Map(), inserting: new Map(), notes: new Map(), insertAll: null,
    wrongGreen: { count: 0, acked: 0 }, lastError: null, uiError: false, supState: null,
    analysis: { override: null }, inboxWhy: (c) => (c?.result ? "older than 2 h or made while Live was closed" : ""),
  };
  const timers = new Set();
  const intervals = new Set();
  let stopped = false;
  let refreshTimer = null, refreshRunning = null, refreshAgain = false;
  let selTimer = null;
  let unregister = null;
  const waiters = new Map();        // capture_id -> resolve(outcome) for inserts
  const orphans = new Map();        // seq -> {track_name, tries, at}
  const postedLabels = new Set();   // "clip_id|bpm|value", "clip_id|key|name": labels already saved

  function later(fn, ms) { const t = setTimeout(() => { timers.delete(t); fn(); }, ms); timers.add(t); return t; }
  function cancel(t) { if (t) { clearTimeout(t); timers.delete(t); } }
  function every(fn, ms) { const t = setInterval(fn, ms); t.unref?.(); intervals.add(t); return t; }

  function paint() {
    s.now = now();
    let msgs;
    try { msgs = render(s); } catch (e) {
      s.uiError = true; log("ERROR", `render: ${e?.stack ?? e}`);
      msgs = [["status", "UI error (inserts continue)"]];
    }
    for (const m of msgs) { try { out(...m); } catch (e) { s.uiError = true; } }
    return msgs;
  }
  function errText(e) { return e?.code ? `${e.code}: ${String(e.message ?? "").replace(/^\d+ [A-Z_]+: /, "")}` : String(e?.message ?? e); }

  // ---- lists (T02/T13/T15/T20)
  async function loadLists() {
    const [nr, failed, audit, inbox] = await Promise.allSettled([
      client.captures({ needs_review: true, limit: 500 }),
      client.captures({ state: "insert_failed", limit: 500 }),
      client.captures({ needs_review: false, audit: true, limit: cfg.auditLimit }),
      client.captures({ state: "inboxed", limit: 500 }),
    ]);
    const all = [nr, failed, audit, inbox];
    const bad = all.find((r) => r.status === "rejected" || !Array.isArray(r.value?.captures));
    if (bad) {
      s.service = { ...s.service, ok: false, error: bad.status === "rejected" ? errText(bad.reason) : "bad /captures reply" };
      return false;
    }
    const failedItems = failed.value.captures;
    s.review = sortReview(mergeById(failedItems, nr.value.captures.filter((c) => c.level === "red" || c.level === "yellow")));
    // audit: greens marked audit that the service still returns (a reply that ignored ?audit is filtered here)
    s.audit = sortReview(audit.value.captures.filter((c) => c.audit === true && c.level === "green" && !c.needs_review));
    s.inbox = sortInbox(inbox.value.captures.filter((c) => c.state === "inboxed"));
    s.service = { ok: true, listsAt: now(), error: null };
    for (const [id, p] of s.posting) if (!p.inFlight && !p.error && ![...s.review, ...s.audit].some((c) => c.capture_id === id)) s.posting.delete(id);
    for (const tab of ["review", "audit", "inbox"]) {
      const l = s[tab];
      if (!l.some((c) => c.capture_id === s.selected[tab])) s.selected[tab] = l[0]?.capture_id ?? null;
    }
    return true;
  }
  async function loadStatus() {
    try {
      const st = await client.status();
      const wg = Number(st?.audit?.wrong_green);
      if (Number.isInteger(wg) && wg >= 0) s.wrongGreen.count = wg;
      const ins = st?.inserter;
      const fromBrain = brain?.state?.().leaseTtlS;
      const ttl = isNum(ins?.ttl_s) ? ins.ttl_s : isNum(fromBrain) ? fromBrain : cfg.leaseTtlS;
      s.lease.waitS = s.lease.observer && ins && isNum(ins.last_seen_s) && ins.instance !== brain?.instance
        ? Math.max(0, Math.ceil(ttl - ins.last_seen_s)) : 0;
    } catch { /* lists carry the down state */ }
  }
  async function refresh() {
    if (refreshRunning) { refreshAgain = true; return refreshRunning; }
    refreshRunning = (async () => {
      do {
        refreshAgain = false;
        await Promise.all([loadLists(), loadStatus()]);
      } while (refreshAgain && !stopped);
    })().finally(() => { refreshRunning = null; paint(); });
    return refreshRunning;
  }
  function refreshSoon() { cancel(refreshTimer); refreshTimer = later(() => { refreshTimer = null; refresh(); }, cfg.debounceMs); }
  async function refreshHealth() {
    try {
      const h = await client.health();
      s.health = h; s.cal = calibratingState(h, false, s.cal);
    } catch { s.cal = calibratingState(null, true, s.cal); }
    paint();
  }

  // ---- answers (T01/T03/T05/T06/T23)
  function findItem(id) { return [...s.review, ...s.audit].find((c) => c.capture_id === id) ?? null; }
  async function answer(captureId, press) {
    const item = findItem(captureId);
    if (!item) return { ok: false, error: "item not in the list" };
    if (press?.action === "skip") { selectNext(captureId); paint(); return { ok: true, skipped: true }; }
    if (s.service.ok === false) return { ok: false, error: "service down" };
    const prev = s.posting.get(captureId);
    if (prev?.inFlight) return { ok: false, error: "already saving" };
    const source = s.audit.some((c) => c.capture_id === captureId) && !s.review.some((c) => c.capture_id === captureId) ? "audit" : "needs_review";
    const review_id = prev?.error && prev.key === pressKey(press) ? prev.review_id : uuid();   // T23: retry reuses the id
    const b = reviewBody(press, { capture_id: captureId, source, review_id, result: item.result });
    if (!b.ok) { s.notes.set(captureId, b.error); paint(); return b; }
    s.posting.set(captureId, { review_id, key: pressKey(press), inFlight: true, error: null });
    paint();
    try {
      await client.review(b.body);
      s.posting.set(captureId, { review_id, key: pressKey(press), inFlight: false, error: null });
      s.notes.delete(captureId);
      await refresh();
      return { ok: true, body: b.body };
    } catch (e) {
      if (e?.status === 409 && e?.code === "REVIEW_CONFLICT") {   // first one wins (F17 A7)
        s.posting.delete(captureId); s.notes.set(captureId, "already answered elsewhere");
        await refresh();
        return { ok: false, error: "REVIEW_CONFLICT" };
      }
      s.posting.set(captureId, { review_id, key: pressKey(press), inFlight: false, error: errText(e) });
      paint();
      return { ok: false, error: errText(e), body: b.body };
    }
  }
  function selectNext(id) {
    const l = s[s.tab] ?? [];
    const i = l.findIndex((c) => c.capture_id === id);
    if (i >= 0 && l.length > 1) s.selected[s.tab] = l[(i + 1) % l.length].capture_id;
  }

  // ---- inserts (T15/T18/T31-T36, A8)
  function insertBlocked() {
    if (s.lease.observer) return "another set holds the inserter lease";
    if (s.service.ok === false) return "service down";
    return null;
  }
  function settleInsert(captureId, outcome) {
    const w = waiters.get(captureId);
    if (w) { waiters.delete(captureId); w(outcome); }
  }
  async function insert(captureId) {
    const why = insertBlocked();
    if (why) { s.notes.set(captureId, `Insert is off: ${why}`); paint(); return { ok: false, error: why }; }
    const cur = s.inserting.get(captureId);
    if (cur && (cur.state === "inserting" || cur.state === "requesting")) return { ok: false, error: "already inserting", seq: cur.seq };
    s.inserting.set(captureId, { state: "requesting", at: now() });
    paint();
    let seq;
    try { ({ seq } = await client.redeliver(captureId, true)); } catch (e) {
      s.inserting.set(captureId, { state: `insert request failed: ${errText(e)}`, at: now() });
      if (e?.status === 409) refreshSoon();
      paint();
      return { ok: false, error: errText(e) };
    }
    s.inserting.set(captureId, { state: "inserting", seq, at: now() });
    paint();
    const outcome = await new Promise((resolve) => {
      waiters.set(captureId, resolve);
      later(() => settleInsert(captureId, { status: "waiting" }), cfg.insertWaitMs);
    });
    if (outcome.status === "waiting") s.inserting.set(captureId, { state: "waiting for the set", seq, at: now() });
    else if (outcome.status === "inserted" || outcome.status === "duplicate") s.inserting.delete(captureId);
    else s.inserting.set(captureId, { state: `failed: ${outcome.code ?? outcome.status}`, seq, at: now() });
    refreshSoon();
    return { ok: outcome.status === "inserted" || outcome.status === "duplicate", status: outcome.status, seq };
  }
  async function insertAll({ confirmed = false } = {}) {
    const why = insertBlocked();
    if (why) { s.insertAll = { summary: `Insert all is off: ${why}` }; paint(); return { ok: false, error: why }; }
    if (s.insertAll?.running) return { ok: false, error: "already running" };
    const items = sortInbox(s.inbox);
    if (items.length > cfg.confirmAllOver && !confirmed) {
      s.insertAll = { needsConfirm: true, summary: `Insert all ${items.length} captures into the set that holds the lease?` };
      paint();
      return { ok: false, needsConfirm: true, count: items.length };
    }
    const run = { running: true, cancelled: false, total: items.length, done: 0, failed: 0, waiting: 0 };
    s.insertAll = run;
    for (const c of items) {
      if (run.cancelled || stopped) break;
      run.summary = `inserting ${run.done + run.failed + run.waiting + 1} of ${run.total}`;
      paint();
      const r = await insert(c.capture_id);
      if (r.ok) run.done++; else if (r.status === "waiting") run.waiting++; else run.failed++;
    }
    run.running = false;
    run.summary = `${run.done} of ${run.total} inserted` + (run.failed ? `, ${run.failed} failed` : "") +
      (run.waiting ? `, ${run.waiting} waiting for the set` : "") + (run.cancelled ? " (cancelled)" : "");
    paint();
    return { ok: run.failed === 0, ...run };
  }
  function cancelAll() { if (s.insertAll?.running) s.insertAll.cancelled = true; }
  async function dismiss(captureId) {
    const item = s.inbox.find((c) => c.capture_id === captureId);
    try {
      await client.dismiss(captureId);
      if (item && item.level !== "green") s.notes.set(captureId, "dismissed from the Inbox; it stays in Needs review");
    } catch (e) {
      s.notes.set(captureId, `dismiss failed: ${errText(e)}`);
    }
    await refresh();
  }

  // ---- analyze-in-Live (T50-T57)
  function selectionMatches() {
    const a = s.analysis, sel = a.selection;
    return !!(a.analyzed && sel && sel.kind === "audio" && sel.clip_id === a.analyzed.clip_id && sel.file_path === a.analyzed.file_path);
  }
  function updateApplyEnabled() {
    const a = s.analysis;
    a.selectionMismatch = !!a.analyzed && a.analyzed.clip_id !== null && !selectionMatches();
    const chk = a.result ? checkResultForApply(a.result, { healthVersion: s.health?.version ?? null }) : { ok: false };
    a.applyEnabled = !!a.result && !a.inFlight && !a.applying && chk.ok && selectionMatches();
    if (a.result && !chk.ok) a.applyMessage = `Apply is off: ${chk.message}`;
    else if (a.result && a.analyzed?.clip_id === null) a.applyMessage = "dropped file: Apply needs a clip in the set (nothing is inserted)";
  }
  function onSelection(json) {
    let sel;
    try { sel = typeof json === "string" ? JSON.parse(json) : json; } catch { sel = { kind: "error", message: "bad selection message" }; }
    s.analysis.selection = sel;
    updateApplyEnabled();
    cancel(selTimer);
    const ok = analyzable(sel);
    if (!ok.ok) {
      if (!s.analysis.result || !selectionMatches()) s.analysis.message = ok.message;
      paint();
      return;
    }
    if (selectionMatches() && s.analysis.result) { s.analysis.message = ""; updateApplyEnabled(); paint(); return; }
    selTimer = later(() => { selTimer = null; analyzeSelection(); }, cfg.selectionDebounceMs);
    paint();
  }
  async function statOf(p) {
    try { const st = await fsx.stat(p); return { size: st.size, mtimeMs: st.mtimeMs }; } catch { return null; }
  }
  async function analyzeSelection() {
    const sel = s.analysis.selection;
    const ok = analyzable(sel);
    if (!ok.ok) { s.analysis.message = ok.message; paint(); return { ok: false, error: ok.message }; }
    const { region, note } = regionFromClip(sel);
    return analyzePath(sel.file_path, { region, regionNote: note,
      analyzed: { clip_id: sel.clip_id, file_path: sel.file_path, name: sel.name ?? "", warp_markers: sel.warp_markers ?? [] },
      label: `"${sel.name || sel.file_path}"` });
  }
  async function drop(args) {
    const d = normalizeDrop(args);
    if (!d.ok) { s.analysis.message = d.message; paint(); return d; }
    return analyzePath(d.path, { region: null, regionNote: d.note || "whole file",
      analyzed: { clip_id: null, file_path: d.path, name: d.path.split("/").pop(), warp_markers: [] }, label: d.path.split("/").pop() });
  }
  async function analyzePath(p, { region, regionNote, analyzed, label }) {
    const a = s.analysis;
    const request_id = uuid();
    a.inFlight = { request_id, label };
    a.result = null; a.override = null; a.prompt = null; a.applyMessage = ""; a.message = ""; a.replacesName = null;
    a.analyzed = analyzed; a.regionNote = regionNote;
    updateApplyEnabled();
    paint();
    const stat = await statOf(p);
    const body = { request_id, path: p, ...(region ? { region } : {}) };
    let res, err;
    try { res = await client.analyze(body); } catch (e) { err = e; }
    if (a.inFlight?.request_id !== request_id) return { ok: false, stale: true };   // T51: a newer request won
    a.inFlight = null;
    if (err) {
      a.message = analyzeErrorText(err);
      updateApplyEnabled(); paint();
      return { ok: false, error: a.message, code: err?.code };
    }
    if (res?.request_id && res.request_id !== request_id) { a.message = "the service answered another request: analyze again"; paint(); return { ok: false }; }
    a.result = res; a.stat = stat;
    a.samplette = null;
    a.replacesName = analyzed.clip_id !== null && analyzed.name && res?.display?.clip_name && analyzed.name !== res.display.clip_name ? analyzed.name : null;
    updateApplyEnabled();
    paint();
    return { ok: true, result: res };
  }
  function analyzeErrorText(e) {
    const st = e?.status, code = e?.code;
    if (st === 400) return `cannot analyze: bad request (${code})`;
    if (st === 404) return "cannot analyze: the file is not there any more";
    if (st === 415) return `cannot analyze this file: ${String(e.message ?? "").replace(/^415 [A-Z_]+: /, "") || "only WAV, AIFF and FLAC"}`;
    if (st === 504) return "analysis timed out: try again";
    if (st === 503) return "the analyzer is not ready yet: try again later";
    if (e?.name === "ServiceDown") return "service down: cannot analyze";
    return `analysis failed: ${errText(e)}`;
  }
  function setOverride(dim, value) {
    const a = s.analysis;
    if (!a.result) return { ok: false };
    a.override = { ...(a.override ?? {}) };
    if (dim === "bpm") a.override.bpm = value === "double" || value === "half" ? value : null;
    // picking the key the service already gave is not a change (review N1)
    if (dim === "key") a.override.key = value && KEY_NAMES.includes(value) && value !== a.result.key?.value ? value : null;
    if (!a.override.bpm && !a.override.key) a.override = null;
    paint();
    return { ok: true };
  }
  let applySeq = 0;
  async function apply({ confirmed = false } = {}) {
    const a = s.analysis;
    a.prompt = null;
    if (!a.result) return { ok: false, error: "nothing analyzed" };
    if (!selectionMatches()) { a.applyMessage = "Apply is off: the selected clip is not the analyzed one"; paint(); return { ok: false, error: "SELECTION_CHANGED" }; }
    const now2 = await statOf(a.analyzed.file_path);
    if (!a.stat || !now2 || now2.size !== a.stat.size || now2.mtimeMs !== a.stat.mtimeMs) {   // T11
      a.applyMessage = "the file changed since it was analyzed: analyzing again";
      paint();
      analyzeSelection();
      return { ok: false, error: "FILE_CHANGED" };
    }
    const plan = planApply({ result: a.result, analyzed: a.analyzed, override: a.override, confirmReplace: confirmed,
      id: `apply.${process.pid}.${++applySeq}`, healthVersion: s.health?.version ?? null });
    if (!plan.ok) { a.applyMessage = `Apply refused: ${plan.message}`; paint(); return { ok: false, error: plan.code }; }
    if (plan.needsConfirm && !confirmed) {
      a.prompt = { text: `Replace your warp markers? This clip has ${realMarkerCount(a.analyzed.warp_markers)}.`, at: now() };
      const at = a.prompt.at;
      later(() => { if (a.prompt?.at === at) { a.prompt = null; a.applyMessage = "no answer: nothing changed"; paint(); } }, cfg.promptMs);
      paint();
      return { ok: false, needsConfirm: true };
    }
    if (!brain) return { ok: false, error: "no device brain" };
    a.applying = true; updateApplyEnabled(); paint();
    let res;
    try { res = await brain.exec(plan.request); } finally { a.applying = false; }
    let out;
    if (res?.timed_out) out = { ok: false, error: "EXECUTOR_TIMEOUT", message: "Apply timed out, clip state unknown" };
    else if (res?.not_sent && res?.error?.code === "EXECUTOR_BUSY") out = { ok: false, error: "EXECUTOR_BUSY", message: "EXECUTOR_BUSY: Live executor not responding; reload the device" };
    else if (res?.status === "applied") {
      const why = checkApplyReadback(res, plan);
      out = why ? { ok: false, error: "READBACK_MISMATCH", message: `Apply failed: ${why}` } : { ok: true, message: `applied: ${plan.name}` };
    } else if (res?.error?.code === "NEEDS_CONFIRM") {
      a.prompt = { text: "Replace your warp markers?", at: now() };
      out = { ok: false, error: "NEEDS_CONFIRM", message: "" };
    } else if (res?.error?.code === "SELECTION_CHANGED") out = { ok: false, error: "SELECTION_CHANGED", message: "the selection changed: nothing was written" };
    else out = { ok: false, error: res?.error?.code ?? "OP_FAILED", message: `Apply failed: ${res?.error?.code ?? "?"} ${res?.error?.message ?? ""}`.trim() };
    a.applyMessage = out.message;
    if (out.ok && plan.labelled) out.label = await postApplyLabel();
    updateApplyEnabled();
    paint();
    return { ...out, plan, res };
  }
  // A3: only an Apply with a value the user changed is a label (source=apply).
  // One label per (clip, dimension, value): a repeated Apply never posts the same decision twice (review S1).
  // F17 should also dedupe on the service side (same path + dimension + value).
  async function postApplyLabel() {
    const a = s.analysis, ov = a.override ?? {};
    const body = { review_id: null, capture_id: null, path: a.analyzed.file_path, source: "apply", bpm_verdict: "skip", key_verdict: "skip" };
    const keys = [];
    const clip = a.analyzed.clip_id;
    if (ov.bpm) {
      const base = overrideBase(a.result);   // the same base the clip name uses (review S4)
      const v = Math.round((ov.bpm === "double" ? base * 2 : base / 2) * 1000) / 1000;
      const k = `${clip}|bpm|${v}`;
      if (!postedLabels.has(k)) { body.bpm_verdict = ov.bpm; body.true_bpm = v; keys.push(k); }
    }
    if (ov.key) {
      const k = `${clip}|key|${ov.key}`;
      if (!postedLabels.has(k)) {
        if (ov.key === relativeKey(a.result.key?.value)) { body.key_verdict = "relative"; body.true_key = ov.key; }
        else { body.key_verdict = "wrong"; body.true_key = ov.key; }
        keys.push(k);
      }
    }
    if (!keys.length) { a.applyMessage += " | label already saved"; return { ok: true, skipped: true }; }
    const sig = keys.join(";");
    if (a.labelPending?.sig !== sig) a.labelPending = { sig, id: uuid() };   // a retry of the same label reuses its id
    body.review_id = a.labelPending.id;
    try {
      await client.review(body);
      for (const k of keys) postedLabels.add(k);
      a.labelPending = null;
      a.applyMessage += " | your change was saved as a label";
      return { ok: true, body };
    } catch (e) {
      a.applyMessage += ` | label NOT saved (${errText(e)}): press Apply again to retry`;
      return { ok: false, body, error: errText(e) };
    }
  }

  // ---- orphan track after an executor timeout (A4, T72)
  function onInsertFailed(arg) {
    if (arg?.code === "EXECUTOR_TIMEOUT" && Number.isInteger(arg.seq) && arg.track_name) {
      orphans.set(arg.seq, { track_name: sanitizeName(arg.track_name), tries: 0, at: now() });
    }
    if (arg?.capture_id) settleInsert(arg.capture_id, { status: "failed", code: arg.code });
    refreshSoon();
  }
  function onLateResult(r) {
    const m = /^ev(\d+)\./.exec(String(r?.id ?? ""));
    if (m) orphans.delete(Number(m[1]));   // lom.js finished that op list itself (and flagged any failure)
  }
  async function sweepOrphans() {
    if (!orphans.size || !brain) return [];
    if (brain.state?.().hung) return [];
    const done = [];
    for (const [seq, o] of [...orphans]) {
      o.tries++;
      const res = await brain.exec({ id: `orphan${seq}.${o.tries}`, mode: "cleanup", ops: [["flag_orphan_track", o.track_name]] });
      if (res?.status === "cleaned") {
        orphans.delete(seq);
        if (res.orphan?.flagged) s.lastError = `An empty track "${o.track_name}" from a failed insert is now "${FAILED_TRACK_NAME}" (red). Remove it yourself (if it was your own track, rename it back).`;
        done.push({ seq, ...res.orphan });
      } else if (o.tries >= cfg.orphanTries) {
        orphans.delete(seq);
        s.lastError = `Could not check for an empty track "${o.track_name}" left by a failed insert: look for it and remove it.`;
      }
    }
    paint();
    return done;
  }

  // ---- brain hooks
  const handlers = {
    onStatus: ({ status }) => {
      s.brainStatus = status;
      const obs = status === "observer";
      if (obs !== s.lease.observer) { s.lease.observer = obs; if (obs) loadStatus().then(paint); else s.lease.waitS = 0; }
      if (status === "ok" && s.service.ok === false) refreshSoon();
      if (status === "service down") s.service = { ...s.service, ok: false };
      paint();
    },
    onReviewChanged: () => refreshSoon(),
    onInserted: (a) => {
      if (a?.capture_id) { settleInsert(a.capture_id, { status: a.status }); s.inserting.delete(a.capture_id); }
      refreshSoon();
    },
    onInboxed: (a) => { if (a?.capture_id) settleInsert(a.capture_id, { status: "inboxed" }); refreshSoon(); },
    onInsertFailed,
    onLateResult,
    onError: (e) => { s.lastError = `${e?.code ?? "ERROR"}: ${e?.message ?? ""}`; paint(); },
  };

  const api = {
    state: s,
    handlers,
    render: () => paint(),
    async start() {
      if (brain?.registerUi) unregister = brain.registerUi(handlers);
      every(() => refreshHealth(), cfg.healthEveryMs);
      every(() => { loadStatus().then(paint); }, cfg.statusEveryMs);
      every(() => { sweepOrphans(); }, cfg.orphanEveryMs);
      await Promise.all([refresh(), refreshHealth()]);
    },
    async stop() {
      stopped = true;
      for (const t of timers) clearTimeout(t);
      for (const t of intervals) clearInterval(t);
      timers.clear(); intervals.clear();
      unregister?.();
      for (const [id] of waiters) settleInsert(id, { status: "waiting" });
    },
    refresh, refreshHealth, answer, insert, insertAll, cancelAll, dismiss,
    onSelection, drop, analyzeSelection, apply, setOverride, sweepOrphans,
    setTab(t) { if (["review", "audit", "inbox", "analyze"].includes(t)) s.tab = t; paint(); },
    select(tab, i) {
      const l = s[tab] ?? [];
      const shown = s.shown[tab] ?? cfg.pageSize;
      if (i === Math.min(l.length, shown) && l.length > shown) s.shown[tab] = shown + cfg.pageSize;   // "show more"
      else if (l[i]) s.selected[tab] = l[i].capture_id;
      paint();
    },
    toggleLegend(open) { s.legendOpen = open === undefined ? !s.legendOpen : !!open; paint(); return s.legendOpen; },
    ackBanner() { s.wrongGreen.acked = s.wrongGreen.count; s.lastError = null; paint(); },
    promptAnswer(yes) { const p = s.analysis.prompt; s.analysis.prompt = null; if (p && yes) return apply({ confirmed: true }); paint(); return Promise.resolve({ ok: false, error: "no" }); },
    setSupervisor(text) { s.supState = text; paint(); },
    orphans,
  };
  return api;
}

// ------------------------------------------------------------------ Max wiring
// Called by main.mjs startInMax (two lines there). Every handler is guarded: a UI fault never reaches the loop.
export function attachToMax({ Max, brain, post = () => {} }) {
  const ui = createUi({ brain, client: brain.client, out: (...a) => Max.outlet("panel", ...a), log: post });
  const guard = (name, fn) => Max.addHandler(name, (...a) => {
    try { const r = fn(...a); if (r?.then) r.then(null, (e) => post("ERROR", `${name}: ${e?.stack ?? e}`)); } catch (e) { post("ERROR", `${name}: ${e?.stack ?? e}`); }
  });
  const cur = () => ui.state.selected[ui.state.tab];
  guard("selection", (...a) => ui.onSelection(a.join(" ")));
  guard("drop", (...a) => ui.drop(a));
  guard("ui_tab", (t) => ui.setTab(String(t)));
  guard("ui_select", (i) => ui.select(ui.state.tab, Number(i)));
  guard("ui_answer", (dim, action, ...v) => ui.answer(cur(), { dim: String(dim), action: String(action), value: v.length ? v.join(" ") : undefined }));
  guard("ui_skip", () => ui.answer(cur(), { action: "skip" }));
  guard("ui_retry", () => ui.insert(cur()));
  guard("ui_insert", () => ui.insert(cur()));
  guard("ui_insert_all", (c) => ui.insertAll({ confirmed: Number(c) === 1 }));
  guard("ui_cancel_all", () => ui.cancelAll());
  guard("ui_dismiss", () => ui.dismiss(cur()));
  guard("ui_analyze", () => ui.analyzeSelection());
  guard("ui_override", (dim, ...v) => ui.setOverride(String(dim), v.join(" ")));
  guard("ui_apply", () => ui.apply());
  guard("ui_prompt", (yes) => ui.promptAnswer(String(yes) === "yes" || Number(yes) === 1));
  guard("ui_ack_banner", () => ui.ackBanner());
  guard("ui_legend", (v) => ui.toggleLegend(v === undefined ? undefined : Number(v) === 1));
  guard("ui_refresh", () => ui.refresh());
  guard("sup_state", (...a) => ui.setSupervisor(a.join(" ")));
  ui.start().catch((e) => post("ERROR", `ui start: ${e?.stack ?? e}`));
  post("INFO", `panel ${UI_VERSION} attached`);
  return ui;
}
