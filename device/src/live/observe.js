// crate-capture selection observer + Node supervisor (F14). Spec §5 Panel, F8 ruling A16.
//
// ES5 only (same rule as lom.js): loads as [v8 observe.js]. It never changes Live: it only reads.
//
// Inlet messages:
//   loadready                 start observing live_set view detail_clip (from live.thisdevice)
//   refresh                   report the current selection again
//   node_running <0|1>        node.script dumpout "running" state
//   node_status <s>           the brain's status outlet (ok | observer | service down | error | stopped | starting)
//   restart_click             the user clicked "Node stopped - click to restart"
//   tick                      supervisor clock (a [metro 1000] in the patcher)
// Outlet 0:
//   selection <json>          {kind:"none"} | {kind:"midi", clip_id, name} | {kind:"audio", clip_id, name, file_path,
//                             warping, start_marker, end_marker, looping, warp_markers, sample_length, sample_rate}
//   node_cmd script start     restart Node for Max
//   sup_state <text>          supervisor state for the panel
//   /obs/log <line>
//
// Live facts (to confirm in the F14 fixture set, rows L15-L19): start_marker / end_marker are in beats for a
// warped clip and in seconds for an unwarped one; warp_markers reads like lom.js reads it.

autowatch = 1;
inlets = 1;
outlets = 1;

var SELF = this;
var OBS = null;
var PENDING = false;

function isArr(v) {
    return Object.prototype.toString.call(v) === "[object Array]" ||
        (v !== null && typeof v === "object" && typeof v.length === "number" && typeof v !== "string");
}
function first(v) { return isArr(v) ? v[0] : v; }
function joinStr(v) {
    if (isArr(v)) { var p = []; for (var i = 0; i < v.length; i++) { p.push(String(v[i])); } return p.join(" "); }
    return (v === null || v === undefined) ? "" : String(v);
}
function num(v) { var n = Number(first(v)); return isFinite(n) ? n : null; }
function parseDictProp(raw) {
    if (raw === null || raw === undefined) { return null; }
    if (typeof raw === "object" && !isArr(raw)) { return raw; }
    var s = String(joinStr(raw)), a = s.indexOf("{"), b = s.lastIndexOf("}");
    if (a < 0 || b < a) { return null; }
    try { return JSON.parse(s.substring(a, b + 1)); } catch (e) { return null; }
}
function log(s) { post("[observe] " + s + "\n"); outlet(0, "/obs/log", s); }
function now() { return new Date().getTime(); }

// ---------------------------------------------------------------- selection
function safeGet(o, prop) { try { return o.get(prop); } catch (e) { return null; } }

// Read the detail clip. Pure with respect to Live state: get() calls only.
function describeSelection(LiveAPIClass) {
    var c = new LiveAPIClass("live_set view detail_clip");
    var id = Number(c.id);
    if (!id) { return { kind: "none" }; }
    var name = joinStr(safeGet(c, "name"));
    if (num(safeGet(c, "is_audio_clip")) !== 1) { return { kind: "midi", clip_id: id, name: name }; }
    var wm = parseDictProp(safeGet(c, "warp_markers"));
    var markers = [];
    var list = wm && isArr(wm.warp_markers) ? wm.warp_markers : [];
    for (var i = 0; i < list.length; i++) {
        markers.push({ beat_time: Number(list[i].beat_time), sample_time: Number(list[i].sample_time) });
    }
    var fp = joinStr(safeGet(c, "file_path"));
    return {
        kind: "audio", clip_id: id, name: name, file_path: fp.length ? fp : null,
        warping: num(safeGet(c, "warping")), looping: num(safeGet(c, "looping")),
        start_marker: num(safeGet(c, "start_marker")), end_marker: num(safeGet(c, "end_marker")),
        sample_length: num(safeGet(c, "sample_length")), sample_rate: num(safeGet(c, "sample_rate")),
        warp_markers: markers
    };
}

function report() {
    PENDING = false;
    var d;
    try { d = describeSelection(LiveAPI); } catch (e) { d = { kind: "error", message: String(e && e.message ? e.message : e) }; }
    outlet(0, "selection", JSON.stringify(d));
}

// Observer callbacks must not do work inline: defer to a Task (same rule as lom.js).
function onChange(args) {
    if (PENDING) { return; }
    PENDING = true;
    var t = new Task(report, SELF);
    t.schedule(0);
}

function loadready() {
    try {
        OBS = new LiveAPI(onChange, "live_set view");
        OBS.property = "detail_clip";
        log("observing live_set view detail_clip");
    } catch (e) { log("cannot observe: " + e); }
    onChange();
}
function refresh() { onChange(); }

// ---------------------------------------------------------------- Node supervisor (F8 A16)
// Restart with backoff, at most MAX_TRIES per WINDOW_MS, then wait for a click. Pure: clock passed in.
var BACKOFF_MS = [1000, 2000, 5000, 10000, 30000];
var MAX_TRIES = 5;
var WINDOW_MS = 300000;

function Supervisor(clock) {
    this.clock = clock;
    this.starts = [];        // times of automatic restarts
    this.dueAt = null;       // when the next automatic start is due
    this.state = "starting";
    this.running = false;
}
Supervisor.prototype.recent = function () {
    var t = this.clock(), out = [];
    for (var i = 0; i < this.starts.length; i++) { if (t - this.starts[i] < WINDOW_MS) { out.push(this.starts[i]); } }
    this.starts = out;
    return out.length;
};
// Node stopped (exit 1, crash, or "stopped" status). Returns the state text.
Supervisor.prototype.onStopped = function () {
    this.running = false;
    if (this.dueAt !== null) { return this.state; }
    var n = this.recent();
    if (n >= MAX_TRIES) {
        this.state = "Node stopped - click to restart";
        return this.state;
    }
    this.dueAt = this.clock() + BACKOFF_MS[Math.min(n, BACKOFF_MS.length - 1)];
    this.state = "Node stopped - restarting (" + (n + 1) + "/" + MAX_TRIES + ")";
    return this.state;
};
Supervisor.prototype.onRunning = function () {
    this.running = true;
    this.dueAt = null;
    this.state = "running";
    return this.state;
};
// Returns true when a start must be sent now.
Supervisor.prototype.tick = function () {
    if (this.dueAt === null || this.clock() < this.dueAt) { return false; }
    this.dueAt = null;
    this.starts.push(this.clock());
    this.state = "Node restarting";
    return true;
};
Supervisor.prototype.click = function () {
    this.starts = [];
    this.dueAt = null;
    this.state = "Node restarting (manual)";
    return true;
};

var SUP = new Supervisor(now);
function supOut() { outlet(0, "sup_state", SUP.state); }
function startNode() { outlet(0, "node_cmd", "script", "start"); }

function node_running(v) {
    if (Number(v) === 1) { SUP.onRunning(); } else { SUP.onStopped(); }
    supOut();
}
function node_status(s) {
    var st = joinStr(arguments.length > 1 ? Array.prototype.slice.call(arguments) : s);
    if (st === "stopped") { SUP.onStopped(); supOut(); }
    else if (!SUP.running) { SUP.onRunning(); supOut(); }
}
function tick() { if (SUP.tick()) { log("restarting Node for Max"); startNode(); supOut(); } }
function restart_click() { SUP.click(); startNode(); supOut(); }

function anything() { log("unknown message '" + messagename + "'"); }

// Node test hook (ignored inside Max).
if (typeof module !== "undefined" && module.exports) {
    module.exports = { describeSelection: describeSelection, Supervisor: Supervisor, BACKOFF_MS: BACKOFF_MS,
        MAX_TRIES: MAX_TRIES, WINDOW_MS: WINDOW_MS };
}
