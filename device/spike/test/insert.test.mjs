// node --test device/spike/test/*.test.mjs
// Loads insert.js the way Max does (global script) inside a vm context with a
// fake LiveAPI / Task / Dict / File. The fake LOM is NOT ground truth for Live;
// it only proves the script runs end to end and its checks are wired right.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = fs.readFileSync(path.join(here, "..", "insert.js"), "utf8");

function makeLive({ acceptForm = "json_string", deferWarping = true, sampleRate = 44100, lengthSec = 16.75 } = {}) {
  const tracks = [];
  const pendingDeferred = [];
  const parseMarkerArgs = (args) => {
    if (acceptForm === "json_string" && args.length === 1 && typeof args[0] === "string" && args[0].startsWith("{")) return JSON.parse(args[0]);
    if (acceptForm === "dict" && args[0] === "dictionary") return dicts[args[1]];
    return null; // Live would print "invalid arguments" to the console
  };
  const dicts = {};
  class Clip {
    constructor(p) { this.file_path = p; this.name = ""; this.color = 0; this.warping = 0; this.markers = []; this.sample_rate = sampleRate; this.sample_length = Math.round(lengthSec * sampleRate); }
  }
  function resolve(p) {
    const t = p.split(" ");
    if (p === "live_set") return { kind: "song" };
    if (p === "live_app") return { kind: "app" };
    const ti = Number(t[2]);
    if (t.length === 3) return { kind: "track", obj: tracks[ti] };
    if (t.length === 5) return { kind: "slot", obj: tracks[ti]?.slots[Number(t[4])] };
    if (t.length === 6) return { kind: "clip", obj: tracks[ti]?.slots[Number(t[4])].clip };
    throw new Error("bad path " + p);
  }
  class LiveAPI {
    constructor(a, b) { this.path = typeof a === "string" ? a : b; this.r = resolve(this.path); this.id = this.r.obj === null || (this.r.kind !== "song" && this.r.kind !== "app" && !this.r.obj) ? 0 : 1; }
    getcount(what) { return tracks.length; }
    get(prop) {
      const o = this.r.obj;
      if (this.r.kind === "song") return [120];
      if (prop === "warp_markers") return [JSON.stringify({ warp_markers: o.markers })];
      if (prop === "has_clip") return [o.clip ? 1 : 0];
      if (prop in o) return [o[prop]];
      return [0];
    }
    set(prop, v) {
      const o = this.r.obj;
      if (prop === "warping" && deferWarping) pendingDeferred.push(() => { o.warping = v; if (!v) o.markers = []; });
      else o[prop] = v;
    }
    call(fn, ...args) {
      const o = this.r.obj;
      if (fn === "get_major_version") return [12];
      if (fn === "get_minor_version") return [4];
      if (fn === "get_bugfix_version") return [16];
      if (fn === "create_audio_track") { tracks.push({ name: "", color: 0, slots: [{ clip: null }] }); return; }
      if (fn === "create_audio_clip") { o.clip = new Clip(args[0]); return; }
      if (fn === "remove_warp_marker") { o.markers = o.markers.filter((m) => Math.abs(m.beat_time - args[0]) > 1e-9); return; }
      if (fn === "add_warp_marker") {
        if (!o.warping) return;
        const m = parseMarkerArgs(args);
        if (!m) return;
        if (m.sample_time < 0 || m.sample_time > lengthSec) return; // range check (seconds)
        o.markers = o.markers.filter((x) => x.beat_time !== m.beat_time).concat([{ beat_time: m.beat_time, sample_time: m.sample_time }]).sort((a, b) => a.beat_time - b.beat_time);
        return;
      }
      throw new Error("unknown call " + fn);
    }
  }
  class Task {
    constructor(fn, self) { this.fn = fn; this.self = self; }
    schedule(ms) { setTimeout(() => { pendingDeferred.splice(0).forEach((f) => f()); this.fn.call(this.self); }, 0); }
  }
  let dictN = 0;
  class Dict { constructor() { this.name = "d" + ++dictN; dicts[this.name] = {}; } set(k, v) { dicts[this.name][k] = v; } }
  return { LiveAPI, Task, Dict, tracks };
}

function load(opts) {
  const live = makeLive(opts);
  const lines = [];
  const ctx = {
    jsarguments: ["insert.js", "fake"],
    post: () => {}, outlet: (_i, _a, line) => lines.push(line),
    LiveAPI: live.LiveAPI, Task: live.Task, Dict: live.Dict, File: class {},
    arrayfromargs: (a) => Array.prototype.slice.call(a), messagename: "",
    patcher: { filepath: "Macintosh HD:/x/device/spike/S2Spike.amxd" },
    JSON, Math, Number, String, Error,
  };
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);
  return { ctx, lines, live };
}

const done = (lines, n = 1) => new Promise((res, rej) => {
  const t0 = Date.now();
  const tick = () => (lines.filter((l) => l.includes("SUMMARY")).length >= n ? res() : Date.now() - t0 > 3000 ? rej(new Error(lines.join("\n"))) : setTimeout(tick, 5));
  tick();
});

test("computeMarkers puts downbeat on beat 0 and last whole bar in file", () => {
  const { ctx } = load();
  const m = ctx.computeMarkers(120, 0.25, 16.75); // 8 bars of 2 s after 0.25 s
  assert.equal(m[0].beat_time, 0); assert.equal(m[0].sample_time, 0.25);
  assert.equal(m[1].beat_time, 32); assert.equal(m[1].sample_time, 16.25); // k=8 whole bars
  const m93 = ctx.computeMarkers(93, 0.5, 21.645);
  assert.ok(Math.abs((60 * m93[1].beat_time) / (m93[1].sample_time - 0.5) - 93) < 1e-9);
  assert.ok(m93[1].sample_time <= 21.645);
});

test("parseDictProp handles string, [string], token arrays and garbage", () => {
  const { ctx } = load();
  const j = '{"warp_markers":[{"sample_time":0.25,"beat_time":0.0}]}';
  for (const raw of [j, [j], ["warp_markers", j], j.split(" ")]) {
    assert.equal(ctx.markerList(ctx.parseDictProp(raw)).length, 1);
  }
  assert.equal(ctx.parseDictProp("nope"), null);
  assert.equal(ctx.posixFromMax("Macintosh HD:/Users/a/b.amxd"), "/Users/a/b.amxd");
  assert.equal(ctx.posixFromMax("/Users/a/b.amxd"), "/Users/a/b.amxd");
});

test("insert end to end against fake LOM (json-string form, deferred warping)", async () => {
  const { ctx, lines, live } = load();
  ctx.insert("/abs/click_120bpm_lead0.25s.wav", 120, 0.25, "S2 120 click", 0x3ad13a);
  await done(lines);
  const out = lines.join("\n");
  if (process.env.S2_DUMP) console.log(out);
  assert.match(out, /RESULT form B_json_string WORKS/);
  assert.match(out, /RESULT form A_object no marker/);
  assert.match(out, /RESULT race: add_warp_marker in same tick as warping=1 LOST/);
  assert.match(out, /SUMMARY .* 0 FAIL/, out);
  assert.equal(live.tracks.length, 1);
  assert.equal(live.tracks[0].name, "S2 120 click (fake)");
});

test("dict-name form is detected when that is what Live accepts", async () => {
  const { ctx, lines } = load({ acceptForm: "dict", deferWarping: false, lengthSec: 21.645 });
  ctx.insert("/abs/click_93.wav", 93, 0.5, "S2 93", 0xffb000);
  await done(lines);
  const out = lines.join("\n");
  assert.match(out, /forms that worked: \[D_dict_name\]/);
  assert.match(out, /race: add_warp_marker in same tick as warping=1 LANDED/);
  assert.match(out, /SUMMARY .* 0 FAIL/, out);
});

test("no working form -> loud FAIL, no exception", async () => {
  const { ctx, lines } = load({ acceptForm: "none" });
  ctx.insert("/abs/x.wav", 120, 0.25, "S2 none", 1);
  await done(lines);
  assert.match(lines.join("\n"), /FAIL a working add_warp_marker form exists/);
});

test("selftest queues both fixtures from the device folder", async () => {
  const { ctx, lines, live } = load();
  ctx.selftest.call({ patcher: { filepath: "Macintosh HD:/x/device/spike/S2Spike.amxd" } });
  await done(lines, 2);
  assert.equal(live.tracks.length, 2);
  assert.equal(live.tracks[0].slots[0].clip.file_path, "/x/device/spike/fixtures/click_120bpm_lead0.25s.wav");
});
