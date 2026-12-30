// crate-capture Live op-executor, v2 ("Drop it in Live"). Spec: .team/v2/design/draft-pragmatist.md §1,
// leader decisions D3/D4/D7 in .team/v2/design/implementation.md. The v1 warp/apply/region ops are gone.
//
// ES5 only: loads in Max 9 `v8` (the device uses [v8 lom.js v8]) and in the Node test harness (fake_lom.mjs).
//
// Inlet messages:
//   exec <json>   run one request (queued, one at a time, never inside the caller's stack)
//   ping, loadready
// Outlet 0:
//   /lom/log <line>      every log line (also to the Max console)
//   /lom/result <json>   one per exec
//
// Requests:
//   {id, mode:"insert", ops:[
//      ["find_arrangement_clip_by_path", "/abs/path.wav"],      // optional, first: already in the set -> "duplicate"
//      ["create_audio_track"],                                  // Song.create_audio_track(-1): new track at the END
//   or ["reuse_track", <track_id>, "<orig name>", <orig color>] // retry after CLIP_CREATE_FAILED: our flagged empty
//                                                              // track if still untouched (else a new track)
//      ["set_track_name", "$track", "<name>"],                  // optional (D3: the insert path does not send it)
//      ["create_arrangement_clip", "$track", <beats>|"playhead", "/abs/path.wav"],
//      ["set_unwarped", "$clip"],                               // warping=0, looping=0, read back 100 ms x 10 -> WARP_STUCK
//      ["readback", {}] ]}                                      // last: R3 check that no other track changed
//   {id, mode:"status", ops:[["song_status"]]}                  // read only: transport, tempo, sig, view
// Result:
//   {id, status:"ok"|"duplicate"|"error", error?:{code,message,op}, song:{...}, readback:{track_index, track_id,
//    track_name, clip_id, start_beat, end_beat, warping, looping, file_path, arranger_visible, others_unchanged},
//    flagged_track?, timing_ms, engine, version}
//
// Guardrails (F14 rule, kept): every mutation goes through guard(). It allows only Song.create_audio_track(-1),
// and name/colour/create_audio_clip on the track THIS request created, and warping/looping on the clip it created.
// A failed insert never deletes anything: our own new track is renamed "? capture failed" and coloured red (D7).
// While Live records in the Arrangement (record_mode 1 and playing) an insert is refused before any mutation
// with RECORDING; Node waits and retries (D4). Past the request's expires_at no further mutating op starts
// (EXPIRED, see checkDeadline).

autowatch = 1;
inlets = 1;
outlets = 1;

var ENGINE = (typeof jsarguments !== "undefined" && jsarguments.length > 1) ? String(jsarguments[1]) : "unknown";
var VERSION = "v2-1";
var UNWARP_RETRY_MS = 100;
var UNWARP_RETRIES = 10;
var MAX_BEATS = 1576800;
var RED_RGB = 0xFF3636;
var TRACK_FAILED_NAME = "? capture failed";
var TOL_BEAT = 1e-6;
var RED_INDEX = 14;          // Live 12.4.16 palette index of RED_RGB (docs/live-api-notes.md)
var ABORTED = {};            // id -> epoch ms when Node gave up on it (timeout); never mutate for it again
var ABORT_TTL_MS = 600000;   // #145: an entry is dropped when its request finishes or is dropped, else after 10 min
var ABORT_MAX = 64;          //       and never more than this many (oldest dropped first)

// #144: Node sends expires_at (epoch ms). Past it, or after "abort <id>", lom.js starts no further Live change
// for that request: the deadline is checked before EACH mutating op (create/reuse the track, rename it, create
// the clip, set warping/looping), never in the middle of one. Stopping there is EXPIRED, handled like any error:
// a track we made that has no clip yet is flagged "? capture failed" (red, never deleted) as for
// CLIP_CREATE_FAILED; a clip already placed stays as it is (possibly still warped), and the retry's
// find_arrangement_clip_by_path reports it as "duplicate".
function checkDeadline(ex) {
    if (ABORTED.hasOwnProperty(ex.id)) { delete ABORTED[ex.id]; fail("EXPIRED", "Node gave up on this request"); }
    var x = ex.req && ex.req.expires_at;
    if (typeof x === "number" && now() > x) { fail("EXPIRED", "past its deadline by " + (now() - x) + " ms"); }
}

function pruneAborted() {
    var t = now(), keys = [], k;
    for (k in ABORTED) {
        if (!ABORTED.hasOwnProperty(k)) { continue; }
        if (!(t - ABORTED[k] <= ABORT_TTL_MS)) { delete ABORTED[k]; } else { keys.push(k); }
    }
    if (keys.length > ABORT_MAX) {
        keys.sort(function (a, b) { return ABORTED[a] - ABORTED[b]; });
        for (var i = 0; i < keys.length - ABORT_MAX; i++) { delete ABORTED[keys[i]]; }
    }
}

var SELF = this;
// Max 9 v8 garbage-collects a Task nothing refers to, so it may never fire (and the queue sticks). Keep every
// scheduled Task in TASKS until it has run.
var TASKS = {};
var TASK_SEQ = 0;
function later(ms, fn) {
    var key = "t" + (++TASK_SEQ);
    var t = new Task(function () { delete TASKS[key]; fn(); }, SELF);
    TASKS[key] = t;
    t.schedule(ms);
    return t;
}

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
function parseIds(raw) {
    var t = joinStr(raw).split(/\s+/), out = [];
    for (var i = 0; i < t.length - 1; i++) {
        if (t[i] === "id") { out.push(Number(t[i + 1])); i++; }
    }
    return out;
}
function now() { return new Date().getTime(); }
function posixFromMax(p) {
    p = String(p);
    var i = p.indexOf(":/");
    return i >= 0 ? p.substring(i + 1) : p;
}
function dirname(p) { var i = p.lastIndexOf("/"); return i >= 0 ? p.substring(0, i) : "."; }
function deviceDir(p) {
    p = String(p).replace(/\/+$/, "");
    return /\.(amxd|maxpat)$/i.test(p) ? dirname(p) : p;
}

function LomError(code, message) { this.code = code; this.message = message; }
function fail(code, message) { throw new LomError(code, message); }

function log(s) {
    var line = "[" + ENGINE + "] " + s;
    post(line + "\n");
    outlet(0, "/lom/log", line);
}

// ---------------------------------------------------------------- op table + validation
// arg kinds: "str", "path", "ref:<name>", "pos", "obj"
var OPS = {
    find_arrangement_clip_by_path: { args: ["path"], mode: "insert" },
    create_audio_track:            { args: [], mode: "insert" },
    reuse_track:                   { args: ["num", "str", "num"], mode: "insert" },
    set_track_name:                { args: ["ref:$track", "str"], mode: "insert" },
    create_arrangement_clip:       { args: ["ref:$track", "pos", "path"], mode: "insert" },
    set_unwarped:                  { args: ["ref:$clip"], mode: "insert" },
    readback:                      { args: ["obj"], mode: "insert" },
    song_status:                   { args: [], mode: "status" }
};

function validate(req) {
    if (!req || typeof req !== "object" || isArr(req)) { return "request is not an object"; }
    if (typeof req.id !== "string" || req.id.length === 0) { return "request needs a string id"; }
    var mode = req.mode === undefined ? "insert" : req.mode;
    if (mode !== "insert" && mode !== "status") { return "bad mode " + mode; }
    var ops = req.ops;
    if (!isArr(ops) || ops.length === 0) { return "ops must be a non-empty array"; }
    var have = {}, counts = {}, path = null;
    for (var i = 0; i < ops.length; i++) {
        var op = ops[i];
        if (!isArr(op) || typeof op[0] !== "string") { return "op " + i + " is not [name, ...args]"; }
        var spec = OPS.hasOwnProperty(op[0]) ? OPS[op[0]] : null;
        if (!spec) { return { code: "OP_NOT_ALLOWED", message: "op " + i + " '" + op[0] + "' is not whitelisted" }; }
        if (spec.mode !== mode) { return "op " + i + " " + op[0] + " is not allowed in " + mode + " mode"; }
        if (op.length - 1 !== spec.args.length) { return "op " + i + " " + op[0] + " takes " + spec.args.length + " args"; }
        counts[op[0]] = (counts[op[0]] || 0) + 1;
        if (counts[op[0]] > 1) { return "op " + op[0] + " at most once"; }
        for (var a = 0; a < spec.args.length; a++) {
            var k = spec.args[a], v = op[a + 1];
            var bad = (k === "str" && (typeof v !== "string" || v.length === 0)) ||
                (k === "num" && (typeof v !== "number" || !isFinite(v))) ||
                (k === "path" && (typeof v !== "string" || v.charAt(0) !== "/")) ||
                (k === "pos" && !(v === "playhead" || (typeof v === "number" && isFinite(v)))) ||
                (k === "obj" && (v === null || typeof v !== "object" || isArr(v))) ||
                (k.indexOf("ref:") === 0 && v !== k.substring(4));
            if (bad) { return "op " + i + " " + op[0] + " arg " + (a + 1) + " must be " + (k === "path" ? "an absolute path" : k); }
            if (k.indexOf("ref:") === 0 && !have[v]) { return "op " + i + " uses " + v + " before it exists"; }
        }
        if (op[0] === "find_arrangement_clip_by_path") {
            if (i !== 0) { return "find_arrangement_clip_by_path must be the first op"; }
            path = op[1];
        }
        if (op[0] === "create_arrangement_clip" && path !== null && op[3] !== path) { return "create_arrangement_clip path differs from find_arrangement_clip_by_path"; }
        if (op[0] === "create_audio_track" || op[0] === "reuse_track") {
            if (have["$track"]) { return "one of create_audio_track / reuse_track"; }
            have["$track"] = true;
        }
        if (op[0] === "create_arrangement_clip") { have["$clip"] = true; }
        if (op[0] === "readback" && i !== ops.length - 1) { return "readback must be the last op"; }
    }
    if (mode === "insert" && counts.create_arrangement_clip && !counts.set_unwarped) { return "create_arrangement_clip needs set_unwarped"; }
    return null;
}

// ---------------------------------------------------------------- Live access
function api(path) { return new LiveAPI(path); }
function trackIds() { return parseIds(api("live_set").get("tracks")); }
function trackIndex(id) {
    var ids = trackIds();
    for (var i = 0; i < ids.length; i++) { if (ids[i] === id) { return i; } }
    return -1;
}
function tryNum(fn) { try { var v = fn(); return isFinite(v) ? v : null; } catch (e) { return null; } }

function songStatus() {
    var s = api("live_set");
    var st = {
        tempo: tryNum(function () { return num(s.get("tempo")); }),
        sig: [tryNum(function () { return num(s.get("signature_numerator")); }), tryNum(function () { return num(s.get("signature_denominator")); })],
        playing: tryNum(function () { return num(s.get("is_playing")); }) === 1,
        song_beats: tryNum(function () { return num(s.get("current_song_time")); }),
        record_mode: tryNum(function () { return num(s.get("record_mode")); }),
        tracks: tryNum(function () { return s.getcount("tracks"); }),
        arranger_visible: null
    };
    try { st.arranger_visible = num(api("live_app view").call("is_view_visible", "Arranger")) === 1; } catch (e) { st.arranger_visible = null; }
    return st;
}

// Every pre-existing track's arrangement clip ids (R3), one get per track. The insert only ever adds an
// arrangement clip on our own track, so that is what could go wrong; session slots and names are not read
// (cheap on big sets, and no false alarm when the user records in Session view or renames a track).
function snapshot(exceptId) {
    var ids = trackIds(), out = [];
    for (var i = 0; i < ids.length; i++) {
        if (ids[i] === exceptId) { continue; }
        var arr;
        try { arr = parseIds(api("live_set tracks " + i).get("arrangement_clips")).join(","); } catch (e) { arr = "-"; }
        out.push(ids[i] + ":" + arr);
    }
    return out.join("|");
}

// Every Live mutation goes through mutCall/mutSet. `role` is what the caller believes the object is.
function guard(ex, role, obj, kind, name, args) {
    var id = Number(obj.id), ok = false;
    if (kind === "call") {
        if (name === "create_audio_track") { ok = role === "song" && args.length === 1 && args[0] === -1; }
        else if (name === "create_audio_clip") { ok = role === "track" && ex.trackOwned && id === ex.trackId && id !== 0; }
    } else if (kind === "set") {
        if (name === "name" || name === "color") { ok = role === "track" && ex.trackOwned && id === ex.trackId; }
        else if (name === "warping" || name === "looping") { ok = role === "clip" && ex.clipOwned && id === ex.clipId; }
    }
    if (!ok) { fail("GUARDRAIL", "refused " + kind + " " + name + " on " + role + " id " + id); }
}
function mutCall(ex, role, obj, name, args) {
    guard(ex, role, obj, "call", name, args);
    if (args.length === 1) { return obj.call(name, args[0]); }
    return obj.call(name, args[0], args[1]);
}
function mutSet(ex, role, obj, name, v) {
    guard(ex, role, obj, "set", name, [v]);
    obj.set(name, v);
}

// Paths match when they are equal after NFC normalisation, or when both sit in the same ASCII drop folder
// ".../<drop_id>/<name>.wav" (Live may report the name in NFD, or with a symlink resolved: review B1).
function nfc(p) { p = String(p); return typeof p.normalize === "function" ? p.normalize("NFC") : p; }
function dropKey(p) {
    var parts = String(p).split("/");
    var dir = parts.length >= 2 ? parts[parts.length - 2] : "";
    return /^[0-9A-Za-z][0-9A-Za-z-]{7,63}$/.test(dir) ? dir : null;
}
function samePath(a, b) {
    if (a === null || b === null || a === undefined || b === undefined) { return false; }
    if (nfc(a) === nfc(b)) { return true; }
    var ka = dropKey(a);
    return ka !== null && ka === dropKey(b) && /\.wav$/i.test(String(a)) && /\.wav$/i.test(String(b));
}
// Scans the newest tracks first (ours are appended at the end); one get per track plus one per audio clip.
function findArrangementClipByPath(path) {
    var ids = trackIds();
    for (var t = ids.length - 1; t >= 0; t--) {
        var clips;
        try { clips = parseIds(api("live_set tracks " + t).get("arrangement_clips")); } catch (e) { continue; }   // group/return tracks
        for (var k = 0; k < clips.length; k++) {
            var fp = null;
            try { fp = joinStr(api("id " + clips[k]).get("file_path")); } catch (e1) { fp = null; }   // MIDI clips have none
            if (fp && samePath(fp, path)) { return { track: t, trackId: ids[t], clipId: clips[k] }; }
        }
    }
    return null;
}

// ---------------------------------------------------------------- execution
function Exec(req, done) {
    this.req = req;
    this.id = req && typeof req.id === "string" ? req.id : "";
    this.mode = req && req.mode === "status" ? "status" : "insert";
    this.ops = req && isArr(req.ops) ? req.ops : [];
    this.done = done;
    this.i = 0;
    this.t0 = now();
    this.trackId = 0; this.trackOwned = false;
    this.clipId = 0; this.clipOwned = false;
    this.filePath = null;
    this.startBeat = null;
    this.unwarpSet = false; this.unwarpTries = 0;
    this.before = null;
    this.status = null;
}

var HANDLERS = {
    song_status: function (ex) { ex.song = songStatus(); },
    find_arrangement_clip_by_path: function (ex, op) {
        var t0 = now();
        var f = findArrangementClipByPath(op[1]);
        ex.scanMs = now() - t0;
        if (f) {
            ex.status = "duplicate";
            ex.trackId = f.trackId; ex.clipId = f.clipId; ex.filePath = op[1];
            ex.rb = readClip(ex);
            return { stop: true };
        }
    },
    create_audio_track: function (ex) {
        checkDeadline(ex);
        var song = api("live_set");
        var st = songStatus();
        if (st.record_mode === 1 && st.playing) { fail("RECORDING", "Live is recording in the Arrangement"); }
        var before = trackIds();
        ex.before = snapshot(0);
        mutCall(ex, "song", song, "create_audio_track", [-1]);
        var after = trackIds(), fresh = [];
        for (var i = 0; i < after.length; i++) { if (before.indexOf(after[i]) < 0) { fresh.push(after[i]); } }
        if (fresh.length !== 1) { fail("TRACK_CREATE_FAILED", "expected 1 new track, got " + fresh.length); }
        ex.trackId = fresh[0]; ex.trackOwned = true;
    },
    reuse_track: function (ex, op) {
        var idx = trackIndex(op[1]), ok = false;
        if (idx >= 0) {
            var t = api("live_set tracks " + idx), sc = 0, n = 0, arr = [1];
            try {
                arr = parseIds(t.get("arrangement_clips"));
                n = t.getcount("clip_slots");
                for (var k = 0; k < n; k++) { if (num(api("live_set tracks " + idx + " clip_slots " + k).get("has_clip")) === 1) { sc++; } }
                ok = joinStr(t.get("name")) === TRACK_FAILED_NAME && arr.length === 0 && sc === 0 && num(t.get("has_audio_input")) === 1 &&
                    (num(t.get("color")) === RED_RGB || num(t.get("color_index")) === RED_INDEX);
            } catch (e) { ok = false; }
        }
        if (!ok) { ex.reused = false; return HANDLERS.create_audio_track(ex); }
        checkDeadline(ex);
        var st = songStatus();
        if (st.record_mode === 1 && st.playing) { fail("RECORDING", "Live is recording in the Arrangement"); }
        ex.trackId = op[1]; ex.trackOwned = true; ex.reused = true;
        ex.reuseFrom = { track_id: op[1], orig_name: op[2], orig_color: op[3] };
        ex.before = snapshot(op[1]);
        var tr = api("id " + op[1]);
        mutSet(ex, "track", tr, "name", op[2]);
        mutSet(ex, "track", tr, "color", op[3]);
    },
    set_track_name: function (ex, op) { checkDeadline(ex); mutSet(ex, "track", api("id " + ex.trackId), "name", op[2]); },
    create_arrangement_clip: function (ex, op) {
        checkDeadline(ex);
        var idx = trackIndex(ex.trackId);
        if (idx < 0) { fail("CLIP_CREATE_FAILED", "our new track vanished"); }
        var tr = api("live_set tracks " + idx);
        var beats = op[2] === "playhead" ? num(api("live_set").get("current_song_time")) : op[2];
        if (!isFinite(beats)) { beats = 0; }
        beats = Math.max(0, Math.min(MAX_BEATS, beats));
        var before = parseIds(tr.get("arrangement_clips"));
        var err = null;
        try { mutCall(ex, "track", tr, "create_audio_clip", [op[3], beats]); }
        catch (e) { if (e instanceof LomError) { throw e; } err = e && e.message ? e.message : String(e); }
        // The returned id was 0 before 12.2.13: find the clip by diffing arrangement_clips either way.
        var after = parseIds(tr.get("arrangement_clips")), fresh = [];
        for (var i = 0; i < after.length; i++) { if (before.indexOf(after[i]) < 0) { fresh.push(after[i]); } }
        if (fresh.length !== 1) { fail("CLIP_CREATE_FAILED", err || ("expected 1 new arrangement clip, got " + fresh.length)); }
        ex.clipId = fresh[0]; ex.clipOwned = true;
        ex.filePath = op[3]; ex.startBeat = beats;
    },
    set_unwarped: function (ex) {
        var c = api("id " + ex.clipId);
        if (!ex.unwarpSet) {
            checkDeadline(ex);   // the re-asks below belong to this same op and are not checked again
            // #207: each write is its own undo step in Live, and Live cannot group them with the insert
            // (no begin_undo_step in Live 12). Write only what Live actually turned on, so a clip Live did not
            // auto-warp is removed with a single undo.
            if (num(c.get("warping")) !== 0) { mutSet(ex, "clip", c, "warping", 0); }
            if (num(c.get("looping")) !== 0) { mutSet(ex, "clip", c, "looping", 0); }
            ex.unwarpSet = true;
        }
        if (num(c.get("warping")) === 0 && num(c.get("looping")) === 0) { return; }
        if (++ex.unwarpTries > UNWARP_RETRIES) {
            fail("WARP_STUCK", "warping " + num(c.get("warping")) + " looping " + num(c.get("looping")) + " after " + (UNWARP_RETRIES * UNWARP_RETRY_MS) + " ms");
        }
        if (ex.unwarpTries === 1 || ex.unwarpTries === 5) {   // Live may take the first set late: ask once more
            if (num(c.get("warping")) !== 0) { mutSet(ex, "clip", c, "warping", 0); }
            if (num(c.get("looping")) !== 0) { mutSet(ex, "clip", c, "looping", 0); }
        }
        return { waitMs: UNWARP_RETRY_MS };
    },
    readback: function (ex) {
        ex.rb = readClip(ex);
        var rb = ex.rb;
        if (ex.before !== null) {
            rb.others_unchanged = snapshot(ex.trackId) === ex.before;
            if (!rb.others_unchanged) { fail("TRACKS_CHANGED", "a track this request did not create changed"); }
        }
        if (ex.filePath !== null && !samePath(rb.file_path, ex.filePath)) { fail("READBACK_MISMATCH", "file_path " + rb.file_path); }
        if (ex.startBeat !== null && Math.abs(rb.start_beat - ex.startBeat) > TOL_BEAT) {
            fail("READBACK_MISMATCH", "clip at " + rb.start_beat + " beats, asked " + ex.startBeat);
        }
    }
};

function readClip(ex) {
    var idx = trackIndex(ex.trackId);
    var rb = { track_index: idx, track_id: ex.trackId, track_name: idx >= 0 ? joinStr(api("live_set tracks " + idx).get("name")) : null,
        clip_id: ex.clipId, start_beat: null, end_beat: null, warping: null, looping: null, file_path: null,
        arranger_visible: null, others_unchanged: null };
    if (ex.clipId) {
        var c = api("id " + ex.clipId);
        rb.start_beat = tryNum(function () { return num(c.get("start_time")); });
        rb.end_beat = tryNum(function () { return num(c.get("end_time")); });
        rb.warping = tryNum(function () { return num(c.get("warping")); });
        rb.looping = tryNum(function () { return num(c.get("looping")); });
        try { rb.file_path = joinStr(c.get("file_path")); } catch (e) { rb.file_path = null; }
    }
    try { rb.arranger_visible = num(api("live_app view").call("is_view_visible", "Arranger")) === 1; } catch (e2) { rb.arranger_visible = null; }
    return rb;
}

// D7: if our track exists but no clip landed on it (CLIP_CREATE_FAILED, or EXPIRED between the track and the
// clip), flag the track and never delete. A placed clip that failed
// a later check (WARP_STUCK, TRACKS_CHANGED, READBACK_MISMATCH) stays as it is, for the user to see.
function markFailed(ex) {
    if (!ex.trackOwned || ex.clipOwned) { return; }
    try {
        var t = api("id " + ex.trackId);
        var orig = joinStr(t.get("name")), col = num(t.get("color"));
        if (orig !== TRACK_FAILED_NAME) { ex.flaggedFrom = { track_id: ex.trackId, orig_name: orig, orig_color: col }; }
        else if (ex.reuseFrom) { ex.flaggedFrom = ex.reuseFrom; }
        mutSet(ex, "track", t, "name", TRACK_FAILED_NAME);
        mutSet(ex, "track", t, "color", RED_RGB);
        ex.flagged = true;
    } catch (e) { log("markFailed: " + (e && e.message ? e.message : e)); }
}

function pump(ex) {
    while (ex.i < ex.ops.length) {
        var op = ex.ops[ex.i];
        try {
            var r = HANDLERS[op[0]](ex, op);
            if (r && r.stop) { break; }
            if (r && r.waitMs) {
                later(r.waitMs, function () { pump(ex); });
                return;
            }
        } catch (e) {
            var code = e instanceof LomError ? e.code : "OP_FAILED";
            var msg = (e && e.message) ? e.message : String(e);
            ex.error = { code: code, message: msg, op: op[0] };
            ex.status = "error";
            markFailed(ex);
            if (ex.trackOwned || ex.clipId) { try { ex.rb = readClip(ex); } catch (e2) { /* ignore */ } }
            if (ex.rb && ex.before !== null) { try { ex.rb.others_unchanged = snapshot(ex.trackId) === ex.before; } catch (e3) { /* ignore */ } }
            break;
        }
        ex.i++;
    }
    finish(ex);
}

function finish(ex) {
    if (!ex.status) { ex.status = "ok"; }
    var res = { id: ex.id, status: ex.status, engine: ENGINE, version: VERSION, timing_ms: now() - ex.t0 };
    if (ex.error) { res.error = ex.error; }
    if (!ex.song && typeof LiveAPI !== "undefined") { try { ex.song = songStatus(); } catch (e) { /* ignore */ } }
    if (ex.song) { res.song = ex.song; }
    if (ex.rb) { res.readback = ex.rb; }
    if (ex.flagged) { res.flagged_track = TRACK_FAILED_NAME; if (ex.flaggedFrom) { res.flagged = ex.flaggedFrom; } }
    if (ex.reused !== undefined) { res.reused_track = ex.reused; }
    if (ex.scanMs !== undefined) { res.scan_ms = ex.scanMs; }
    ex.done(res);
}

function runRequest(req, done) {
    var ex = new Exec(req, done);
    var err = validate(req);
    if (err) {
        ex.status = "error";
        ex.error = typeof err === "string" ? { code: "INVALID_OPS", message: err } : err;
        finish(ex); return;
    }
    if (typeof LiveAPI === "undefined") {
        ex.status = "error"; ex.error = { code: "NO_LIVEAPI", message: "LiveAPI not available in engine " + ENGINE };
        finish(ex); return;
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
    later(0, function () {
        // deferred: never runs inside an observer callback or the caller's stack. Whatever happens, the job
        // answers exactly once and the queue moves on (review M2).
        var answered = false;
        var answer = function (res) {
            if (answered) { return; }
            answered = true;
            // #145: the request is done (or dropped): an abort for it is no longer needed
            if (job.req && typeof job.req.id === "string") { delete ABORTED[job.req.id]; }
            pruneAborted();
            try { job.done(res); } catch (e0) { log("result handler threw: " + e0); }
            drain();
        };
        try { runRequest(job.req, answer); }
        catch (e) {
            log("request " + (job.req && job.req.id) + " threw: " + (e && e.message ? e.message : e));
            answer({ id: job.req && typeof job.req.id === "string" ? job.req.id : "", status: "error", engine: ENGINE, version: VERSION,
                timing_ms: 0, error: { code: "EXEC_CRASHED", message: String(e && e.message ? e.message : e) } });
        }
    });
}

function emitResult(res) {
    if (res.readback || res.error) {   // status polls are not logged
        log("RESULT " + res.id + " " + res.status + (res.error ? " " + res.error.code + " " + res.error.message : "") + " (" + res.timing_ms + " ms)");
    }
    outlet(0, "/lom/result", JSON.stringify(res));
}

// ---------------------------------------------------------------- messages
function exec(json) {
    var req;
    try { req = JSON.parse(String(json)); } catch (e) {
        emitResult({ id: "", status: "error", engine: ENGINE, version: VERSION, timing_ms: 0, error: { code: "BAD_JSON", message: String(e) } });
        return;
    }
    enqueue(req, emitResult);
}

function abort(id) { ABORTED[String(id)] = now(); pruneAborted(); }

function ping() {
    var ok = typeof LiveAPI !== "undefined";
    var line = "pong engine=" + ENGINE + " version=" + VERSION + " LiveAPI=" + (ok ? "yes" : "no");
    if (ok) {
        try {
            var app = api("live_app");
            line += " live=" + joinStr(app.call("get_major_version")) + "." + joinStr(app.call("get_minor_version")) + "." +
                joinStr(app.call("get_bugfix_version"));
            line += " tracks=" + api("live_set").getcount("tracks");
        } catch (e) { line += " error=" + e; }
    }
    log(line);
}

function loadready() {
    var dir = null;
    try { dir = deviceDir(posixFromMax(this.patcher.filepath)); } catch (e) { dir = null; }
    log("device ready; dir " + dir);
    ping();
}

function anything() { log("unknown message '" + messagename + "'"); }

// Node test harness hook (ignored inside Max).
if (typeof module !== "undefined" && module.exports) {
    module.exports = { validate: validate, runRequest: runRequest, parseIds: parseIds, deviceDir: deviceDir, OPS: OPS, samePath: samePath };
}
