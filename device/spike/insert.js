// Spike S2: Live insert + warp from a Max for Live script.
// ES5 only, so the same file loads in Max 9 `v8` (modern) and `js` (legacy).
// The device instantiates it twice: [v8 insert.js v8] and [js insert.js js].
//
// Messages (inlet 0):
//   ping                                    -> reports engine + LiveAPI availability
//   insert <path> <bpm> <downbeatSec> <name> <color>
//                                           -> full insert + probes + PASS/FAIL readback
//   selftest                                -> insert both bundled fixtures (fixtures/manifest)
//   logfile <posix path>                    -> also append log lines to this file
// Output (outlet 0): "/s2/log <line>" for every log line (device sends it to
// [print S2] and [udpsend 127.0.0.1 47012]).

autowatch = 1;
inlets = 1;
outlets = 1;

var ENGINE = (typeof jsarguments !== "undefined" && jsarguments.length > 1) ? String(jsarguments[1]) : "unknown";
var LOGFILE = null;
var TOL_S = 0.002; // 2 ms tolerance on warp marker sample_time readback
var STEP_MS = 150;   // delay used after deferred setters (warping)

// ---------------------------------------------------------------- logging
function log(s) {
    var line = "[" + ENGINE + "] " + s;
    post(line + "\n");
    outlet(0, "/s2/log", line);
    if (LOGFILE) {
        try {
            var f = new File(LOGFILE, "readwrite");
            if (!f.isopen) { f = new File(LOGFILE, "write"); }
            if (f.isopen) { f.position = f.eof; f.writeline(line); f.close(); }
        } catch (e) { /* file logging is best effort */ }
    }
}

function check(label, ok, detail) {
    var r = ok ? "PASS" : "FAIL";
    log(r + " " + label + (detail !== undefined ? " :: " + detail : ""));
    if (RUN) { if (ok) { RUN.pass++; } else { RUN.fail++; } }
    return ok;
}

function logfile(p) { LOGFILE = String(p); log("logging to " + LOGFILE); }

// ---------------------------------------------------------------- pure helpers (unit tested)
// Two markers: downbeat on beat 0, and the last whole bar inside the file.
function computeMarkers(bpm, downbeatSec, lengthSec) {
    var bar = 240.0 / bpm; // 4/4
    var k = Math.floor((lengthSec - downbeatSec) / bar - 1e-9);
    if (k < 1) { k = 1; }
    return [
        { beat_time: 0.0, sample_time: downbeatSec },
        { beat_time: 4.0 * k, sample_time: downbeatSec + k * bar }
    ];
}

// LiveAPI.get() on a dict property returns (depending on engine/version) a JSON
// string, an array holding one, or an array of tokens. Recover the JSON object.
function isArr(v) {
    return Object.prototype.toString.call(v) === "[object Array]" ||
        (v !== null && typeof v === "object" && typeof v.length === "number" && typeof v !== "string");
}

function parseDictProp(raw) {
    var s = raw;
    if (raw === null || raw === undefined) { return null; }
    if (typeof raw === "object" && !isArr(raw)) { return raw; }
    if (isArr(raw)) {
        var parts = [];
        for (var i = 0; i < raw.length; i++) { parts.push(String(raw[i])); }
        s = parts.join(" ");
    }
    s = String(s);
    var a = s.indexOf("{"), b = s.lastIndexOf("}");
    if (a < 0 || b < a) { return null; }
    try { return JSON.parse(s.substring(a, b + 1)); } catch (e) { return null; }
}

function markerList(obj) {
    if (!obj) { return []; }
    var m = obj.warp_markers !== undefined ? obj.warp_markers : obj;
    if (m && m.warp_markers !== undefined) { m = m.warp_markers; }
    if (!isArr(m)) { return []; }
    var out = [];
    for (var i = 0; i < m.length; i++) {
        out.push({ beat_time: Number(m[i].beat_time), sample_time: Number(m[i].sample_time) });
    }
    return out;
}

function findMarker(list, beat, sampleSec) {
    for (var i = 0; i < list.length; i++) {
        if (Math.abs(list[i].beat_time - beat) < 1e-6 &&
            (sampleSec === undefined || Math.abs(list[i].sample_time - sampleSec) <= TOL_S)) {
            return list[i];
        }
    }
    return null;
}

function fmtMarkers(list) {
    var s = [];
    for (var i = 0; i < list.length; i++) {
        s.push("(" + list[i].beat_time.toFixed(4) + "b @ " + list[i].sample_time.toFixed(6) + "s)");
    }
    return list.length + " markers " + s.join(" ");
}

function first(v) {
    if (isArr(v)) { return v[0]; }
    return v;
}

function joinStr(v) {
    if (isArr(v)) {
        var p = [];
        for (var i = 0; i < v.length; i++) { p.push(String(v[i])); }
        return p.join(" ");
    }
    return String(v);
}

function posixFromMax(p) {
    // "Macintosh HD:/Users/x/y.amxd" -> "/Users/x/y.amxd"
    p = String(p);
    var i = p.indexOf(":/");
    return i >= 0 ? p.substring(i + 1) : p;
}

function dirname(p) { var i = p.lastIndexOf("/"); return i >= 0 ? p.substring(0, i) : "."; }

// Live's patcher.filepath is the device's FOLDER (no file name); Max's is the file. Handle both.
function deviceDir(p) {
    p = String(p).replace(/\/+$/, "");
    return /\.(amxd|maxpat)$/i.test(p) ? dirname(p) : p;
}

// ---------------------------------------------------------------- add_warp_marker call forms
// Each form takes (api, beat, sampleSec). Readback decides which one worked.
var FORMS = [
    { id: "A_object",      fn: function (api, b, s) { api.call("add_warp_marker", { beat_time: b, sample_time: s }); } },
    { id: "B_json_string", fn: function (api, b, s) { api.call("add_warp_marker", JSON.stringify({ beat_time: b, sample_time: s })); } },
    { id: "C_json_array",  fn: function (api, b, s) { api.call("add_warp_marker", [JSON.stringify({ beat_time: b, sample_time: s })]); } },
    { id: "D_dict_name",   fn: function (api, b, s) {
        var d = new Dict();
        d.set("beat_time", b); d.set("sample_time", s);
        api.call("add_warp_marker", "dictionary", d.name);
    } },
    { id: "E_key_values",  fn: function (api, b, s) { api.call("add_warp_marker", "beat_time", b, "sample_time", s); } },
    { id: "F_two_floats",  fn: function (api, b, s) { api.call("add_warp_marker", b, s); } }
];

// ---------------------------------------------------------------- step runner (Task-based delays)
var RUN = null;
var QUEUE = [];
var runner = new Task(runNext, this);

function runNext() {
    if (!RUN) { return; }
    if (RUN.i >= RUN.steps.length) {
        log("SUMMARY " + RUN.label + " : " + RUN.pass + " PASS, " + RUN.fail + " FAIL" +
            (RUN.workingForms ? " ; add_warp_marker forms that worked: [" + RUN.workingForms.join(",") + "]" : ""));
        RUN = null;
        if (QUEUE.length) { startRun(QUEUE.shift()); }
        return;
    }
    var st = RUN.steps[RUN.i++];
    try {
        st.fn();
    } catch (e) {
        check("step '" + st.name + "' threw", false, String(e) + (e && e.stack ? " " + e.stack : ""));
        if (st.fatal) { RUN.i = RUN.steps.length; }
    }
    runner.schedule(st.delay || 0);
}

function startRun(r) {
    if (RUN) { QUEUE.push(r); log("queued " + r.label); return; }
    RUN = r;
    log("=== RUN " + r.label + " (engine " + ENGINE + ")");
    runner.schedule(0);
}

// ---------------------------------------------------------------- messages
function ping() {
    var ok = typeof LiveAPI !== "undefined";
    log("pong engine=" + ENGINE + " LiveAPI=" + (ok ? "yes" : "no"));
    if (!ok) { return; }
    try {
        var app = new LiveAPI("live_app");
        var ver = joinStr(app.call("get_major_version")) + "." + joinStr(app.call("get_minor_version")) + "." + joinStr(app.call("get_bugfix_version"));
        var song = new LiveAPI("live_set");
        log("live_version=" + ver + " tracks=" + song.getcount("tracks") + " tempo=" + joinStr(song.get("tempo")));
    } catch (e) { log("ping LiveAPI error " + e); }
}

// Sent by [live.thisdevice] once the Live API is usable.
function loadready() {
    try { LOGFILE = deviceDir(posixFromMax(this.patcher.filepath)) + "/s2-results.log"; } catch (e) { LOGFILE = null; }
    log("device ready; log file " + LOGFILE);
    ping();
}

function selftest() {
    var dir = deviceDir(posixFromMax(this.patcher.filepath));
    var fx = dir + "/fixtures/";
    log("selftest fixtures dir " + fx);
    insert(fx + "click_120bpm_lead0.25s.wav", 120, 0.25, "S2 120 click", 0x3AD13A);
    insert(fx + "click_93bpm_lead0.5s.wav", 93, 0.5, "S2 93 click", 0xFFB000);
}

function insert(path, bpm, downbeatSec, name, color) {
    path = String(path); bpm = Number(bpm); downbeatSec = Number(downbeatSec);
    name = (name === undefined) ? "S2 test" : String(name);
    color = (color === undefined) ? 0xFF3A3A : Number(color);
    var trackName = name + " (" + ENGINE + ")";
    var clipName = name + " · " + bpm + " BPM";
    var ctx = { song: null, t: -1, before: -1, track: null, clip: null, lengthSec: null, markers: null, form: null };
    var r = { label: trackName, steps: [], i: 0, pass: 0, fail: 0, workingForms: [] };

    function clipApi() { return new LiveAPI("live_set tracks " + ctx.t + " clip_slots 0 clip"); }
    function readMarkers(tag) {
        var raw = ctx.clip.get("warp_markers");
        var list = markerList(parseDictProp(raw));
        log(tag + " warp_markers raw=" + joinStr(raw));
        log(tag + " warp_markers " + fmtMarkers(list));
        return list;
    }
    function step(nm, delay, fn, fatal) { r.steps.push({ name: nm, delay: delay, fn: fn, fatal: !!fatal }); }

    step("create track", 50, function () {
        if (typeof LiveAPI === "undefined") { throw "LiveAPI not available in engine " + ENGINE; }
        ctx.song = new LiveAPI("live_set");
        ctx.before = ctx.song.getcount("tracks");
        ctx.song.call("create_audio_track", -1);
        var after = ctx.song.getcount("tracks");
        ctx.t = after - 1;
        check("track_count +1", after === ctx.before + 1, ctx.before + " -> " + after);
    }, true);

    step("name track + create clip", 150, function () {
        ctx.track = new LiveAPI("live_set tracks " + ctx.t);
        ctx.track.set("name", trackName);
        ctx.track.set("color", color);
        var slot = new LiveAPI("live_set tracks " + ctx.t + " clip_slots 0");
        slot.call("create_audio_clip", path);
        check("slot0 has_clip after create_audio_clip(abs path)", Number(first(slot.get("has_clip"))) === 1, path);
    }, true);

    step("initial clip state", 50, function () {
        ctx.clip = clipApi();
        check("clip object resolved", Number(ctx.clip.id) !== 0, "id=" + ctx.clip.id);
        ctx.clip.set("name", clipName);
        ctx.clip.set("color", color);
        var sl = Number(first(ctx.clip.get("sample_length")));
        var srate = Number(first(ctx.clip.get("sample_rate")));
        log("initial: warping=" + joinStr(ctx.clip.get("warping")) + " warp_mode=" + joinStr(ctx.clip.get("warp_mode")) +
            " looping=" + joinStr(ctx.clip.get("looping")) + " sample_length=" + sl + " sample_rate=" + srate +
            " start_marker=" + joinStr(ctx.clip.get("start_marker")) + " end_marker=" + joinStr(ctx.clip.get("end_marker")) +
            " file_path=" + joinStr(ctx.clip.get("file_path")));
        if (sl > 0 && srate > 0) { ctx.lengthSec = sl / srate; }
        readMarkers("initial");
    }, true);

    // add_warp_marker only works on warped clips; warping setter is deferred.
    step("enable warping", STEP_MS, function () { ctx.clip.set("warping", 1); });
    step("warping enabled?", 50, function () {
        check("warping==1 " + STEP_MS + " ms after set", Number(first(ctx.clip.get("warping"))) === 1);
        readMarkers("after-warp-on");
    });

    // Clear auto/initial markers so ours define the grid.
    function clearSteps(tag) {
        step("clear markers " + tag, 100, function () {
            var list = readMarkers("pre-clear" + tag);
            if (!ctx.lengthSec && list.length) { ctx.lengthSec = list[list.length - 1].sample_time; }
            for (var i = 0; i < list.length; i++) {
                try { ctx.clip.call("remove_warp_marker", list[i].beat_time); } catch (e) { log("remove threw " + e); }
            }
        });
        step("after clear " + tag, 50, function () { readMarkers("post-clear" + tag); });
    }
    clearSteps("1");

    // (b) Probe each add_warp_marker form at beat 1.
    function probe(f) {
        step("probe " + f.id, 100, function () {
            var b = 1.0, s = downbeatSec + 60.0 / bpm;
            try { f.fn(ctx.clip, b, s); } catch (e) { log("form " + f.id + " threw " + e); }
            var list = markerList(parseDictProp(ctx.clip.get("warp_markers")));
            var m = findMarker(list, b, s);
            var stray = m ? null : findMarker(list, b);
            log("RESULT form " + f.id + " " + (m ? "WORKS" : (stray ? "WRONG marker at beat 1 sample_time=" + stray.sample_time : "no marker")) +
                (m ? " readback sample_time=" + m.sample_time : "") + " ; now " + list.length + " markers");
            if (m) {
                r.workingForms.push(f.id);
                if (!ctx.form) { ctx.form = f; }
            }
            if (m || stray) { ctx.clip.call("remove_warp_marker", b); }
        });
    }
    for (var i = 0; i < FORMS.length; i++) { probe(FORMS[i]); }

    // Units: does sample_time accept seconds, or samples?
    step("units probe", 100, function () {
        if (!ctx.form) { log("units probe skipped: no working form"); return; }
        var b = 1.0, sec = downbeatSec + 60.0 / bpm, sr = Number(first(ctx.clip.get("sample_rate"))) || 44100;
        ctx.form.fn(ctx.clip, b, sec * sr); // as samples
        var list = markerList(parseDictProp(ctx.clip.get("warp_markers")));
        var asSamples = findMarker(list, b, sec);
        var any = findMarker(list, b);
        log("RESULT units: sample_time=" + (sec * sr) + " (samples) -> " +
            (asSamples ? "interpreted as samples" : (any ? "marker landed at " + any.sample_time + "s (not samples)" : "rejected (out of range => seconds)")));
        if (any) { ctx.clip.call("remove_warp_marker", b); }
    });

    // (c) Race: warping off, then on + add marker (known-good form) in the SAME tick.
    step("race: warping 0", STEP_MS, function () {
        if (!ctx.form) { log("race test skipped: no working form"); return; }
        ctx.clip.set("warping", 0);
    });
    step("race: warping 1 + immediate add", STEP_MS, function () {
        if (!ctx.form) { return; }
        log("race: warping before set=" + joinStr(ctx.clip.get("warping")));
        ctx.clip.set("warping", 1);
        log("race: warping read immediately after set=" + joinStr(ctx.clip.get("warping")));
        var b = 2.0, s = downbeatSec + 2 * 60.0 / bpm;
        try { ctx.form.fn(ctx.clip, b, s); } catch (e) { log("race add threw " + e); }
        ctx.race = findMarker(markerList(parseDictProp(ctx.clip.get("warp_markers"))), b, s);
        log("race: marker at beat 2 present in same tick=" + (ctx.race ? "yes" : "no"));
    });
    step("race: after delay", 50, function () {
        check("warping==1 after deferred set (" + STEP_MS + " ms)", Number(first(ctx.clip.get("warping"))) === 1);
        if (!ctx.form) { return; }
        var b = 2.0, s = downbeatSec + 2 * 60.0 / bpm;
        var m = findMarker(readMarkers("race-after"), b, s);
        log("RESULT race: add_warp_marker in same tick as warping=1 " + (m ? "LANDED (safe without waiting)" : "LOST (must wait for deferred warping)"));
    });
    clearSteps("2");

    // (a)+(b) Real markers.
    step("place markers", 150, function () {
        if (!ctx.form) { check("a working add_warp_marker form exists", false); return; }
        var len = ctx.lengthSec || 0;
        ctx.markers = computeMarkers(bpm, downbeatSec, len);
        log("placing with form " + ctx.form.id + " lengthSec=" + len + " markers=" + fmtMarkers(ctx.markers));
        for (var i = 0; i < ctx.markers.length; i++) {
            ctx.form.fn(ctx.clip, ctx.markers[i].beat_time, ctx.markers[i].sample_time);
        }
        if (!findMarker(markerList(parseDictProp(ctx.clip.get("warp_markers"))), 0, downbeatSec)) {
            log("beat-0 marker missing after add; retry after remove_warp_marker(0)");
            try { ctx.clip.call("remove_warp_marker", 0); } catch (e) { }
            ctx.form.fn(ctx.clip, 0, downbeatSec);
        }
    });

    step("final readback", 0, function () {
        var song = new LiveAPI("live_set");
        check("final track_count == before+1", song.getcount("tracks") === ctx.before + 1, String(song.getcount("tracks")));
        var tn = joinStr(new LiveAPI("live_set tracks " + ctx.t).get("name"));
        check("track name", tn === trackName, "'" + tn + "'");
        var c = clipApi();
        var cn = joinStr(c.get("name"));
        check("clip name", cn === clipName, "'" + cn + "'");
        log("clip color=" + joinStr(c.get("color")) + " (requested " + color + ", Live snaps to palette) color_index=" + joinStr(c.get("color_index")));
        check("warping == 1", Number(first(c.get("warping"))) === 1);
        var list = readMarkers("final");
        if (ctx.markers) {
            var m0 = findMarker(list, 0, downbeatSec);
            check("marker beat 0 @ downbeat " + downbeatSec + "s (±2ms)", !!m0, fmtMarkers(list));
            var e = ctx.markers[1];
            var m1 = findMarker(list, e.beat_time, e.sample_time);
            check("marker beat " + e.beat_time + " @ " + e.sample_time.toFixed(6) + "s (±2ms)", !!m1);
            if (m0 && m1) {
                var eff = 60.0 * (m1.beat_time - m0.beat_time) / (m1.sample_time - m0.sample_time);
                check("effective BPM within 0.1% of " + bpm, Math.abs(eff - bpm) / bpm < 0.001, eff.toFixed(4));
            }
        }
        log("start_marker=" + joinStr(c.get("start_marker")) + " end_marker=" + joinStr(c.get("end_marker")) +
            " loop_start=" + joinStr(c.get("loop_start")) + " looping=" + joinStr(c.get("looping")));
    });

    startRun(r);
}

function anything() {
    log("unknown message '" + messagename + "' " + arrayfromargs(arguments).join(" "));
}

// Node test harness hook (ignored inside Max).
if (typeof module !== "undefined" && module.exports) {
    module.exports = { computeMarkers: computeMarkers, parseDictProp: parseDictProp, markerList: markerList,
                       findMarker: findMarker, posixFromMax: posixFromMax, insert: insert, ping: ping };
}
