// node --test device/test/node/   IDs refer to .team/features/F8/test-plan.md.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { planInsert, validateInsert, validateRequest, sanitizeName, LEVEL_RGB, COLOR_INDEX, NAME_MAX } from "../../src/node/plan.mjs";
import { goldenSources, goldenPath, planFor, EXAMPLES } from "./update_goldens.mjs";
import { FakeLive, loadLom, LOM_PATH } from "../lom/fake_lom.mjs";
import { insertPayload } from "./harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const EXAMPLE = read(path.join(EXAMPLES, "event.capture-insert.json"));
const clone = (o) => JSON.parse(JSON.stringify(o));
function ev(patch = {}, top = {}) {
  const e = clone(EXAMPLE);
  Object.assign(e.payload, patch);
  return Object.assign(e, top);
}
const code = (e) => { const r = planInsert(e); assert.equal(r.ok, false, "expected a rejection"); return r.error.code; };

// ------------------------------------------------------------------ O. golden op lists
test("O01 every valid example event (and the synthetic ones) plans to its checked-in golden", () => {
  const srcs = goldenSources();
  assert.ok(srcs.some((s) => s.includes("contracts/examples/valid")), "reads contracts/examples");
  assert.ok(srcs.length >= 5);
  for (const src of srcs) {
    const got = planFor(read(src));
    assert.deepEqual(got, read(goldenPath(src)), path.basename(src));
  }
});

test("O01b green golden equals F2's Live-proven SELFTEST op list for the same clip (manifest fixture 0)", () => {
  const manifest = read(path.resolve(here, "../../fixtures/manifest.json"));
  const fx = manifest.fixtures[0];
  const e = read(path.join(here, "events/event.green-audit.json"));
  const ops = planFor(e).ops.map((op) => op.map((a) => (a === e.payload.clip_path ? `$FIXTURES/${fx.file}` : a)));
  assert.deepEqual(ops, fx.request.ops);
});

test("O01c every golden passes lom.js's own validate() and inserts on FakeLom", () => {
  for (const src of goldenSources()) {
    const e = read(src);
    const req = planFor(e);
    if (!req) continue;
    const fake = new FakeLive({ files: { [e.payload.clip_path]: { lengthSec: e.payload.clip_len_s } } });
    const lom = loadLom(fake);
    assert.equal(lom.ctx.validate(req), null, path.basename(src));
    lom.send("exec", JSON.stringify(req));
    assert.equal(lom.results[0].status, "inserted", `${path.basename(src)}: ${JSON.stringify(lom.results[0].error)}`);
  }
});

test("O02 plan is pure: 100 runs give identical output and the event is not mutated", () => {
  const e = ev();
  const before = JSON.stringify(e);
  const first = JSON.stringify(planInsert(e));
  for (let i = 0; i < 100; i++) assert.equal(JSON.stringify(planInsert(e)), first);
  assert.equal(JSON.stringify(e), before);
});

test("O03/O04/O05/O06 markers verbatim, warping before markers, no clear_warp_markers (T14), names byte-exact", () => {
  const { request } = planInsert(EXAMPLE);
  const names = request.ops.map((o) => o[0]);
  assert.ok(!names.includes("clear_warp_markers"));
  assert.ok(names.indexOf("set_warping") < names.indexOf("remove_existing_warp_markers"));
  assert.ok(names.indexOf("remove_existing_warp_markers") < names.indexOf("add_warp_marker"));
  const adds = request.ops.filter((o) => o[0] === "add_warp_marker").map((o) => ({ beat_time: o[2], sample_time: o[3] }));
  assert.deepEqual(adds, EXAMPLE.payload.warp.markers);
  assert.deepEqual(request.ops.find((o) => o[0] === "set_clip_name")[2], "174 BPM? (87) · C maj");
  assert.deepEqual(request.ops.find((o) => o[0] === "set_track_name")[2], "Artist B – Song B");
});

test("O07/L01/L02 readback expects the level; colour index table equals lom.js COLOR_INDEX (F2 SELFTEST 19/59/14), distinct", () => {
  const src = fs.readFileSync(LOM_PATH, "utf8");
  const m = src.match(/var COLOR_INDEX = (\{[^}]*\})/);
  const lomIdx = Function(`return ${m[1]}`)();
  assert.deepEqual({ ...COLOR_INDEX }, lomIdx);
  assert.equal(new Set(Object.values(COLOR_INDEX)).size, 3);
  for (const level of ["green", "yellow", "red"]) {
    const e = ev(insertPayload({ clip_path: EXAMPLE.payload.clip_path, clip_len_s: 16.75, level }));
    const { request } = planInsert(e);
    assert.deepEqual(request.ops.at(-1), ["readback", { level }]);
    assert.equal(request.ops.find((o) => o[0] === "set_clip_color")[2], LEVEL_RGB[level]);
  }
});

test("O08/G04/G07 refs only to $track/$clip created in the same plan; track at -1 (no index), slot 0", () => {
  const { request } = planInsert(EXAMPLE);
  const refs = request.ops.flat().filter((a) => typeof a === "string" && a.startsWith("$"));
  assert.ok(refs.every((r) => r === "$track" || r === "$clip"));
  assert.deepEqual(request.ops[1], ["create_audio_track"]);
  assert.equal(request.ops[3][2], 0);
  const a = planInsert(ev({}, { seq: 40 })).request, b = planInsert(ev({}, { seq: 41 })).request;
  assert.notEqual(a.id, b.id);
});

test("O09 DRIFT_SEVERE 300 markers plans and runs on FakeLom", () => {
  const len = 150.5;
  const ms = Array.from({ length: 300 }, (_, j) => ({ beat_time: j, sample_time: 0.5 * j }));
  ms.push({ beat_time: 301, sample_time: len });
  const p = insertPayload({ clip_path: "/lib/x/clip.wav", clip_len_s: len, level: "red", clip_name: "120 BPM? · C maj !",
    reasons: ["DRIFT_SEVERE"], warp: { mode: "markers", clip_mode: "region", markers: ms } });
  const r = planInsert(ev(p));
  assert.ok(r.ok, JSON.stringify(r.error));
  const fake = new FakeLive({ files: { "/lib/x/clip.wav": { lengthSec: len } } });
  const lom = loadLom(fake);
  lom.send("exec", JSON.stringify(r.request));
  assert.equal(lom.results[0].status, "inserted", JSON.stringify(lom.results[0].error));
});

test("O10/M08 unknown payload fields and __proto__ keys are ignored", () => {
  const e = JSON.parse(JSON.stringify(EXAMPLE).replace('"payload":{', '"payload":{"__proto__":{"level":"green"},"future":1,'));
  const r = planInsert(e);
  assert.ok(r.ok);
  assert.deepEqual(r.request, planInsert(EXAMPLE).request);
});

test("O11/M07 missing required payload fields -> INVALID_EVENT, never defaults", () => {
  for (const k of ["clip_path", "clip_name", "track_name", "level", "color_rgb", "warp", "clip_len_s", "reasons", "calibrating", "audit", "result_ref"]) {
    const e = clone(EXAMPLE); delete e.payload[k];
    assert.equal(code(e), "INVALID_EVENT", k);
  }
});

test("M07 every invalid capture.insert example in contracts/examples/invalid is rejected", () => {
  const dir = path.resolve(EXAMPLES, "../invalid");
  const files = fs.readdirSync(dir).filter((f) => /^event\.insert-/.test(f));
  assert.ok(files.length >= 3);
  for (const f of files) {
    const e = read(path.join(dir, f));
    if (!("stale" in e)) continue;   // insert-no-stale: valid to plan; the brain inboxes it (A7, tested in brain tests)
    assert.equal(planInsert(e).ok, false, f);
  }
});

// ------------------------------------------------------------------ W. warp validation
test("W01 fewer than 2 markers", () => {
  assert.equal(code(ev({ warp: { mode: "markers", markers: [{ beat_time: 0, sample_time: 0.412 }] } })), "INVALID_EVENT");
  assert.equal(code(ev({ warp: { mode: "markers", markers: [] } })), "INVALID_EVENT");
  assert.equal(code(ev({ warp: { mode: "markers" } })), "INVALID_EVENT");
});
test("W02 non-monotonic markers", () => {
  const w = (a, b) => ev({ warp: { mode: "markers", markers: [a, { beat_time: 32, sample_time: 10 }, b] } });
  assert.equal(code(w({ beat_time: 0, sample_time: 0.4 }, { beat_time: 30, sample_time: 22.48 })), "INVALID_EVENT");
  assert.equal(code(w({ beat_time: 0, sample_time: 11 }, { beat_time: 64, sample_time: 22.48 })), "INVALID_EVENT");
});
test("W03/A1 last marker must equal clip_len_s within 2 ms", () => {
  const mk = (s) => ev({ warp: { mode: "markers", markers: [{ beat_time: 0, sample_time: 0.412 }, { beat_time: 64, sample_time: s }] } });
  assert.ok(planInsert(mk(22.4785)).ok, "1.5 ms short passes");
  assert.ok(planInsert(mk(22.4815)).ok, "1.5 ms past passes");
  assert.equal(code(mk(22.477)), "WARP_PLAN_INVALID");
  assert.equal(code(mk(20.0)), "WARP_PLAN_INVALID");
  assert.equal(code(ev({ clip_len_s: 30 })), "WARP_PLAN_INVALID");
});
test("W04 negative, beyond the end, NaN/Infinity/strings", () => {
  const bad = [[{ beat_time: 0, sample_time: -0.1 }, { beat_time: 64, sample_time: 22.48 }],
    [{ beat_time: 0, sample_time: 0.4 }, { beat_time: 64, sample_time: 25 }],
    [{ beat_time: 0, sample_time: "0.4" }, { beat_time: 64, sample_time: 22.48 }],
    [{ beat_time: null, sample_time: 0.4 }, { beat_time: 64, sample_time: 22.48 }]];
  for (const markers of bad) assert.equal(code(ev({ warp: { mode: "markers", markers } })), "INVALID_EVENT", JSON.stringify(markers));
  const inf = ev(); inf.payload.warp.markers[0].sample_time = Infinity;
  assert.equal(code(inf), "INVALID_EVENT");
  assert.equal(code(ev({ clip_len_s: 0 })), "INVALID_EVENT");
  assert.equal(code(ev({ clip_len_s: -1 })), "INVALID_EVENT");
});
test("W05/A2 warp none: no set_warping, no marker ops", () => {
  const p = insertPayload({ clip_path: "/lib/r/clip.wav", level: "red" });
  const { request } = planInsert(ev(p));
  const names = request.ops.map((o) => o[0]);
  for (const n of ["set_warping", "remove_existing_warp_markers", "add_warp_marker"]) assert.ok(!names.includes(n), n);
  assert.deepEqual(names, ["find_clip_by_path", "create_audio_track", "set_track_name", "create_audio_clip", "set_track_color", "set_clip_region", "set_clip_color", "set_clip_name", "readback"]);
  assert.deepEqual(request.ops.find((o) => o[0] === "set_clip_region")[2], { looping: 0 });   // M1: never looped
});
test("W06 warp none with level green is rejected; W07 unknown warp.mode rejected", () => {
  const p = insertPayload({ clip_path: "/lib/r/clip.wav", level: "green", warp: { mode: "none" } });
  assert.equal(code(ev(p)), "INVALID_EVENT");
  assert.equal(code(ev({ warp: { mode: "auto", markers: EXAMPLE.payload.warp.markers } })), "INVALID_EVENT");
  assert.equal(code(ev({ warp: { mode: "none", markers: EXAMPLE.payload.warp.markers } })), "INVALID_EVENT");
});
test("W08 red stub: red colour, ?? name with !, warping untouched", () => {
  const { request } = planInsert(read(path.join(here, "events/event.red-stub.json")));
  assert.equal(request.ops.find((o) => o[0] === "set_clip_color")[2], 0xff3636);
  assert.equal(request.ops.find((o) => o[0] === "set_clip_name")[2], "?? BPM · ?? key !");
});
test("W09 clip_mode aligned accepted, markers used as given", () => {
  const e = ev(); e.payload.warp.clip_mode = "aligned";
  assert.ok(planInsert(e).ok);
});
test("W10 two markers closer than 1 ms rejected", () => {
  const markers = [{ beat_time: 0, sample_time: 0.412 }, { beat_time: 0.001, sample_time: 0.4125 }, { beat_time: 64, sample_time: 22.48 }];
  assert.equal(code(ev({ warp: { mode: "markers", markers } })), "INVALID_EVENT");
});

// ------------------------------------------------------------------ L. level / colour / name
test("L03 level absent/null/GREEN/orange/1/[] never defaults to green", () => {
  for (const level of [undefined, null, "GREEN", "orange", 1, []]) assert.equal(code(ev({ level })), "INVALID_EVENT", String(level));
});
test("L04/A3 colour must be the level's colour", () => {
  assert.equal(code(ev({ color_rgb: LEVEL_RGB.green })), "COLOR_MISMATCH");
  assert.equal(code(ev({ level: "red", reasons: ["X_Y"], clip_name: "a ? !", color_rgb: LEVEL_RGB.yellow })), "COLOR_MISMATCH");
  assert.equal(code(ev({ color_rgb: 0x1000000 })), "INVALID_EVENT");
});
test("L09/A4 yellow/red names need ? or !; green names must have neither", () => {
  assert.equal(code(ev({ clip_name: "174 BPM · C maj" })), "NAME_FLAG_MISMATCH");
  const g = insertPayload({ clip_path: "/lib/g/clip.wav", level: "green", clip_name: "120 BPM? · C maj" });
  assert.equal(code(ev(g)), "NAME_FLAG_MISMATCH");
  assert.ok(planInsert(ev({ clip_name: "174 BPM · C maj !" })).ok, "! counts as a flag");
  const gt = insertPayload({ clip_path: "/lib/g/clip.wav", level: "green", track_name: "Why? – Artist" });
  assert.ok(planInsert(ev(gt)).ok, "a ? in the track (song) name is fine");
});
test("L09b a non-green event with no reasons is rejected (R1)", () => {
  assert.equal(code(ev({ reasons: [] })), "INVALID_EVENT");
  assert.equal(code(ev({ reasons: ["lower"] })), "INVALID_EVENT");
});

// ------------------------------------------------------------------ G / A12 names
test("G02/A12 control chars stripped, <= 64 code points, quotes/emoji/RTL pass intact, no op injection", () => {
  assert.equal(sanitizeName("a\u0000b\nc\u0085d\u007f"), "abcd");
  assert.equal(Array.from(sanitizeName("🎵".repeat(100))).length, NAME_MAX);
  const weird = `"q\\uote" ] ["delete_track" 🎵 שלום`;
  const r = planInsert(ev({ track_name: weird }));
  assert.ok(r.ok);
  assert.equal(r.request.ops[2][2], weird);
  assert.equal(r.request.ops.length, 12);
  const long = planInsert(ev({ track_name: "x".repeat(10000) }));
  assert.equal(long.request.ops[2][2].length, 64);
  assert.equal(code(ev({ track_name: "\n\t" })), "INVALID_EVENT");
});
test("A12 truncation cannot drop the flag silently: the flag check runs on the 64-char name", () => {
  assert.equal(code(ev({ clip_name: "x".repeat(64) + " ?" })), "NAME_FLAG_MISMATCH");
});

// ------------------------------------------------------------------ P. paths
test("P01 relative / ./ / ~ / file:// / Windows paths -> NOT_ABSOLUTE", () => {
  for (const p of ["clip.wav", "./x.wav", "~/x.wav", "file:///x.wav", "C:\\x\\clip.wav"]) assert.equal(code(ev({ clip_path: p })), "NOT_ABSOLUTE", p);
});
test("P02 any .. or . segment -> BAD_PATH", () => {
  for (const p of ["/Users/x/../y.wav", "/../clip.wav", "/a/./clip.wav", "/a/b/.."]) assert.equal(code(ev({ clip_path: p })), "BAD_PATH", p);
  assert.ok(planInsert(ev({ clip_path: "/a/..b/c..d/clip.wav" })).ok, "dots inside a name are fine");
});
test("P03 empty / null / non-string / 5000 chars", () => {
  assert.equal(code(ev({ clip_path: "" })), "INVALID_EVENT");
  assert.equal(code(ev({ clip_path: null })), "INVALID_EVENT");
  assert.equal(code(ev({ clip_path: 5 })), "INVALID_EVENT");
  assert.equal(code(ev({ clip_path: "/" + "a".repeat(5000) + ".wav" })), "BAD_PATH");
  assert.equal(code(ev({ clip_path: "/a/b\u0000.wav" })), "BAD_PATH");
});
test("P05 not .wav -> BAD_PATH; G03 spaces, quotes, # % and non-ASCII pass unmodified", () => {
  assert.equal(code(ev({ clip_path: "/a/clip.mp3" })), "BAD_PATH");
  const p = `/Users/me/Mus ic/"q" #1 100%/Café ü/clip.WAV`;
  const r = planInsert(ev({ clip_path: p }));
  assert.equal(r.request.ops[0][1], p);
  assert.equal(r.request.ops[3][3], p);
});

// ------------------------------------------------------------------ pre-send guard (followup: missing id/mode, '..')
test("validateRequest rejects a missing id or mode and '..' paths before sending", () => {
  const ok = planInsert(EXAMPLE).request;
  assert.equal(validateRequest(ok), null);
  assert.equal(validateRequest({ ...ok, id: undefined }).code, "INVALID_REQUEST");
  assert.equal(validateRequest({ ...ok, id: "" }).code, "INVALID_REQUEST");
  assert.equal(validateRequest({ ...ok, mode: undefined }).code, "INVALID_REQUEST");
  assert.equal(validateRequest({ ...ok, mode: "delete" }).code, "INVALID_REQUEST");
  const dots = clone(ok); dots.ops[0][1] = "/a/../b.wav"; dots.ops[3][3] = "/a/../b.wav";
  assert.equal(validateRequest(dots).code, "BAD_PATH");
  assert.equal(validateRequest({ id: "a", mode: "apply", ops: [["set_clip_name", "$selected_clip", "x"]] }), null, "apply requests pass");
});

test("validateInsert does not accept a review.changed event", () => {
  assert.equal(validateInsert(read(path.join(EXAMPLES, "event.review-changed.json"))).code, "INVALID_EVENT");
});
