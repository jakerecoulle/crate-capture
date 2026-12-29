// crate-capture v2 spike harness (#123): S1, S2, S3, S5 from draft-skeptic.md §4. ES5, loads in Max `v8`.
// Runs in its own device (CrateCaptureSpike.amxd, built by device/tools/spike_patcher.py). Use a NEW EMPTY set
// and never save it.
//
// Inlets:  run | continue | answer 0|1 | fixtures <json {tone3s, tone3min}> | loadready
// Outlet 0 (to spike_node.mjs): fixtures_req | log <line> | report <json> | done <json>
// Outlet 1 (to the prompt box): set <text>
//
// What it mutates: only tracks it created (new audio tracks at the end, their mute/volume/clips), plus the
// transport (play/stop), the metronome and the visible view, which it restores at the end. Playing steps run
// only when the set is empty (no clips, nothing armed) and with the metronome off, so nothing is heard; our
// own tracks are muted with volume 0 before any clip goes on them. The S2 insert is the plain v2 op set
// (track + clip + warping 0 + looping 0), with the transport stopped.

autowatch = 1;
inlets = 1;
outlets = 2;

var VERSION = "spike-1";
var SELF = this;
var FIX = null;           // {tone3s, tone3min}
var R = null;             // the report being built
var STEP = -1;
var WAITING = null;       // {kind:"continue"|"answer", key, fn}
var POLL = null;
var STEPS = [];

function now() { return new Date().getTime(); }
function isArr(v) { return Object.prototype.toString.call(v) === "[object Array]" || (v !== null && typeof v === "object" && typeof v.length === "number" && typeof v !== "string"); }
function joinStr(v) {
    if (isArr(v)) { var p = []; for (var i = 0; i < v.length; i++) { p.push(String(v[i])); } return p.join(" "); }
    return (v === null || v === undefined) ? "" : String(v);
}
function num(v) { return Number(isArr(v) ? v[0] : v); }
function parseIds(raw) {
    var t = joinStr(raw).split(/\s+/), out = [];
    for (var i = 0; i < t.length - 1; i++) { if (t[i] === "id") { out.push(Number(t[i + 1])); i++; } }
    return out;
}
function api(p) { return new LiveAPI(p); }
function song() { return api("live_set"); }
function safe(fn, dflt) { try { return fn(); } catch (e) { return dflt === undefined ? ("ERR " + (e && e.message ? e.message : e)) : dflt; } }
function later(ms, fn) { var t = new Task(fn, SELF); t.schedule(ms); return t; }

function log(s) { post("[spike] " + s + "\n"); outlet(0, "log", s); }
function prompt(s) { outlet(1, "set", s); log("PROMPT " + s); }
function save(final) { outlet(0, final ? "done" : "report", JSON.stringify(R)); }

// ---------------------------------------------------------------- Live reads
function trackIds() { return parseIds(song().get("tracks")); }
function trackIndex(id) { var ids = trackIds(); for (var i = 0; i < ids.length; i++) { if (ids[i] === id) { return i; } } return -1; }
function sig() { var s = song(); return [num(s.get("signature_numerator")), num(s.get("signature_denominator"))]; }
function beatsPerBar() { var g = sig(); return 4 * g[0] / g[1]; }
function barOf(beats) { return Math.floor(beats / beatsPerBar()) + 1; }
function transport() {
    var s = song();
    return {
        is_playing: safe(function () { return num(s.get("is_playing")); }),
        current_song_time: safe(function () { return num(s.get("current_song_time")); }),
        start_time: safe(function () { return num(s.get("start_time")); }),
        record_mode: safe(function () { return num(s.get("record_mode")); }),
        back_to_arranger: safe(function () { return num(s.get("back_to_arranger")); }),
        focused_view: safe(function () { return joinStr(api("live_app view").get("focused_document_view")); }),
        arranger_visible: safe(function () { return num(api("live_app view").call("is_view_visible", "Arranger")); }),
        selected_track_id: safe(function () { var ids = parseIds(api("live_set view").get("selected_track")); return ids.length ? ids[0] : 0; })
    };
}
// Pre-existing tracks: id, name, mute, arrangement clip count, session clip count (R3 readback).
function snapshot(exceptIds) {
    var ids = trackIds(), out = [];
    for (var i = 0; i < ids.length; i++) {
        if (exceptIds && exceptIds.indexOf(ids[i]) >= 0) { continue; }
        var t = api("live_set tracks " + i), n = t.getcount("clip_slots"), sc = 0;
        for (var k = 0; k < n; k++) { if (num(api("live_set tracks " + i + " clip_slots " + k).get("has_clip")) === 1) { sc++; } }
        out.push({ id: ids[i], name: joinStr(t.get("name")), mute: safe(function () { return num(t.get("mute")); }),
            arr: safe(function () { return parseIds(t.get("arrangement_clips")).length; }, -1), session: sc,
            arm: safe(function () { return num(t.get("can_be_armed")) === 1 ? num(t.get("arm")) : 0; }, 0) });
    }
    return out;
}
function infoHas(path, word) { return safe(function () { return String(api(path).info).indexOf(word) >= 0; }, false); }

// ---------------------------------------------------------------- our tracks
var OWN = [];   // ids of tracks this run created
function newTrack(quiet) {
    var before = trackIds();
    song().call("create_audio_track", -1);
    var after = trackIds(), fresh = [];
    for (var i = 0; i < after.length; i++) { if (before.indexOf(after[i]) < 0) { fresh.push(after[i]); } }
    if (fresh.length !== 1) { throw new Error("expected 1 new track, got " + fresh.length); }
    OWN.push(fresh[0]);
    var idx = trackIndex(fresh[0]);
    if (quiet) {
        api("live_set tracks " + idx).set("mute", 1);
        api("live_set tracks " + idx + " mixer_device volume").set("value", 0);
    }
    return { id: fresh[0], index: idx };
}
function clipProps(id) {
    var c = api("id " + id);
    return {
        start_time: safe(function () { return num(c.get("start_time")); }),
        end_time: safe(function () { return num(c.get("end_time")); }),
        length: safe(function () { return num(c.get("length")); }),
        warping: safe(function () { return num(c.get("warping")); }),
        looping: safe(function () { return num(c.get("looping")); }),
        file_path: safe(function () { return joinStr(c.get("file_path")); }),
        name: safe(function () { return joinStr(c.get("name")); })
    };
}

// One insert the v2 way. pos: beats or "playhead". cb(result) once warping/looping are read back.
function insert(label, file, pos, quiet, cb) {
    var res = { label: label, file: file, requested: pos, ok: false };
    try {
        var others = snapshot(OWN);
        res.before = transport();
        var tr = newTrack(quiet);
        res.track_id = tr.id; res.track_index = tr.index;
        var t = api("live_set tracks " + tr.index);
        var beforeClips = parseIds(t.get("arrangement_clips"));
        var beats = pos === "playhead" ? num(song().get("current_song_time")) : pos;
        beats = Math.max(0, Math.min(1576800, beats));
        res.pos_beats = beats;
        var t0 = now();
        var ret = t.call("create_audio_clip", file, beats);
        res.call_ms = now() - t0;
        res.returned = joinStr(ret);
        var retIds = parseIds(ret);
        res.returned_id = retIds.length ? retIds[0] : null;
        var afterClips = parseIds(t.get("arrangement_clips")), fresh = [];
        for (var i = 0; i < afterClips.length; i++) { if (beforeClips.indexOf(afterClips[i]) < 0) { fresh.push(afterClips[i]); } }
        res.diff_ids = fresh;
        if (fresh.length !== 1) { res.error = "arrangement_clips diff found " + fresh.length + " clips"; finishInsert(res, others, cb); return; }
        res.clip_id = fresh[0];
        res.id_matches_diff = res.returned_id === fresh[0];
        res.initial = clipProps(fresh[0]);
        var c = api("id " + fresh[0]);
        var tw = now();
        c.set("warping", 0);
        c.set("looping", 0);
        res.warp_reads = [];
        var tries = 0;
        var poll = function () {
            var w = safe(function () { return num(c.get("warping")); }), l = safe(function () { return num(c.get("looping")); });
            res.warp_reads.push({ ms: now() - tw, warping: w, looping: l });
            if ((w === 0 && l === 0) || ++tries > 10) {
                res.final = clipProps(fresh[0]);
                res.start_exact = Math.abs(res.final.start_time - beats) < 1e-6;
                res.ok = res.start_exact && res.final.warping === 0 && res.final.looping === 0;
                finishInsert(res, others, cb);
                return;
            }
            later(100, poll);
        };
        poll();
    } catch (e) {
        res.error = String(e && e.message ? e.message : e);
        cb(res);
    }
}
function finishInsert(res, others, cb) {
    res.after = transport();
    res.bar = res.pos_beats !== undefined ? barOf(res.pos_beats) : null;
    var now2 = snapshot(OWN);
    res.others_unchanged = JSON.stringify(now2) === JSON.stringify(others);
    if (!res.others_unchanged) { res.others_before = others; res.others_after = now2; }
    res.selected_new_track = res.after && res.after.selected_track_id === res.track_id;
    log(res.label + ": " + (res.ok ? "OK" : "FAIL") + " at " + res.pos_beats + " beats" + (res.error ? " (" + res.error + ")" : "") +
        (res.final ? " warping " + res.final.warping + " looping " + res.final.looping + " start " + res.final.start_time : ""));
    cb(res);
}

// ---------------------------------------------------------------- flow
function waitContinue(text, fn) { prompt(text + "  ->  click Continue."); WAITING = { kind: "continue", fn: fn }; }
function ask(key, text, fn) {
    prompt(text + "  ->  click Yes or No.");
    WAITING = { kind: "answer", key: key, fn: function (v) { R.manual[key] = v === 1 ? "yes" : "no"; save(); fn(); } };
}
function next() {
    STEP++;
    save();
    if (STEP >= STEPS.length) { return; }
    var s = STEPS[STEP];
    log("--- step " + s.name);
    try { s.fn(next); } catch (e) {
        R.errors.push(s.name + ": " + (e && e.message ? e.message : e));
        log("step " + s.name + " threw: " + e);
        next();
    }
}
function playFor(ms, fn) {
    song().call("start_playing");
    later(ms, fn);
}
function stop() { safe(function () { song().call("stop_playing"); return 0; }); }
function skip(name, why) { R.skipped.push(name + ": " + why); log("SKIP " + name + ": " + why); }

STEPS = [
    { name: "env", fn: function (done) {
        var s = song(), app = api("live_app");
        R.env = {
            live: safe(function () { return joinStr(app.call("get_major_version")) + "." + joinStr(app.call("get_minor_version")) + "." + joinStr(app.call("get_bugfix_version")); }),
            tempo: safe(function () { return num(s.get("tempo")); }), sig: safe(function () { return sig(); }),
            metronome: safe(function () { return num(s.get("metronome")); }),
            tracks: trackIds().length, transport: transport(),
            song_has_begin_undo_step: infoHas("live_set", "begin_undo_step"),
            track_has_create_audio_clip: infoHas("live_set tracks 0", "create_audio_clip"),
            fixtures: FIX
        };
        var snap = snapshot([]), clips = 0, armed = 0;
        for (var i = 0; i < snap.length; i++) { clips += Math.max(0, snap[i].arr) + snap[i].session; armed += snap[i].arm; }
        R.env.empty_set = clips === 0 && armed === 0;
        R.env.set_clips = clips; R.env.set_armed = armed;
        R.restore = { metronome: R.env.metronome, view: R.env.transport.focused_view, song_time: R.env.transport.current_song_time };
        if (R.env.transport.is_playing === 1) { stop(); }
        safe(function () { s.set("metronome", 0); return 0; });
        if (!R.env.empty_set) {
            log("set is not empty (" + clips + " clips, " + armed + " armed): every playing step is skipped. Use File > New Live Set.");
        }
        done();
    } },
    { name: "S1a stopped, Arrangement", fn: function (done) {
        safe(function () { api("live_app view").call("show_view", "Arranger"); return 0; });
        insert("S1a stopped arranger", FIX.tone3s, 16, true, function (r) { R.S1.push(r); done(); });
    } },
    { name: "S1b stopped, Session view", fn: function (done) {
        safe(function () { api("live_app view").call("show_view", "Session"); return 0; });
        var go = function () {
            insert("S1b stopped session", FIX.tone3s, 32, true, function (r) {
                R.S1.push(r);
                safe(function () { api("live_app view").call("show_view", "Arranger"); return 0; });
                done();
            });
        };
        later(300, function () {
            if (transport().focused_view === "Session") { go(); return; }
            waitContinue("S1b: Live did not switch by itself. Click into Live and press Tab so the Session view shows.", go);
        });
    } },
    { name: "S7 non-ASCII file name (review B1)", fn: function (done) {
        if (!FIX.toneUnicode) { skip("S7", "no non-ASCII fixture"); done(); return; }
        insert("S7 non-ASCII path", FIX.toneUnicode, 40, true, function (r) {
            var got = r.final ? r.final.file_path : null, want = FIX.toneUnicode;
            r.path_sent = want; r.path_live = got;
            r.path_equal = got === want;
            r.path_equal_nfc = got !== null && typeof got.normalize === "function" ? got.normalize("NFC") === want.normalize("NFC") : null;
            r.path_is_nfd = got !== null && typeof got.normalize === "function" ? got === got.normalize("NFD") && got !== got.normalize("NFC") : null;
            R.S7 = r;
            done();
        });
    } },
    { name: "S6 R3 snapshot + path scan timing (review M1)", fn: function (done) {
        var ids = trackIds(), t0 = now(), clips = 0, k, i;
        for (i = 0; i < ids.length; i++) {
            try { clips += parseIds(api("live_set tracks " + i).get("arrangement_clips")).length; } catch (e) { /* group/return */ }
        }
        var snapMs = now() - t0;
        var t1 = now(), scanned = 0;
        for (i = ids.length - 1; i >= 0; i--) {
            var cs = [];
            try { cs = parseIds(api("live_set tracks " + i).get("arrangement_clips")); } catch (e2) { cs = []; }
            for (k = 0; k < cs.length; k++) { safe(function () { return joinStr(api("id " + cs[k]).get("file_path")); }); scanned++; }
        }
        R.S6 = { tracks: ids.length, arrangement_clips: clips, snapshot_ms: snapMs, path_scan_ms: now() - t1, scanned: scanned,
            note: "v2 lom.js: one get per track for the snapshot (twice per insert) + one get per arrangement clip for the scan" };
        log("S6 " + JSON.stringify(R.S6));
        done();
    } },
    { name: "S1c playing + S5b drift", fn: function (done) {
        if (!R.env.empty_set) { skip("S1c/S5b", "set not empty"); done(); return; }
        playFor(1000, function () {
            var t = num(song().get("current_song_time"));
            insert("S1c playing", FIX.tone3s, Math.ceil(t) + 16, true, function (r) {
                R.S1.push(r);
                // S5b: the Record-time beat (K1). Read at "Record", insert 3 s later at that beat.
                var t0 = num(song().get("current_song_time")), at = now();
                later(3000, function () {
                    insert("S5b record-time beat", FIX.tone3s, t0, true, function (r2) {
                        r2.record_beat = t0; r2.waited_ms = now() - at;
                        r2.playhead_at_insert = r2.before ? r2.before.current_song_time : null;
                        r2.drift_beats = r2.final ? r2.final.start_time - t0 : null;
                        R.S5.push(r2);
                        stop();
                        done();
                    });
                });
            });
        });
    } },
    { name: "S1d Back to Arrangement lit", fn: function (done) {
        if (!R.env.empty_set) { skip("S1d", "set not empty"); done(); return; }
        var a;
        try {
            a = newTrack(true);
            var slot = api("live_set tracks " + a.index + " clip_slots 0");
            slot.call("create_audio_clip", FIX.tone3s);
        } catch (e) { skip("S1d", "could not make the session clip: " + e); done(); return; }
        playFor(800, function () {
            api("live_set tracks " + trackIndex(a.id) + " clip_slots 0").call("fire");
            later(800, function () {
                var lit = num(song().get("back_to_arranger"));
                var t = num(song().get("current_song_time"));
                insert("S1d back_to_arranger=" + lit, FIX.tone3s, Math.ceil(t) + 8, true, function (r) {
                    r.back_to_arranger_before = lit;
                    R.S1.push(r);
                    safe(function () { api("live_set tracks " + trackIndex(a.id) + " clip_slots 0").call("stop"); return 0; });
                    stop();
                    safe(function () { song().set("back_to_arranger", 0); return 0; });
                    done();
                });
            });
        });
    } },
    { name: "S3 focus + CPU (3-min 48 k file)", fn: function (done) {
        waitContinue("S3: click Continue, then within 5 s click on Chrome so it is in front, and leave it there. Watch: does Live jump to the front? Does Live's CPU meter go red or the dropout light flash?", function () {
            later(5000, function () {
                var go = function () {
                    var t = num(song().get("current_song_time"));
                    insert("S3 3-min 48k" + (R.env.empty_set ? " playing" : " stopped"), FIX.tone3min, Math.ceil(t) + 8, true, function (r) {
                        R.S3.push(r);
                        later(R.env.empty_set ? 4000 : 0, function () {
                            stop();
                            ask("s3_live_came_to_front", "S3: did Live come to the front over Chrome?", function () {
                                ask("s3_dropout_or_cpu_red", "S3: any audio dropout, or the CPU meter in red?", function () {
                                    ask("s3_view_scrolled_to_new_track", "S3: did the Arrangement scroll to (or select) the new track?", done);
                                });
                            });
                        });
                    });
                };
                if (R.env.empty_set) { playFor(1000, go); } else { go(); }
            });
        });
    } },
    { name: "S5a playhead after a click (stopped)", fn: function (done) {
        stop();
        waitContinue("S5a: in Live's Arrangement, click once in the empty track area at bar 17 (do NOT press Play).", function () {
            var before = transport();
            insert("S5a stopped playhead", FIX.tone3s, "playhead", true, function (r) {
                r.clicked_state = before;
                r.expected_beats = 16 * beatsPerBar();
                r.within_1_beat = r.final ? Math.abs(r.final.start_time - r.expected_beats) <= 1 : false;
                R.S5.push(r);
                if (!R.env.empty_set) { done(); return; }
                waitContinue("S5c: press Space (Play), wait about 2 s, press Space again (Stop).", function () {
                    R.S5.push({ label: "S5c after play/stop", state: transport() });
                    save();
                    done();
                });
            });
        });
    } },
    { name: "S2 undo count", fn: function (done) { undoRun("S2 plain insert", false, done); } },
    { name: "S2b undo with begin_undo_step", fn: function (done) {
        if (!R.env.song_has_begin_undo_step) { skip("S2b", "Song.begin_undo_step not listed in info"); done(); return; }
        undoRun("S2b wrapped in begin/end_undo_step", true, done);
    } },
    { name: "restore", fn: function (done) {
        stop();
        safe(function () { song().set("metronome", R.restore.metronome); return 0; });
        safe(function () { api("live_app view").call("show_view", R.restore.view === "Session" ? "Session" : "Arranger"); return 0; });
        R.finished_at = new Date().toISOString();
        R.summary = summarize();
        prompt("DONE. Report saved: ~/Library/Application Support/CrateCapture/spike-report.md . Close this set WITHOUT saving.");
        outlet(0, "done", JSON.stringify(R));
        done();
    } }
];

// S2: one plain insert (stopped, not muted: no clip plays while stopped), then watch Live while the user
// presses Cmd+Z. Every change in our track's state is one visible undo step.
function undoRun(label, wrapped, done) {
    stop();
    var s = song();
    if (wrapped) { s.call("begin_undo_step"); }
    insert(label, FIX.tone3s, 64, false, function (r) {
        if (wrapped) { safe(function () { s.call("end_undo_step"); return 0; }); }
        var u = { label: label, insert: r, transitions: [], finished: false };
        R.S2.push(u);
        if (!r.clip_id) { log(label + ": no clip, skipping the undo count"); done(); return; }
        var sigOf = function () {
            var idx = trackIndex(r.track_id);
            if (idx < 0) { return "track gone"; }
            var ids = parseIds(api("live_set tracks " + idx).get("arrangement_clips"));
            if (ids.indexOf(r.clip_id) < 0) { return "track, no clip"; }
            var c = api("id " + r.clip_id);
            return "clip warping=" + num(c.get("warping")) + " looping=" + num(c.get("looping"));
        };
        var last = sigOf(), t0 = now();
        u.start_state = last;
        prompt(label + ": click into Live, then press Cmd+Z ONCE at a time (wait 1 s between presses). Count your presses. I stop you when our track is gone. Steps seen: 0");
        var tick = function () {
            if (u.finished) { return; }
            var cur = sigOf();
            if (cur !== last) {
                u.transitions.push({ ms: now() - t0, state: cur });
                last = cur;
                prompt(label + ": steps seen " + u.transitions.length + " (now: " + cur + ")" + (cur === "track gone" ? "  STOP pressing Cmd+Z. Click Continue." : "  keep pressing Cmd+Z"));
                save();
            }
            if (cur === "track gone" || now() - t0 > 180000) {
                u.finished = true; u.timed_out = cur !== "track gone";
                WAITING = { kind: "continue", fn: function () {
                    ask(label === "S2 plain insert" ? "s2_presses_match_steps" : "s2b_presses_match_steps",
                        "Did you press Cmd+Z exactly " + u.transitions.length + " times?", done);
                } };
                if (u.timed_out) { prompt(label + ": no change for 3 min, giving up. Click Continue."); }
                return;
            }
            POLL = later(100, tick);
        };
        // Continue during the count = "I pressed and nothing changed": stop counting.
        WAITING = { kind: "continue", fn: function () { u.finished = true; u.stopped_by_user = true;
            ask(label === "S2 plain insert" ? "s2_presses_match_steps" : "s2b_presses_match_steps",
                "Steps seen " + u.transitions.length + ". Did you press Cmd+Z exactly that many times?", done); } };
        tick();
    });
}

function pass(rs, pred) { if (!rs.length) { return "not run"; } for (var i = 0; i < rs.length; i++) { if (!pred(rs[i])) { return "FAIL"; } } return "PASS"; }
function summarize() {
    var out = {};
    out.S1 = pass(R.S1, function (r) { return r.ok; });
    out.S1_id_nonzero = pass(R.S1, function (r) { return r.returned_id > 0; });
    out.S1_auto_warped = R.S1.length ? R.S1.map(function (r) { return r.initial ? r.initial.warping : null; }) : [];
    out.S1_others_unchanged = pass(R.S1, function (r) { return r.others_unchanged; });
    var s2 = R.S2.length ? R.S2[0] : null;
    out.S2_steps = s2 ? s2.transitions.length : null;
    out.S2b_steps = R.S2.length > 1 ? R.S2[1].transitions.length : null;
    var s5a = null, s5b = null;
    for (var i = 0; i < R.S5.length; i++) { if (R.S5[i].label === "S5a stopped playhead") { s5a = R.S5[i]; } if (R.S5[i].label === "S5b record-time beat") { s5b = R.S5[i]; } }
    out.S5a = s5a ? (s5a.within_1_beat ? "PASS" : "FAIL") : "not run";
    out.S5b = s5b ? (s5b.drift_beats !== null && Math.abs(s5b.drift_beats) <= 1 ? "PASS" : "FAIL") : "not run";
    out.S3_insert_ms = R.S3.length ? R.S3[0].call_ms : null;
    out.S6_snapshot_ms = R.S6 ? R.S6.snapshot_ms : null;
    out.S6_path_scan_ms = R.S6 ? R.S6.path_scan_ms : null;
    out.S7_path_equal = R.S7 ? R.S7.path_equal : null;
    out.S7_path_equal_nfc = R.S7 ? R.S7.path_equal_nfc : null;
    return out;
}

// ---------------------------------------------------------------- messages
function run() {
    if (STEP >= 0 && STEP < STEPS.length) { log("already running (step " + STEPS[STEP].name + ")"); return; }
    if (!FIX) { prompt("Waiting for the test WAVs from Node... click Run again in a few seconds."); outlet(0, "fixtures_req"); return; }
    if (typeof LiveAPI === "undefined") { prompt("LiveAPI is not available here."); return; }
    OWN = [];
    R = { version: VERSION, started_at: new Date().toISOString(), env: null, S1: [], S2: [], S3: [], S5: [], manual: {}, skipped: [], errors: [] };
    STEP = -1;
    prompt("Running... do not touch Live until a prompt asks you to.");
    next();
}
// `continue` is a JS keyword, so the patcher sends "cont"; the button label still says Continue.
function cont() {
    if (!WAITING || WAITING.kind !== "continue") { log("continue: nothing is waiting"); return; }
    var w = WAITING; WAITING = null; w.fn();
}
function answer(v) {
    if (!WAITING || WAITING.kind !== "answer") { log("answer: no question is open"); return; }
    var w = WAITING; WAITING = null; w.fn(Number(v));
}
function fixtures(json) {
    try { FIX = JSON.parse(String(json)); log("fixtures " + FIX.tone3s + " , " + FIX.tone3min); prompt("Ready. New EMPTY set, never saved. Click Run spikes."); }
    catch (e) { log("bad fixtures message: " + e); }
}
function loadready() { outlet(0, "fixtures_req"); prompt("Starting... (Node is writing the test WAVs)"); }
function anything() { log("unknown message " + messagename); }

if (typeof module !== "undefined" && module.exports) {
    module.exports = { summarize: summarize };
}
