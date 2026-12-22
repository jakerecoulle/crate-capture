// crate-capture Live op-executor (F2). Spec: .team/design/implementation.md section 5.
//
// ES5 only: the same file loads in Max 9 `v8` (the engine the device uses) and in
// legacy `js` (kept for parity checks). The device loads it as [v8 lom.js v8].
//
// Inlet messages:
//   exec <json>           run one request {id, mode:"insert"|"apply"|"cleanup", confirm_replace?, expect?, ops:[...]}
//   selftest              run fixtures/manifest.json (read with Dict) from the device folder
//   selftest_with <json>  same, manifest given inline (used by tools/m1_insert.py over OSC)
//   ping, loadready
// Outlet 0:
//   /lom/log <line>       every log line (also to the Max console)
//   /lom/result <json>    one per exec: {id, status, error?, readback, timing_ms, engine}
//
// Ops (whitelist; anything else is rejected before any Live call):
//   find_clip_by_path path | create_audio_track | set_track_name $track s | set_track_color $track rgb |
//   create_audio_clip $track 0 path | set_warping $clip 1 | remove_existing_warp_markers $clip |
//   add_warp_marker $clip beat sec | set_clip_color $clip rgb | set_clip_name $clip s |
//   set_clip_region $clip {looping, start_beat?, end_beat?} (insert only, M1 grid fit) |
//   readback {level} | flag_orphan_track name (mode cleanup only)
// In mode "apply" the only ref is $selected_clip (the clip in Live's detail view) and
// create_*/find_* are not allowed (F14 Apply). An apply request must carry
// expect {clip_id, file_path}: the clip the device analysed. If the selection is another
// clip (or the same clip now points at another file) nothing is changed: SELECTION_CHANGED.
// Mode "cleanup" (F14, ruling A4) allows exactly one op, flag_orphan_track <track name>:
// the last audio track with that name and no clip is renamed "? capture failed" and
// coloured red. Nothing is ever deleted.
//
// Live facts this file relies on (S2, Live 12.4.16, see docs/live-api-notes.md):
//   * add_warp_marker takes a JSON string {"beat_time","sample_time"}; sample_time is SECONDS.
//   * a marker added in the same tick as warping=1 lands.
//   * Live keeps at least 2 warp markers: remove_warp_marker on the last two is ignored.
//   * add_warp_marker on a beat that already holds a marker is ignored. A fresh clip has
//     auto markers at beat 0 and at Live's guessed end beat, so markers are reconciled,
//     never "cleared then added".
//   * patcher.filepath is the device FOLDER inside Live.

autowatch = 1;
inlets = 1;
outlets = 1;

var ENGINE = (typeof jsarguments !== "undefined" && jsarguments.length > 1) ? String(jsarguments[1]) : "unknown";
var VERSION = "m1-1";
var TOL_S = 0.002;          // marker sample_time tolerance (2 ms)
var TOL_BEAT = 1e-6;        // marker beat_time tolerance
var TOL_REGION = 1e-4;      // loop/start/end marker tolerance in beats (0.03 ms at 174 BPM)
var WARP_RETRY_MS = 100;    // re-read warping every 100 ms ...
var WARP_RETRIES = 10;      // ... for up to 1 s
var RECONCILE_ROUNDS = 6;
var RED_RGB = 0xFF3636;
// color_index Live snaps each level color to. null = not recorded yet: the self-test
// prints "RECORD color_index" lines; copy them here and into docs/live-api-notes.md.
var COLOR_INDEX = { green: 19, yellow: 59, red: 14 };   // Live 12.4.16 SELFTEST 2026-12-21
var LEVELS = ["green", "yellow", "red"];

var SELF = this;
var LOGFILE = null;
var DEVICE_DIR = null;

// ---------------------------------------------------------------- small helpers
function isArr(v) {
    return Object.prototype.toString.call(v) === "[object Array]" ||
        (v !== null && typeof v === "object" && typeof v.length === "number" && typeof v !== "string");
}
function first(v) { return isArr(v) ? v[0] : v; }
function joinStr(v) {
    if (isArr(v)) {
        var p = [];
        for (var i = 0; i < v.length; i++) { p.push(String(v[i])); }
        return p.join(" ");
    }
    return (v === null || v === undefined) ? "" : String(v);
}
function num(v) { return Number(first(v)); }
function endsWith(s, suf) { return s.length >= suf.length && s.substring(s.length - suf.length) === suf; }
function posixFromMax(p) {
    // "Macintosh HD:/Users/x/y" -> "/Users/x/y"
    p = String(p);
    var i = p.indexOf(":/");
    return i >= 0 ? p.substring(i + 1) : p;
}
function dirname(p) { var i = p.lastIndexOf("/"); return i >= 0 ? p.substring(0, i) : "."; }
// Live's patcher.filepath is the device's FOLDER; Max's is the file. Handle both.
function deviceDir(p) {
    p = String(p).replace(/\/+$/, "");
    return /\.(amxd|maxpat)$/i.test(p) ? dirname(p) : p;
}

// LiveAPI.get() on a dict property returns a JSON string, an array holding one, or
// an array of tokens, depending on engine. Recover the object.
function parseDictProp(raw) {
    if (raw === null || raw === undefined) { return null; }
    if (typeof raw === "object" && !isArr(raw)) { return raw; }
    var s = String(joinStr(raw));
    var a = s.indexOf("{"), b = s.lastIndexOf("}");
    if (a < 0 || b < a) { return null; }
    try { return JSON.parse(s.substring(a, b + 1)); } catch (e) { return null; }
}
function markerList(obj) {
    if (!obj) { return []; }
    var m = obj.warp_markers !== undefined ? obj.warp_markers : obj;
    if (!isArr(m)) { return []; }
    var out = [];
    for (var i = 0; i < m.length; i++) {
        out.push({ beat_time: Number(m[i].beat_time), sample_time: Number(m[i].sample_time) });
    }
    out.sort(function (x, y) { return x.beat_time - y.beat_time; });
    return out;
}
function sameMarker(a, b) {
    return Math.abs(a.beat_time - b.beat_time) < TOL_BEAT && Math.abs(a.sample_time - b.sample_time) <= TOL_S;
}
function indexOfMarker(list, m) {
    for (var i = 0; i < list.length; i++) { if (sameMarker(list[i], m)) { return i; } }
    return -1;
}
function hasBeat(list, beat) {
    for (var i = 0; i < list.length; i++) { if (Math.abs(list[i].beat_time - beat) < TOL_BEAT) { return true; } }
    return false;
}
function fmtMarkers(list) {
    var s = [];
    var n = Math.min(list.length, 6);
    for (var i = 0; i < n; i++) { s.push(list[i].beat_time + "b@" + list[i].sample_time.toFixed(4) + "s"); }
    if (list.length > n) { s.push("... +" + (list.length - n)); }
    return list.length + " [" + s.join(" ") + "]";
}
function parseIds(raw) {
    var t = joinStr(raw).split(/\s+/), out = [];
    for (var i = 0; i < t.length - 1; i++) {
        if (t[i] === "id") { out.push(Number(t[i + 1])); i++; }
    }
    return out;
}
function now() { return new Date().getTime(); }

function LomError(code, message) { this.code = code; this.message = message; }
function fail(code, message) { throw new LomError(code, message); }

// ---------------------------------------------------------------- logging
function log(s) {
    var line = "[" + ENGINE + "] " + s;
    post(line + "\n");
    outlet(0, "/lom/log", line);
    if (LOGFILE) {
        try {
            var f = new File(LOGFILE, "readwrite");
            if (!f.isopen) { f = new File(LOGFILE, "write"); }
            if (f.isopen) { f.position = f.eof; f.writeline(line); f.close(); }
        } catch (e) { /* best effort */ }
    }
}

// ---------------------------------------------------------------- op table + validation
// arg kinds: "str", "num", "ref:<name>", "zero", "one", "obj"
var OPS = {
    find_clip_by_path:            { args: ["str"], insertOnly: true },
    create_audio_track:           { args: [], insertOnly: true },
    set_track_name:               { args: ["ref:$track", "str"], insertOnly: true },
    set_track_color:              { args: ["ref:$track", "num"], insertOnly: true },
    create_audio_clip:            { args: ["ref:$track", "zero", "str"], insertOnly: true },
    set_warping:                  { args: ["clip", "one"] },
    remove_existing_warp_markers: { args: ["clip"] },
    add_warp_marker:              { args: ["clip", "num", "num"] },
    set_clip_color:               { args: ["clip", "num"] },
    set_clip_name:                { args: ["clip", "str"] },
    set_clip_region:              { args: ["clip", "obj"], insertOnly: true },
    readback:                     { args: ["obj"] },
    flag_orphan_track:            { args: ["str"], cleanupOnly: true }
};

function validate(req) {
    if (!req || typeof req !== "object") { return "request is not an object"; }
    var mode = req.mode === undefined ? "insert" : req.mode;
    if (mode !== "insert" && mode !== "apply" && mode !== "cleanup") { return "bad mode " + mode; }
    var ops = req.ops;
    if (!isArr(ops) || ops.length === 0) { return "ops must be a non-empty array"; }
    if (mode === "apply") {
        var x = req.expect;
        if (!x || typeof x !== "object" || isArr(x) || typeof x.clip_id !== "number" || !(x.clip_id > 0) ||
            typeof x.file_path !== "string" || x.file_path.charAt(0) !== "/") {
            return "apply needs expect {clip_id, file_path} (the analysed clip)";
        }
    }
    if (mode === "cleanup" && ops.length !== 1) { return "cleanup takes exactly one op"; }
    if (req.octave !== undefined) {
        var o = req.octave;
        if (mode !== "insert" || !o || typeof o !== "object" || isArr(o) || typeof o.low !== "number" || !(o.low > 0) ||
            typeof o.high !== "number" || Math.abs(o.high - 2 * o.low) > 1e-6) {
            return "octave must be {low, high = 2 x low} on an insert";
        }
    }
    var clipRef = mode === "insert" ? "$clip" : "$selected_clip";
    var have = { "$selected_clip": mode === "apply" };
    var counts = {}, path0 = null, lastMarker = null;
    for (var i = 0; i < ops.length; i++) {
        var op = ops[i];
        if (!isArr(op) || typeof op[0] !== "string") { return "op " + i + " is not [name, ...args]"; }
        var spec = OPS.hasOwnProperty(op[0]) ? OPS[op[0]] : null;
        if (!spec) { return { code: "OP_NOT_ALLOWED", message: "op " + i + " '" + op[0] + "' is not whitelisted" }; }
        if (op.length - 1 !== spec.args.length) { return "op " + i + " " + op[0] + " takes " + spec.args.length + " args"; }
        if (mode === "apply" && spec.insertOnly) { return "op " + i + " " + op[0] + " is not allowed in apply mode"; }
        if ((mode === "cleanup") !== (spec.cleanupOnly === true)) { return "op " + i + " " + op[0] + " is not allowed in " + mode + " mode"; }
        counts[op[0]] = (counts[op[0]] || 0) + 1;
        for (var a = 0; a < spec.args.length; a++) {
            var k = spec.args[a], v = op[a + 1];
            var bad = (k === "str" && (typeof v !== "string" || v.length === 0)) ||
                (k === "num" && (typeof v !== "number" || !isFinite(v))) ||
                (k === "zero" && v !== 0) || (k === "one" && v !== 1) ||
                (k === "obj" && (v === null || typeof v !== "object" || isArr(v))) ||
                (k === "clip" && v !== clipRef) ||
                (k.indexOf("ref:") === 0 && v !== k.substring(4));
            if (bad) { return "op " + i + " " + op[0] + " arg " + (a + 1) + " must be " + (k === "clip" ? clipRef : k); }
            if ((k === "clip" || k.indexOf("ref:") === 0) && !have[v]) { return "op " + i + " uses " + v + " before it exists"; }
        }
        if (op[0] === "find_clip_by_path" && i !== 0) { return "find_clip_by_path must be the first op"; }
        if (op[0] === "create_audio_track") { have["$track"] = true; }
        if (op[0] === "create_audio_clip") { have["$clip"] = true; }
        if (op[0] === "readback" && i !== ops.length - 1) { return "readback must be the last op"; }
        if (op[0] === "readback" && op[1].level !== undefined && LEVELS.indexOf(op[1].level) < 0) { return "bad level " + op[1].level; }
        if ((op[0] === "find_clip_by_path" && op[1].charAt(0) !== "/") || (op[0] === "create_audio_clip" && op[3].charAt(0) !== "/")) {
            return "op " + i + " " + op[0] + " needs an absolute path";
        }
        if (op[0] === "find_clip_by_path" && mode === "insert" && path0 === null) { path0 = op[1]; }
        if (op[0] === "create_audio_clip" && path0 !== null && op[3] !== path0) { return "create_audio_clip path differs from find_clip_by_path"; }
        if (op[0] === "set_clip_region") {
            var rg = op[2], hasS = rg.start_beat !== undefined, hasE = rg.end_beat !== undefined;
            if (rg.looping !== 0 && rg.looping !== 1) { return "op " + i + " set_clip_region looping must be 0 or 1"; }
            if (hasS !== hasE) { return "op " + i + " set_clip_region start_beat and end_beat go together"; }
            if (hasS && !(typeof rg.start_beat === "number" && isFinite(rg.start_beat) && typeof rg.end_beat === "number" &&
                isFinite(rg.end_beat) && rg.end_beat > rg.start_beat)) {
                return "op " + i + " set_clip_region needs finite start_beat < end_beat";
            }
            if (rg.looping === 1 && !hasS) { return "op " + i + " set_clip_region: a loop needs start_beat and end_beat"; }
            if (hasS && !counts.add_warp_marker) { return "op " + i + " set_clip_region with beats needs the warp markers first"; }
            if (counts.set_clip_region > 1) { return "at most one set_clip_region"; }
        }
        if (op[0] === "add_warp_marker") {
            if (counts.set_clip_region) { return "op " + i + " add_warp_marker after set_clip_region"; }
            if (!counts.set_warping || !counts.remove_existing_warp_markers) {
                return "op " + i + " add_warp_marker needs set_warping and remove_existing_warp_markers before it";
            }
            if (op[3] < 0) { return "op " + i + " sample_time < 0"; }
            if (lastMarker && !(op[2] > lastMarker[0] && op[3] > lastMarker[1])) {
                return "op " + i + " warp markers must strictly increase in beat_time and sample_time";
            }
            lastMarker = [op[2], op[3]];
        }
    }
    if ((counts.create_audio_track || 0) > 1 || (counts.create_audio_clip || 0) > 1) { return "at most one create_audio_track/create_audio_clip"; }
    if ((counts.add_warp_marker || 0) === 1) { return { code: "MARKERS_LT_2", message: "set at least 2 warp markers (Live's guessed tempo wins otherwise)" }; }
    if (mode === "insert" && counts.create_audio_clip && !counts.create_audio_track) { return "create_audio_clip needs create_audio_track"; }
    return null;
}

// ---------------------------------------------------------------- execution
function Exec(req, done) {
    this.req = req;
    this.id = req && req.id !== undefined ? String(req.id) : "";
    this.mode = req && (req.mode === "apply" || req.mode === "cleanup") ? req.mode : "insert";
    this.ops = req ? req.ops : [];
    this.done = done;
    this.i = 0;
    this.t0 = now();
    this.trackId = 0; this.trackOwned = false;
    this.clipId = 0; this.clipOwned = false;
    this.slotId = 0;
    this.filePath = null;
    this.trackName = null; this.clipName = null; this.color = null;
    this.warpingSet = false; this.warpTries = 0;
    this.replace = false;      // remove_existing_warp_markers ran on this clip
    this.planned = [];
    this.region = null;        // set_clip_region argument (M1)
    this.reconcileDue = false;
    this.rounds = 0;
    this.status = null;
}

function api(path) { return new LiveAPI(path); }

var REGION_PROPS = ["looping", "loop_start", "loop_end", "start_marker", "end_marker"];
// Live refuses a start >= end, so set the pair in an order that never crosses the current values.
function setPair(ex, c, lo, hi, a, b) {
    if (b > num(c.get(lo))) { mutSet(ex, "clip", c, hi, b); mutSet(ex, "clip", c, lo, a); }
    else { mutSet(ex, "clip", c, lo, a); mutSet(ex, "clip", c, hi, b); }
}
function applyRegion(ex) {
    var r = ex.region, c = clipObj(ex);
    mutSet(ex, "clip", c, "looping", r.looping);
    if (r.start_beat === undefined) { return; }
    if (r.looping === 1) { setPair(ex, c, "loop_start", "loop_end", r.start_beat, r.end_beat); }
    setPair(ex, c, "start_marker", "end_marker", r.start_beat, r.end_beat);
}
function readRegion(c) {
    return { looping: num(c.get("looping")), loop_start: num(c.get("loop_start")), loop_end: num(c.get("loop_end")),
        start_marker: num(c.get("start_marker")), end_marker: num(c.get("end_marker")) };
}

// Every Live mutation goes through mutCall/mutSet. role is what the caller believes
// the object is; the guard checks it against the ids this op list owns.
function guard(ex, role, obj, kind, name, args) {
    var id = Number(obj.id), ok = false;
    if (kind === "call") {
        if (name === "create_audio_track") { ok = role === "song" && args.length === 1 && args[0] === -1; }
        else if (name === "create_audio_clip") { ok = role === "slot" && ex.trackOwned && id === ex.slotId && id !== 0; }
        else if (name === "add_warp_marker" || name === "remove_warp_marker") { ok = role === "clip" && id === ex.clipId && ex.clipOwned; }
    } else if (kind === "set") {
        if (name === "name") {
            ok = (role === "track" && id === ex.trackId && ex.trackOwned) || (role === "clip" && id === ex.clipId && ex.clipOwned);
        } else if (name === "color" && role === "track") {
            ok = id === ex.trackId && ex.trackOwned;   // our own new track: level colour, or red when it failed
        } else if (name === "color" || name === "warping") {
            ok = role === "clip" && id === ex.clipId && ex.clipOwned;
        } else if (REGION_PROPS.indexOf(name) >= 0) {
            ok = role === "clip" && id === ex.clipId && ex.clipOwned && ex.mode === "insert";   // M1: new clips only
        }
    }
    if (!ok) { fail("GUARDRAIL", "refused " + kind + " " + name + " on " + role + " id " + id); }
}
function mutCall(ex, role, obj, name, args) {
    guard(ex, role, obj, "call", name, args);
    if (args.length === 0) { return obj.call(name); }
    if (args.length === 1) { return obj.call(name, args[0]); }
    return obj.call(name, args[0], args[1]);
}
function mutSet(ex, role, obj, name, v) {
    guard(ex, role, obj, "set", name, [v]);
    obj.set(name, v);
}

function trackIds() { return parseIds(api("live_set").get("tracks")); }
function trackIndex(id) {
    var ids = trackIds();
    for (var i = 0; i < ids.length; i++) { if (ids[i] === id) { return i; } }
    return -1;
}
function clipObj(ex) { return api("id " + ex.clipId); }
function readMarkers(clip) { return markerList(parseDictProp(clip.get("warp_markers"))); }
function addMarker(ex, clip, m) {
    // Form B (S2): one JSON string, sample_time in seconds. Works in v8 and js.
    mutCall(ex, "clip", clip, "add_warp_marker", [JSON.stringify({ beat_time: m.beat_time, sample_time: m.sample_time })]);
}
function removeMarker(ex, clip, beat) { mutCall(ex, "clip", clip, "remove_warp_marker", [beat]); }

function findClipByPath(path) {
    var ids = trackIds();
    for (var t = 0; t < ids.length; t++) {
        var tr = api("live_set tracks " + t);
        var n = tr.getcount("clip_slots");
        for (var s = 0; s < n; s++) {
            var slot = api("live_set tracks " + t + " clip_slots " + s);
            if (num(slot.get("has_clip")) !== 1) { continue; }
            var c = api("live_set tracks " + t + " clip_slots " + s + " clip");
            if (num(c.get("is_audio_clip")) !== 1) { continue; }
            if (joinStr(c.get("file_path")) === path) {
                return { track: t, slot: s, trackId: ids[t], clipId: Number(c.id) };
            }
        }
    }
    return null;
}

// Converge the clip's markers to exactly the planned set (see header: min-2 rule and
// no-op adds on occupied beats). Extras are only removed when this op list replaced
// the markers (remove_existing_warp_markers).
// Live always reports a tail pseudo-marker exactly 1/32 beat after the last real marker,
// spaced at Live's own guessed tempo. It cannot be removed and it moves with the last
// marker (Live 12.4.16 SELFTEST, 2026-12-20). It is not an extra marker.
var TAIL_BEATS = 0.03125;
function lastBeat(planned) {
    var b = -Infinity;
    for (var i = 0; i < planned.length; i++) { if (planned[i].beat_time > b) { b = planned[i].beat_time; } }
    return b;
}
function isTail(m, planned) {
    return planned.length > 0 && Math.abs(m.beat_time - (lastBeat(planned) + TAIL_BEATS)) < TOL_BEAT;
}
function unmatched(list, planned) {
    var out = [], tailSeen = false;
    for (var i = 0; i < list.length; i++) {
        if (indexOfMarker(planned, list[i]) >= 0) { continue; }
        if (!tailSeen && isTail(list[i], planned)) { tailSeen = true; continue; }   // exactly one ignored
        out.push(list[i]);
    }
    return out;
}
function tailOf(list, planned) {
    for (var i = 0; i < list.length; i++) { if (isTail(list[i], planned)) { return list[i]; } }
    return null;
}
function missing(list, planned) {
    var out = [];
    for (var i = 0; i < planned.length; i++) { if (indexOfMarker(list, planned[i]) < 0) { out.push(planned[i]); } }
    return out;
}
function reconcile(ex) {
    var clip = clipObj(ex), planned = ex.planned, helper = null, r;
    for (r = 0; r < RECONCILE_ROUNDS; r++) {
        var list = readMarkers(clip);
        var miss = missing(list, planned);
        var extra = unmatched(list, planned);
        if (miss.length === 0 && extra.length === 0) { break; }
        var before = list.length + ":" + miss.length + ":" + extra.length;
        var i;
        for (i = 0; i < miss.length; i++) {
            if (!hasBeat(list, miss[i].beat_time)) { addMarker(ex, clip, miss[i]); list = readMarkers(clip); }
        }
        {
            // extras sitting on a planned beat first: they block that add
            extra = unmatched(list, planned);
            extra.sort(function (a, b) { return (hasBeat(planned, b.beat_time) ? 1 : 0) - (hasBeat(planned, a.beat_time) ? 1 : 0); });
            for (i = 0; i < extra.length; i++) {
                var cur = readMarkers(clip);
                if (indexOfMarker(cur, extra[i]) < 0) { continue; }
                if (helper && sameMarker(extra[i], helper)) {
                    if (missing(cur, planned).length) { continue; }   // keep the helper until the plan is in
                    helper = null;
                }
                removeMarker(ex, clip, extra[i].beat_time);
            }
            list = readMarkers(clip);
        }
        var after = list.length + ":" + missing(list, planned).length + ":" + unmatched(list, planned).length;
        if (after === before && !helper && planned.length >= 2 && missing(list, planned).length > 0) {
            // Stuck at Live's 2-marker floor: a blocking marker can't be removed and a planned
            // add is refused (occupied beat or out of order). Add a helper halfway between the
            // first two markers (always free and in order) so the blocker can go; the helper
            // is removed once the plan is complete.
            var p0 = list.length >= 2 ? list[0] : planned[0], p1 = list.length >= 2 ? list[1] : planned[1];
            helper = { beat_time: (p0.beat_time + p1.beat_time) / 2, sample_time: (p0.sample_time + p1.sample_time) / 2 };
            if (!hasBeat(list, helper.beat_time)) { addMarker(ex, clip, helper); } else { helper = null; }
        }
    }
    ex.rounds += r;
    ex.reconcileDue = false;
}

var HANDLERS = {
    find_clip_by_path: function (ex, op) {
        var t0 = now();
        var f = findClipByPath(op[1]);
        ex.scanMs = now() - t0;
        if (f) {
            // Dedupe only on a previous SUCCESS (review M3): the found clip must match what this
            // op list would produce. A clip left by a failed attempt (red, " !", wrong markers)
            // is reported as PREVIOUS_INSERT_FAILED; it is never edited and never duplicated.
            ex.found = f;
            ex.clipId = f.clipId; ex.trackId = f.trackId;
            expectFromOps(ex);
            var rb = readback(ex);
            ex.rb = rb;
            if (rb.ok) { ex.status = "duplicate"; }
            else {
                ex.status = "failed";
                ex.error = { code: "PREVIOUS_INSERT_FAILED", message: "clip for " + op[1] + " exists from a failed attempt: " + rb.failed.join("; ") };
            }
            return { stop: true };
        }
    },
    create_audio_track: function (ex) {
        var song = api("live_set");
        var before = trackIds();
        mutCall(ex, "song", song, "create_audio_track", [-1]);
        var after = trackIds(), fresh = [];
        for (var i = 0; i < after.length; i++) { if (before.indexOf(after[i]) < 0) { fresh.push(after[i]); } }
        if (fresh.length !== 1) { fail("TRACK_CREATE_FAILED", "expected 1 new track, got " + fresh.length); }
        ex.trackId = fresh[0]; ex.trackOwned = true;
    },
    set_track_name: function (ex, op) {
        mutSet(ex, "track", api("id " + ex.trackId), "name", op[2]);
        ex.trackName = op[2];
    },
    // F14 C4: the new track takes the level colour too (legend: green 0x3DC300, yellow 0xFFE600, red 0xFF3636)
    set_track_color: function (ex, op) {
        mutSet(ex, "track", api("id " + ex.trackId), "color", op[2]);
    },
    create_audio_clip: function (ex, op) {
        var idx = trackIndex(ex.trackId);
        if (idx < 0) { fail("CLIP_CREATE_FAILED", "own track vanished"); }
        var slot = api("live_set tracks " + idx + " clip_slots 0");
        ex.slotId = Number(slot.id);
        mutCall(ex, "slot", slot, "create_audio_clip", [op[3]]);
        if (num(slot.get("has_clip")) !== 1) { fail("CLIP_CREATE_FAILED", "slot 0 has no clip after create_audio_clip(" + op[3] + ")"); }
        var c = api("live_set tracks " + idx + " clip_slots 0 clip");
        ex.clipId = Number(c.id); ex.clipOwned = true;
        ex.filePath = op[3];
    },
    set_warping: function (ex) {
        var c = clipObj(ex);
        if (!ex.warpingSet) { mutSet(ex, "clip", c, "warping", 1); ex.warpingSet = true; }
        if (num(c.get("warping")) === 1) { return; }
        if (++ex.warpTries > WARP_RETRIES) { fail("WARP_TIMEOUT", "warping still 0 after " + (WARP_RETRIES * WARP_RETRY_MS) + " ms"); }
        return { waitMs: WARP_RETRY_MS, again: true };
    },
    remove_existing_warp_markers: function (ex) {
        var c = clipObj(ex);
        var list = readMarkers(c);
        ex.replace = true;
        for (var i = 0; i < list.length; i++) { removeMarker(ex, c, list[i].beat_time); }
        ex.leftAfterRemove = readMarkers(c).length;
    },
    add_warp_marker: function (ex, op) {
        var m = { beat_time: op[2], sample_time: op[3] };
        ex.planned.push(m);
        ex.reconcileDue = true;
        var c = clipObj(ex);
        if (!hasBeat(readMarkers(c), m.beat_time)) { addMarker(ex, c, m); }
    },
    set_clip_color: function (ex, op) {
        var c = clipObj(ex);
        mutSet(ex, "clip", c, "color", op[2]); ex.color = op[2];
        // the palette snap, read before any failure marking can recolour the clip (m6)
        ex.colorIndexSet = num(c.get("color_index"));
    },
    set_clip_name: function (ex, op) { mutSet(ex, "clip", clipObj(ex), "name", op[2]); ex.clipName = op[2]; },
    set_clip_region: function (ex, op) { ex.region = op[2]; applyRegion(ex); },
    flag_orphan_track: function (ex, op) {
        var ids = trackIds(), found = -1;
        for (var t = ids.length - 1; t >= 0 && found < 0; t--) {
            var tr = api("live_set tracks " + t);
            if (joinStr(tr.get("name")) !== op[1]) { continue; }
            var audio = 1;
            try { audio = num(tr.get("has_audio_input")); } catch (e0) { audio = 1; }
            if (audio !== 1) { continue; }
            var n = tr.getcount("clip_slots"), empty = true;
            for (var s = 0; s < n && empty; s++) {
                if (num(api("live_set tracks " + t + " clip_slots " + s).get("has_clip")) === 1) { empty = false; }
            }
            if (empty) { found = t; }
        }
        ex.orphan = { flagged: 0, track: null };
        if (found < 0) { return; }
        ex.trackId = ids[found]; ex.trackOwned = true;   // owned for this one rename + recolour
        var tr2 = api("id " + ex.trackId);
        mutSet(ex, "track", tr2, "name", TRACK_FAILED_NAME);
        mutSet(ex, "track", tr2, "color", RED_RGB);
        ex.orphan = { flagged: 1, track: found, name: joinStr(tr2.get("name")) };
    },
    readback: function (ex, op) {
        ex.level = op[1].level;
        var rb = readback(ex);
        if (!rb.ok && rb.markerFail && (ex.planned.length || ex.region)) {
            log("markers/region off; retry once :: " + fmtMarkers(rb.warp_markers));
            if (ex.planned.length) { reconcile(ex); }
            if (ex.region) { applyRegion(ex); }
            rb = readback(ex);
        }
        ex.rb = rb;
        if (!rb.ok) { fail(rb.markerFail ? "WARP_FAILED" : "READBACK_MISMATCH", rb.failed.join("; ")); }
    }
};

function readback(ex) {
    var c = clipObj(ex);
    var idx = trackIndex(ex.trackId);
    var rb = {
        track_name: idx >= 0 ? joinStr(api("live_set tracks " + idx).get("name")) : null,
        clip_name: joinStr(c.get("name")),
        color: num(c.get("color")),
        color_index: num(c.get("color_index")),
        warping: num(c.get("warping")),
        warp_markers: readMarkers(c),
        file_path: joinStr(c.get("file_path")),
        region: ex.region ? readRegion(c) : null,
        checks: [], failed: [], extra_markers: [], ok: true, markerFail: false
    };
    function chk(name, ok, detail, isMarker) {
        rb.checks.push({ name: name, ok: !!ok, detail: detail });
        if (!ok) { rb.ok = false; rb.failed.push(name + (detail !== undefined ? " (" + detail + ")" : "")); if (isMarker) { rb.markerFail = true; } }
    }
    if (ex.trackName !== null) { chk("track_name", rb.track_name === ex.trackName, rb.track_name); }
    if (ex.clipName !== null) { chk("clip_name", rb.clip_name === ex.clipName, rb.clip_name); }
    if (ex.filePath !== null) { chk("file_path", rb.file_path === ex.filePath, rb.file_path); }
    if (ex.warpingSet) { chk("warping", rb.warping === 1, rb.warping); }
    if (ex.level && ex.color !== null && COLOR_INDEX[ex.level] !== null && COLOR_INDEX[ex.level] !== undefined) {
        chk("color_index", rb.color_index === COLOR_INDEX[ex.level], rb.color_index + " want " + COLOR_INDEX[ex.level]);
    }
    if (ex.planned.length) {
        var miss = missing(rb.warp_markers, ex.planned);
        chk("markers", miss.length === 0, miss.length ? "missing " + fmtMarkers(miss) + " have " + fmtMarkers(rb.warp_markers) : ex.planned.length + " ok", true);
        {
            // Clarification 2026-12-20: the marker set must EQUAL the plan (always, M4). A leftover Live
            // auto marker keeps a guessed tempo, so it is a failure (EXTRA_MARKER).
            rb.extra_markers = unmatched(rb.warp_markers, ex.planned);
            rb.tail_marker = tailOf(rb.warp_markers, ex.planned);
            chk("markers_equal_plan", rb.extra_markers.length === 0,
                rb.extra_markers.length ? "EXTRA_MARKER " + fmtMarkers(rb.extra_markers) : rb.warp_markers.length + " == " + ex.planned.length, true);
        }
    }
    if (ex.region) {
        // M1: the crop (or the uncut full file) is part of the warp; a miss is WARP_FAILED (loud, red)
        var g = rb.region, w = ex.region;
        chk("looping", g.looping === w.looping, g.looping + " want " + w.looping, true);
        if (w.start_beat !== undefined) {
            var near = function (v, want) { return Math.abs(v - want) <= TOL_REGION; };
            // Uncut clip (looping 0): Live may keep its own earlier start (Live run 2026-12-22: wanted 3.55, kept 0).
            // An earlier start cuts nothing, so only a start AFTER the wanted one fails.
            var startOk = w.looping === 1 ? near(g.start_marker, w.start_beat) : g.start_marker <= w.start_beat + TOL_REGION;
            chk("start_marker", startOk, g.start_marker + " want " + w.start_beat, true);
            chk("end_marker", near(g.end_marker, w.end_beat), g.end_marker + " want " + w.end_beat, true);
            if (w.looping === 1) {
                chk("loop_start", near(g.loop_start, w.start_beat), g.loop_start + " want " + w.start_beat, true);
                chk("loop_end", near(g.loop_end, w.end_beat), g.loop_end + " want " + w.end_beat, true);
            }
        }
    }
    return rb;
}

// Expected state of the clip, derived from the op list (used to verify a found duplicate).
function expectFromOps(ex) {
    for (var i = 0; i < ex.ops.length; i++) {
        var op = ex.ops[i];
        if (op[0] === "set_clip_name") { ex.clipName = op[2]; }
        if (op[0] === "create_audio_clip") { ex.filePath = op[3]; }
        if (op[0] === "set_warping") { ex.warpingSet = true; }
        if (op[0] === "add_warp_marker") { ex.planned.push({ beat_time: op[2], sample_time: op[3] }); }
        if (op[0] === "set_clip_color") { ex.color = op[2]; }
        if (op[0] === "set_clip_region") { ex.region = op[2]; }
        if (op[0] === "readback") { ex.level = op[1].level; }
    }
}

// After a failure once the clip exists: keep it, make it loud (R1): red, name ends " !".
var TRACK_FAILED_NAME = "? capture failed";
function markFailed(ex) {
    if (!ex.clipOwned) {
        // Clip creation failed on our new track: never delete it (guardrail); make it loud.
        if (ex.trackOwned && ex.mode === "insert") {
            try {
                var t = api("id " + ex.trackId);
                mutSet(ex, "track", t, "name", TRACK_FAILED_NAME); ex.trackName = TRACK_FAILED_NAME;
                mutSet(ex, "track", t, "color", RED_RGB);
            } catch (e0) { log("markFailed(track): " + (e0 && e0.message ? e0.message : e0)); }
        }
        return;
    }
    try {
        var c = clipObj(ex);
        var name = ex.clipName !== null ? ex.clipName : joinStr(c.get("name"));
        if (!endsWith(name, "!")) { name = name + " !"; }
        mutSet(ex, "clip", c, "name", name); ex.clipName = name;
        mutSet(ex, "clip", c, "color", RED_RGB);
    } catch (e) { log("markFailed: " + (e && e.message ? e.message : e)); }
    // F14 C4: our own new track goes red with its failed clip (never a track we did not create)
    if (ex.trackOwned && ex.mode === "insert") {
        try { mutSet(ex, "track", api("id " + ex.trackId), "color", RED_RGB); }
        catch (e1) { log("markFailed(track color): " + (e1 && e1.message ? e1.message : e1)); }
    }
}

function pump(ex) {
    while (ex.i < ex.ops.length) {
        var op = ex.ops[ex.i];
        try {
            if (ex.reconcileDue && op[0] !== "add_warp_marker") { reconcile(ex); }
            var r = HANDLERS[op[0]](ex, op);
            if (r && r.stop) { break; }
            if (r && r.waitMs) {
                var t = new Task(function () { pump(ex); }, SELF);
                t.schedule(r.waitMs);
                return;
            }
        } catch (e) {
            var code = e instanceof LomError ? e.code : "OP_FAILED";
            var msg = (e && e.message) ? e.message : String(e);
            ex.error = { code: code, message: "op " + ex.i + " " + op[0] + ": " + msg };
            ex.status = "failed";
            markFailed(ex);
            if (ex.clipOwned) { try { ex.rb = readback(ex); } catch (e2) { /* ignore */ } }
            break;
        }
        ex.i++;
    }
    if (ex.reconcileDue && !ex.status) { try { reconcile(ex); } catch (e3) { /* reported by readback */ } }
    finish(ex);
}

function finish(ex) {
    if (!ex.status) { ex.status = ex.mode === "apply" ? "applied" : (ex.mode === "cleanup" ? "cleaned" : "inserted"); }
    var res = { id: ex.id, status: ex.status, engine: ENGINE, version: VERSION, timing_ms: now() - ex.t0 };
    if (ex.error) { res.error = ex.error; }
    if (ex.rb) {
        var rb = ex.rb;
        res.readback = { track_name: rb.track_name, clip_name: rb.clip_name, color: rb.color, color_index: rb.color_index,
            warping: rb.warping, warp_markers: rb.warp_markers, file_path: rb.file_path, region: rb.region, checks: rb.checks,
            extra_markers: rb.extra_markers, tail_marker: rb.tail_marker || null };
        if (ex.found) { res.readback.location = { track: ex.found.track, slot: ex.found.slot }; }
    } else if (ex.trackOwned) {
        // e.g. CLIP_CREATE_FAILED: report the flagged track so F8 can tell the user (review m3)
        var ti = trackIndex(ex.trackId);
        res.readback = { track_id: ex.trackId, track_name: ti >= 0 ? joinStr(api("live_set tracks " + ti).get("name")) : null, checks: [] };
    }
    if (ex.colorIndexSet !== undefined) { res.color_index_set = ex.colorIndexSet; }
    if (ex.orphan) { res.orphan = ex.orphan; }
    if (ex.octave) { res.octave = ex.octave; }
    res.stats = { reconcile_rounds: ex.rounds, scan_ms: ex.scanMs === undefined ? null : ex.scanMs,
        markers_left_after_remove: ex.leftAfterRemove === undefined ? null : ex.leftAfterRemove };
    ex.done(res);
}

// Resolve $selected_clip for apply mode (F14). The clip must be an audio clip.
function bindSelected(ex) {
    var c = api("live_set view detail_clip");
    if (Number(c.id) === 0) { fail("NO_CLIP", "no clip selected"); }
    if (num(c.get("is_audio_clip")) !== 1) { fail("NOT_AUDIO", "selected clip is not an audio clip"); }
    var x = ex.req.expect, fp = joinStr(c.get("file_path"));
    if (Number(c.id) !== x.clip_id || fp !== x.file_path) {
        fail("SELECTION_CHANGED", "the selected clip is not the analysed one (id " + c.id + ", " + fp + ")");
    }
    ex.clipId = Number(c.id); ex.clipOwned = true;   // owned for this user-started Apply only
    ex.filePath = x.file_path;                       // readback checks it
    var needsReplace = false;
    for (var i = 0; i < ex.ops.length; i++) { if (ex.ops[i][0] === "remove_existing_warp_markers") { needsReplace = true; } }
    var real = Math.max(0, readMarkers(c).length - 1);   // minus Live's tail pseudo-marker
    if (needsReplace && real > 2 && ex.req.confirm_replace !== true) {
        fail("NEEDS_CONFIRM", "clip has " + real + " warp markers; confirm_replace required");
    }
}

// M1 octave doubt (leader ruling): the plan is at the lower octave; warp at the octave nearest the set
// tempo by doubling every beat time (markers, start/end). Bar lines stay valid: the plan's bar count is even.
function chooseOctave(ex) {
    var o = ex.req.octave, tempo = num(api("live_set").get("tempo"));
    var useHigh = isFinite(tempo) && tempo > 0 && Math.abs(Math.log(o.high / tempo)) < Math.abs(Math.log(o.low / tempo));
    ex.octave = { low: o.low, high: o.high, set_tempo: tempo, chosen: useHigh ? o.high : o.low };
    if (!useHigh) { return; }
    var out = [];
    for (var i = 0; i < ex.ops.length; i++) {
        var op = ex.ops[i];
        if (op[0] === "add_warp_marker") { out.push([op[0], op[1], op[2] * 2, op[3]]); }
        else if (op[0] === "set_clip_region" && op[2].start_beat !== undefined) {
            out.push([op[0], op[1], { looping: op[2].looping, start_beat: op[2].start_beat * 2, end_beat: op[2].end_beat * 2 }]);
        } else { out.push(op); }
    }
    ex.ops = out;
}

// Run one request. done(result) is called exactly once (maybe later, after a Task).
function runRequest(req, done) {
    var ex = new Exec(req, done);
    var err = validate(req);
    if (err) {
        ex.status = "failed";
        ex.error = typeof err === "string" ? { code: "INVALID_OPS", message: err } : err;
        finish(ex); return;
    }
    if (typeof LiveAPI === "undefined") {
        ex.status = "failed"; ex.error = { code: "NO_LIVEAPI", message: "LiveAPI not available in engine " + ENGINE };
        finish(ex); return;
    }
    if (req.octave) {
        try { chooseOctave(ex); } catch (e1) {
            ex.status = "failed"; ex.error = { code: "OP_FAILED", message: "octave: " + (e1.message || e1) };
            finish(ex); return;
        }
    }
    if (ex.mode === "apply") {
        try { bindSelected(ex); } catch (e) {
            ex.status = "failed"; ex.error = { code: e.code || "OP_FAILED", message: e.message || String(e) };
            finish(ex); return;
        }
    }
    pump(ex);
}

// ---------------------------------------------------------------- request queue (one at a time)
var BUSY = false;
var QUEUE = [];
function enqueue(req, done) {
    QUEUE.push({ req: req, done: done });
    if (!BUSY) { drain(); }
}
function drain() {
    if (!QUEUE.length) { BUSY = false; return; }
    BUSY = true;
    var job = QUEUE.shift();
    var t = new Task(function () {
        // deferred: never runs inside an observer callback or the caller's stack
        runRequest(job.req, function (res) {
            try { job.done(res); } finally { drain(); }
        });
    }, SELF);
    t.schedule(0);
}

function emitResult(res) {
    log("RESULT " + res.id + " " + res.status + (res.error ? " " + res.error.code + " " + res.error.message : "") +
        " (" + res.timing_ms + " ms)");
    outlet(0, "/lom/result", JSON.stringify(res));
}

// ---------------------------------------------------------------- messages
function exec(json) {
    var req;
    try { req = JSON.parse(String(json)); } catch (e) {
        emitResult({ id: "", status: "failed", engine: ENGINE, version: VERSION, timing_ms: 0,
            error: { code: "BAD_JSON", message: String(e) } });
        return;
    }
    enqueue(req, emitResult);
}

function ping() {
    var ok = typeof LiveAPI !== "undefined";
    var line = "pong engine=" + ENGINE + " version=" + VERSION + " LiveAPI=" + (ok ? "yes" : "no");
    if (ok) {
        try {
            var app = api("live_app");
            line += " live=" + joinStr(app.call("get_major_version")) + "." + joinStr(app.call("get_minor_version")) + "." +
                joinStr(app.call("get_bugfix_version"));
            var song = api("live_set");
            line += " tracks=" + song.getcount("tracks") + " tempo=" + joinStr(song.get("tempo"));
        } catch (e) { line += " error=" + e; }
    }
    log(line);
}

// `self` is the jsthis of a message handler (as in the S2 spike, which worked in Live).
function devDir(self) {
    if (DEVICE_DIR) { return DEVICE_DIR; }
    var o = (self && self.patcher) ? self : SELF;
    try { DEVICE_DIR = deviceDir(posixFromMax(o.patcher.filepath)); } catch (e) { DEVICE_DIR = null; }
    return DEVICE_DIR;
}

function loadready() {
    DEVICE_DIR = null;
    log("device ready; dir " + devDir(this));
    ping();
}

// ---------------------------------------------------------------- self-test
var ST = null;

function selftest() {
    var dir = devDir(this);
    var path = dir + "/fixtures/manifest.json";
    var m = null;
    try {
        var d = new Dict();
        d.import_json(path);
        m = JSON.parse(d.stringify());
    } catch (e) { m = null; }
    startSelftest(m, dir, path);
}

function selftest_with(json) {
    var m = null;
    try { m = JSON.parse(String(json)); } catch (e) { m = null; }
    startSelftest(m, devDir(this), "(inline)");
}

function stLog(s) { log("SELFTEST " + s); }

function substitute(v, dir) {
    if (typeof v === "string") { return v.split("$FIXTURES/").join(dir + "/fixtures/"); }
    if (isArr(v)) { var a = []; for (var i = 0; i < v.length; i++) { a.push(substitute(v[i], dir)); } return a; }
    return v;
}

function startSelftest(manifest, dir, src) {
    if (ST) { stLog("already running"); return; }
    LOGFILE = dir ? dir + "/selftest-results.log" : null;
    if (!manifest || !isArr(manifest.fixtures)) {
        stLog("FAIL manifest unreadable: " + src + " (run: python3 device/fixtures/make_fixtures.py)");
        stLog("DONE pass=0 fail=1");
        LOGFILE = null;
        return;
    }
    ST = { fx: manifest.fixtures, i: 0, pass: 0, fail: 0, results: [], dir: dir, t0: now() };
    stLog("=== start " + new Date().toISOString() + " engine=" + ENGINE + " version=" + VERSION + " manifest=" + src);
    ping();
    nextFixture();
}

function stCheck(label, ok, detail) {
    stLog((ok ? "PASS " : "FAIL ") + label + (detail !== undefined ? " :: " + detail : ""));
    if (ok) { ST.pass++; } else { ST.fail++; }
}

function nextFixture() {
    if (ST.i >= ST.fx.length) { endSelftest(); return; }
    var f = ST.fx[ST.i++];
    var req = { id: f.request.id, mode: "insert", ops: [] };
    for (var i = 0; i < f.request.ops.length; i++) { req.ops.push(substitute(f.request.ops[i], ST.dir)); }
    var before = api("live_set").getcount("tracks");
    stLog("--- " + f.file + " level=" + f.level + " bpm=" + f.bpm + " downbeat=" + f.first_downbeat_s + "s markers=" + f.markers.length);
    enqueue(req, function (res) {
        emitResult(res);
        var after = api("live_set").getcount("tracks");
        var rb = res.readback || {};
        var label = f.file + " (" + f.level + ")";
        if (res.status === "inserted") {
            stCheck(label + " inserted", true, res.timing_ms + " ms, reconcile rounds " + res.stats.reconcile_rounds +
                ", markers left after remove " + res.stats.markers_left_after_remove);
            stCheck(label + " exactly one new track", after === before + 1, before + " -> " + after);
            for (var k = 0; k < rb.checks.length; k++) {
                stCheck(label + " readback " + rb.checks[k].name, rb.checks[k].ok, rb.checks[k].detail);
            }
            stLog("markers " + fmtMarkers(rb.warp_markers));
            var p0 = { beat_time: f.markers[0][0], sample_time: f.markers[0][1] };
            var pn = { beat_time: f.markers[f.markers.length - 1][0], sample_time: f.markers[f.markers.length - 1][1] };
            var ia = indexOfMarker(rb.warp_markers, p0), ib = indexOfMarker(rb.warp_markers, pn);
            if (ia >= 0 && ib > ia) {
                var a = rb.warp_markers[ia], b = rb.warp_markers[ib];
                var eff = 60.0 * (b.beat_time - a.beat_time) / (b.sample_time - a.sample_time);
                stCheck(label + " effective BPM within 0.1% of " + f.bpm, Math.abs(eff - f.bpm) / f.bpm < 0.001, eff.toFixed(4));
            }
        } else if (res.status === "duplicate") {
            stCheck(label + " duplicate (second run)", true, "found at track " + (rb.location ? rb.location.track : "?") +
                " slot " + (rb.location ? rb.location.slot : "?") + ", scan " + res.stats.scan_ms + " ms");
            stCheck(label + " no new track on duplicate", after === before, before + " -> " + after);
        } else {
            stCheck(label + " " + res.status, false, res.error ? res.error.code + " " + res.error.message : "");
        }
        // the index read right after set_clip_color (inserted) or from the verified clip (duplicate)
        var ci = res.color_index_set !== undefined ? res.color_index_set : (res.status === "duplicate" ? rb.color_index : null);
        stLog("RECORD " + f.level + " color_index=" + ci + " (set rgb " + f.color_rgb + ")");
        ST.results.push({ level: f.level, status: res.status, color_index: ci });
        nextFixture();
    });
}

function endSelftest() {
    var seen = {}, idx = [], ok = true, levels = 0;
    for (var i = 0; i < ST.results.length; i++) {
        var r = ST.results[i];
        if (r.color_index === undefined || r.color_index === null || isNaN(r.color_index)) { ok = false; continue; }
        if (!seen[r.level]) { seen[r.level] = true; levels++; idx.push(r.color_index); }
    }
    var distinct = true;
    for (var a = 0; a < idx.length; a++) { for (var b = a + 1; b < idx.length; b++) { if (idx[a] === idx[b]) { distinct = false; } } }
    stCheck("m6 three levels -> three distinct color_index", ok && levels === 3 && distinct,
        idx.join(",") + (distinct ? "" : " COLOR_INDEX_COLLISION") + (levels === 3 ? "" : " (only " + levels + " levels read)"));
    var tempo = "?";
    try { tempo = joinStr(api("live_set").get("tempo")); } catch (e) { /* ignore */ }
    stLog("song tempo " + tempo + " ; total " + (now() - ST.t0) + " ms");
    stLog("DONE pass=" + ST.pass + " fail=" + ST.fail + (ST.fail === 0 ? " ALL PASS" : " SOME FAILED"));
    ST = null;
    LOGFILE = null;
}

function anything() {
    log("unknown message '" + messagename + "'");
}

// Node test harness hook (ignored inside Max).
if (typeof module !== "undefined" && module.exports) {
    module.exports = {
        validate: validate, runRequest: runRequest, parseDictProp: parseDictProp, markerList: markerList,
        parseIds: parseIds, deviceDir: deviceDir, posixFromMax: posixFromMax, OPS: OPS, COLOR_INDEX: COLOR_INDEX
    };
}
