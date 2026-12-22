// crate-capture device brain (F8): pure event -> op-list planner.
// Spec: .team/design/implementation.md §5, wave2-rulings F8 A1-A4, A12.
// No I/O, no clock, no randomness: the same event always gives the same plan.

export const LEVELS = Object.freeze(["green", "yellow", "red"]);
// Spec colours (§3.2). Live snaps them to these palette indices (F2 SELFTEST 2026-12-21; lom.js COLOR_INDEX).
export const LEVEL_RGB = Object.freeze({ green: 0x3dc300, yellow: 0xffe600, red: 0xff3636 });
export const COLOR_INDEX = Object.freeze({ green: 19, yellow: 59, red: 14 });
export const NAME_MAX = 64;           // A12: code points
export const PATH_MAX = 1024;
export const TOL_S = 0.002;           // marker sample_time tolerance (lom.js TOL_S)
export const MIN_MARKER_GAP_S = 0.001;

const ERR = (code, message) => ({ ok: false, error: { code, message } });
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isNum = (v) => typeof v === "number" && Number.isFinite(v);

// A12: strip control characters (C0, DEL, C1), keep all other Unicode, cap at NAME_MAX code points.
export function sanitizeName(s) {
  // eslint-disable-next-line no-control-regex
  const clean = String(s).replace(/[\u0000-\u001f\u007f-\u009f]/g, "");
  return Array.from(clean).slice(0, NAME_MAX).join("");
}

// A non-green name says so: "?" / "!", or "(or 180)" for an octave-only doubt (M1 leader ruling).
export const OCTAVE_FLAG = /\(or \d+(\.\d)?\)/;
export const isFlagged = (name) => /[?!]/.test(name) || OCTAVE_FLAG.test(name);

// Absolute POSIX path checks shared by the planner and the pre-send guard.
// Returns null or {code, message}.
export function checkPath(p, { wav = true } = {}) {
  if (typeof p !== "string" || p.length === 0) return { code: "INVALID_EVENT", message: "clip_path must be a non-empty string" };
  if (p.length > PATH_MAX) return { code: "BAD_PATH", message: `clip_path longer than ${PATH_MAX}` };
  if (p.charAt(0) !== "/") return { code: "NOT_ABSOLUTE", message: `clip_path is not absolute: ${p.slice(0, 80)}` };
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(p)) return { code: "BAD_PATH", message: "clip_path contains a control character" };
  const segs = p.split("/");
  if (segs.some((s) => s === ".." || s === ".")) return { code: "BAD_PATH", message: "clip_path has a '.' or '..' segment" };
  if (wav && !/\.wav$/i.test(p)) return { code: "BAD_PATH", message: "clip_path is not a .wav file" };
  return null;
}

// Event-level validation that does not depend on the payload kind.
// Returns null or {code, message}.
export function validateEnvelope(ev) {
  if (!isObj(ev)) return { code: "INVALID_EVENT", message: "event is not an object" };
  if (!Number.isInteger(ev.seq) || ev.seq < 1) return { code: "INVALID_EVENT", message: "seq must be an integer >= 1" };
  if (typeof ev.type !== "string") return { code: "INVALID_EVENT", message: "type missing" };
  if (typeof ev.capture_id !== "string" || ev.capture_id.length === 0) return { code: "INVALID_EVENT", message: "capture_id missing" };
  return null;
}

// Validate a capture.insert payload. Returns null or {code, message}. Never fills defaults.
export function validateInsert(ev) {
  const env = validateEnvelope(ev);
  if (env) return env;
  if (ev.type !== "capture.insert") return { code: "INVALID_EVENT", message: `not a capture.insert: ${ev.type}` };
  const p = ev.payload;
  if (!isObj(p)) return { code: "INVALID_EVENT", message: "payload missing" };
  for (const k of ["track_name", "clip_name", "result_ref"]) {
    if (typeof p[k] !== "string" || p[k].length === 0) return { code: "INVALID_EVENT", message: `payload.${k} must be a non-empty string` };
  }
  if (typeof p.level !== "string" || !LEVELS.includes(p.level)) {
    return { code: "INVALID_EVENT", message: `payload.level must be green|yellow|red, got ${JSON.stringify(p.level)}` };
  }
  if (!Number.isInteger(p.color_rgb) || p.color_rgb < 0 || p.color_rgb > 0xffffff) {
    return { code: "INVALID_EVENT", message: "payload.color_rgb must be an integer 0..0xFFFFFF" };
  }
  for (const k of ["calibrating", "audit"]) {
    if (typeof p[k] !== "boolean") return { code: "INVALID_EVENT", message: `payload.${k} must be a boolean` };
  }
  if (!Array.isArray(p.reasons) || p.reasons.some((r) => typeof r !== "string" || !/^[A-Z][A-Z0-9_]+$/.test(r))) {
    return { code: "INVALID_EVENT", message: "payload.reasons must be an array of UPPER_SNAKE codes" };
  }
  if (p.level !== "green" && p.reasons.length === 0) {
    return { code: "INVALID_EVENT", message: `${p.level} event without reasons (R1)` };
  }
  if (!isNum(p.clip_len_s) || !(p.clip_len_s > 0)) return { code: "INVALID_EVENT", message: "payload.clip_len_s must be a number > 0" };
  const pathErr = checkPath(p.clip_path);
  if (pathErr) return pathErr;

  // colour follows the level, never the other way round (A3)
  if (p.color_rgb !== LEVEL_RGB[p.level]) {
    return { code: "COLOR_MISMATCH", message: `color_rgb ${p.color_rgb} is not the ${p.level} colour ${LEVEL_RGB[p.level]}` };
  }
  // name flags (A4), on the name Live will actually get
  const clipName = sanitizeName(p.clip_name);
  const trackName = sanitizeName(p.track_name);
  if (!clipName || !trackName) return { code: "INVALID_EVENT", message: "name is empty after removing control characters" };
  const flagged = isFlagged(clipName);
  if (p.level === "green" && flagged) return { code: "NAME_FLAG_MISMATCH", message: `green clip name has ?/!: ${clipName}` };
  if (p.level !== "green" && !flagged) return { code: "NAME_FLAG_MISMATCH", message: `${p.level} clip name has no ?/!: ${clipName}` };

  // warp (A1, A2, followup n1)
  const w = p.warp;
  if (!isObj(w)) return { code: "INVALID_EVENT", message: "payload.warp missing" };
  if (w.mode === "none") {
    if (Array.isArray(w.markers) && w.markers.length) return { code: "INVALID_EVENT", message: "warp.mode none with markers" };
    if (p.level === "green") return { code: "INVALID_EVENT", message: "warp.mode none can never be green" };
    return validateRegion(w);
  }
  if (w.mode !== "markers") return { code: "INVALID_EVENT", message: `unknown warp.mode ${JSON.stringify(w.mode)}` };
  if (w.clip_mode !== undefined && w.clip_mode !== "region" && w.clip_mode !== "aligned") {
    return { code: "INVALID_EVENT", message: `unknown warp.clip_mode ${JSON.stringify(w.clip_mode)}` };
  }
  const ms = w.markers;
  if (!Array.isArray(ms) || ms.length < 2) return { code: "INVALID_EVENT", message: "warp needs at least 2 markers" };
  let prev = null;
  for (let i = 0; i < ms.length; i++) {
    const m = ms[i];
    if (!isObj(m) || !isNum(m.beat_time) || !isNum(m.sample_time)) {
      return { code: "INVALID_EVENT", message: `marker ${i} needs finite beat_time and sample_time` };
    }
    if (m.sample_time < 0) return { code: "INVALID_EVENT", message: `marker ${i} sample_time < 0` };
    if (m.sample_time > p.clip_len_s + TOL_S) return { code: "INVALID_EVENT", message: `marker ${i} sample_time past the clip end` };
    if (prev) {
      if (!(m.beat_time > prev.beat_time && m.sample_time > prev.sample_time)) {
        return { code: "INVALID_EVENT", message: `marker ${i} does not strictly increase` };
      }
      if (m.sample_time - prev.sample_time < MIN_MARKER_GAP_S) {
        return { code: "INVALID_EVENT", message: `markers ${i - 1} and ${i} are closer than 1 ms` };
      }
    }
    prev = m;
  }
  const last = ms[ms.length - 1];
  if (Math.abs(last.sample_time - p.clip_len_s) > TOL_S) {
    return { code: "WARP_PLAN_INVALID",
      message: `last marker at ${last.sample_time} s, clip ends at ${p.clip_len_s} s (must match within 2 ms)` };
  }
  return validateRegion(w);
}

// M1 grid fit: warp.region (optional; an older service sends none and the clip keeps Live's region).
// looping=true is a crop to whole bars: start 0 (the first downbeat, a planned marker) to end_beat, which
// must sit inside the audio. looping=false with beats is the full file. Returns null or {code, message}.
export const REGION_TOL_BEATS = 1e-4;
export function validateRegion(w) {
  const r = w.region;
  if (r === undefined) return null;
  const bad = (message) => ({ code: "INVALID_EVENT", message: `warp.region: ${message}` });
  if (!isObj(r)) return bad("not an object");
  if (typeof r.looping !== "boolean" || typeof r.cropped !== "boolean") return bad("looping and cropped must be booleans");
  if (r.looping !== r.cropped) return bad("only a crop loops");
  const hasS = r.start_beat !== undefined, hasE = r.end_beat !== undefined;
  if (hasS !== hasE) return bad("start_beat and end_beat go together");
  if (w.mode === "none") {
    if (r.looping || hasS) return bad("an unwarped clip is never cropped");
    return null;
  }
  if (!hasS) return r.looping ? bad("a loop needs start_beat and end_beat") : null;
  if (!isNum(r.start_beat) || !isNum(r.end_beat) || !(r.end_beat > r.start_beat)) return bad("needs finite start_beat < end_beat");
  if (r.start_beat < 0) return bad("start_beat < 0: Live refuses a negative start marker (renumber the markers)");
  const ms = w.markers, first = ms[0], last = ms[ms.length - 1];
  if (r.end_beat > last.beat_time + REGION_TOL_BEATS) return bad(`end_beat ${r.end_beat} is past the audio (${last.beat_time})`);
  if (r.looping) {
    if (Math.abs(r.start_beat - first.beat_time) > REGION_TOL_BEATS) return bad("a loop starts at the first marker (the downbeat)");
    if (!Number.isInteger(r.bars) || r.bars < 1 || ![3, 4].includes(r.beats_per_bar)) return bad("a loop needs bars >= 1 and beats_per_bar 3|4");
    if (Math.abs(r.end_beat - r.bars * r.beats_per_bar) > REGION_TOL_BEATS) return bad("end_beat is not bars x beats_per_bar");
    if (r.octave !== undefined && r.bars % 2 !== 0) return bad("an octave-doubt crop needs an even bar count");
  } else if (r.start_beat > first.beat_time + REGION_TOL_BEATS) {
    return bad("an uncropped clip must start at or before the first marker (nothing cut)");
  }
  if (r.octave !== undefined) {
    const o = r.octave;
    if (!isObj(o) || !isNum(o.low) || !(o.low > 0) || !isNum(o.high) || Math.abs(o.high - 2 * o.low) > 1e-6) {
      return bad("octave needs low > 0 and high = 2 x low");
    }
  }
  return null;
}

// The set_clip_region op argument for a validated warp, or null (markers but no region: an older service).
export function regionOpArg(w) {
  const r = w.region;
  if (w.mode === "none") return { looping: 0 };   // M1: an unwarped clip is never looped (nothing cut)
  if (!isObj(r)) return null;
  const arg = { looping: r.looping ? 1 : 0 };
  if (r.start_beat !== undefined) { arg.start_beat = r.start_beat; arg.end_beat = r.end_beat; }
  return arg;
}

// Build the insert request. `opts.clipPath` replaces payload.clip_path (main passes the realpath, A6);
// `opts.attempt` makes the request id unique per attempt.
export function planInsert(ev, opts = {}) {
  const bad = validateInsert(ev);
  if (bad) return ERR(bad.code, bad.message);
  const p = ev.payload;
  const path = opts.clipPath ?? p.clip_path;
  const pathErr = checkPath(path);
  if (pathErr) return ERR(pathErr.code, pathErr.message);
  const ops = [
    ["find_clip_by_path", path],
    ["create_audio_track"],
    ["set_track_name", "$track", sanitizeName(p.track_name)],
    ["create_audio_clip", "$track", 0, path],
    ["set_track_color", "$track", LEVEL_RGB[p.level]],   // F14 C4: track and clip both carry the level colour
  ];
  if (p.warp.mode === "markers") {
    ops.push(["set_warping", "$clip", 1], ["remove_existing_warp_markers", "$clip"]);
    for (const m of p.warp.markers) ops.push(["add_warp_marker", "$clip", m.beat_time, m.sample_time]);
  }
  const region = regionOpArg(p.warp);
  if (region) ops.push(["set_clip_region", "$clip", region]);
  ops.push(
    ["set_clip_color", "$clip", LEVEL_RGB[p.level]],
    ["set_clip_name", "$clip", sanitizeName(p.clip_name)],
    ["readback", { level: p.level }],
  );
  const id = opts.attempt === undefined ? `ev${ev.seq}` : `ev${ev.seq}.${opts.attempt}`;
  const request = { id, mode: "insert", ops };
  // M1 octave doubt: lom.js reads the set tempo and doubles every beat time if `high` is nearer
  const oct = p.warp.region?.octave;
  if (isObj(oct)) request.octave = { low: oct.low, high: oct.high };
  const guard = validateRequest(request);
  if (guard) return ERR(guard.code, guard.message);
  return { ok: true, request };
}

// What the UI hook gets about an insert (O12): never part of the ops.
export function uiSummary(ev) {
  const p = isObj(ev?.payload) ? ev.payload : {};
  return {
    seq: ev?.seq, capture_id: ev?.capture_id, level: p.level, reasons: p.reasons, clip_name: p.clip_name,
    track_name: p.track_name, calibrating: p.calibrating, audit: p.audit, result_ref: p.result_ref,
    clip_path: p.clip_path, stale: ev?.stale,
  };
}

const PATH_OPS = { find_clip_by_path: 1, create_audio_clip: 3 };

// Pre-send guard for EVERY request to lom.js (inserts and F14 Apply).
// lom.js defaults a missing mode to insert and echoes a missing id, so both are rejected here.
export function validateRequest(req) {
  if (!isObj(req)) return { code: "INVALID_REQUEST", message: "request is not an object" };
  if (typeof req.id !== "string" || req.id.length === 0) return { code: "INVALID_REQUEST", message: "request id missing" };
  if (req.mode !== "insert" && req.mode !== "apply" && req.mode !== "cleanup") return { code: "INVALID_REQUEST", message: `bad or missing mode ${JSON.stringify(req.mode)}` };
  if (!Array.isArray(req.ops) || req.ops.length === 0) return { code: "INVALID_REQUEST", message: "ops must be a non-empty array" };
  for (let i = 0; i < req.ops.length; i++) {
    const op = req.ops[i];
    if (!Array.isArray(op) || typeof op[0] !== "string") return { code: "INVALID_REQUEST", message: `op ${i} malformed` };
    const at = PATH_OPS[op[0]];
    if (at !== undefined) {
      const e = checkPath(op[at], { wav: false });
      if (e) return { code: e.code, message: `op ${i} ${op[0]}: ${e.message}` };
    }
  }
  return null;
}
