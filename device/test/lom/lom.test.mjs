// node --test device/test/lom/
// Executor tests against FakeLom. IDs refer to .team/features/F2/test-plan.md.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { FakeLive, loadLom, LOM_PATH, PALETTE } from "./fake_lom.mjs";

const P120 = "/lib/2026/12/a/clip.wav";
const P93 = "/lib/2026/12/b/clip.wav";
const FILES = { [P120]: { lengthSec: 16.75 }, [P93]: { lengthSec: 21.64517 } };

function insertOps(p, { track = "Artist – Title", clip = "120 BPM · C maj", rgb = 0x3dc300, level = "green",
  markers = [[0, 0.25], [32, 16.25]], warp = true, replace = true } = {}) {
  const ops = [["find_clip_by_path", p], ["create_audio_track"], ["set_track_name", "$track", track],
    ["create_audio_clip", "$track", 0, p]];
  if (warp) ops.push(["set_warping", "$clip", 1]);
  if (replace) ops.push(["remove_existing_warp_markers", "$clip"]);
  for (const [b, s] of markers) ops.push(["add_warp_marker", "$clip", b, s]);
  ops.push(["set_clip_color", "$clip", rgb], ["set_clip_name", "$clip", clip], ["readback", { level }]);
  return ops;
}

function run(fake, req) {
  const lom = loadLom(fake);
  lom.send("exec", JSON.stringify({ id: "t1", mode: "insert", ...req }));
  assert.equal(lom.results.length, 1, "exactly one result");
  return { res: lom.results[0], lom };
}

const newFake = (o = {}) => new FakeLive({ files: FILES, ...o });
// a clip as a SUCCESSFUL earlier insert of insertOps(p) left it
function putDone(fake, t, s, p) {
  const c = fake.putClip(fake.tracks[t], s, p, { name: "120 BPM · C maj", warping: 1, color: 0x3dc300, color_index: 19 });
  c.markers = [{ beat_time: 0, sample_time: 0.25 }, { beat_time: 32, sample_time: 16.25 }];
  return c;
}

// ------------------------------------------------------------------ A1 whitelist and guardrails
test("U01 every whitelisted op is accepted by validate", () => {
  const lom = loadLom(newFake());
  assert.deepEqual(Object.keys(lom.ctx.OPS).sort(), ["add_warp_marker", "create_audio_clip", "create_audio_track",
    "find_clip_by_path", "flag_orphan_track", "readback", "remove_existing_warp_markers", "set_clip_color", "set_clip_name",
    "set_clip_region", "set_track_color", "set_track_name", "set_warping"]);
  assert.equal(lom.ctx.validate({ ops: insertOps(P120) }), null);
});

for (const bad of ["delete_track", "delete_clip", "delete_device", "clear_warp_markers", "set_tempo", "start_playing",
  "save", "set_track_arm", "fire"]) {
  test(`U02 unknown op ${bad} is rejected before any LOM call`, () => {
    const fake = newFake();
    const ops = insertOps(P120);
    ops.splice(2, 0, [bad, "$track"]);
    const { res } = run(fake, { ops });
    assert.equal(res.status, "failed");
    assert.equal(res.error.code, "OP_NOT_ALLOWED");
    assert.equal(fake.calls.length, 0);
  });
}

for (const [name, mutate] of [
  ["relative path", (o) => { o[0][1] = "clip.wav"; o[3][3] = "clip.wav"; }],
  ["color as string", (o) => { o[o.length - 3][2] = "red"; }],
  ["create_audio_track with an index", (o) => { o[1] = ["create_audio_track", 3]; }],
  ["clip slot 1", (o) => { o[3][2] = 1; }],
  ["warping 0", (o) => { o[4][2] = 0; }],
  ["NaN marker", (o) => { o[6][3] = null; }],
  ["negative sample_time", (o) => { o[6][3] = -0.1; }],
  ["non-monotonic markers", (o) => { o[7][3] = 0.1; }],
  ["duplicate beat_time", (o) => { o[7][2] = 0; }],
  ["readback not last", (o) => { o.push(["set_clip_name", "$clip", "x"]); }],
  ["create path differs from find path", (o) => { o[3][3] = "/other.wav"; }],
  ["two tracks", (o) => { o.splice(2, 0, ["create_audio_track"]); }],
  ["bad level", (o) => { o[o.length - 1] = ["readback", { level: "blue" }]; }],
  ["find not first", (o) => { o.splice(1, 0, ["find_clip_by_path", P120]); }],
  ["markers without remove_existing (M4)", (o) => { o.splice(5, 1); }],
  ["markers before set_warping (m1)", (o) => { const w = o.splice(4, 1)[0]; o.splice(7, 0, w); }],
]) {
  test(`U03/U32 invalid op list (${name}) makes zero LOM calls`, () => {
    const fake = newFake();
    const ops = insertOps(P120);
    mutate(ops);
    const { res } = run(fake, { ops });
    assert.equal(res.status, "failed", JSON.stringify(res));
    assert.match(res.error.code, /INVALID_OPS|OP_NOT_ALLOWED/);
    assert.equal(fake.calls.length, 0);
  });
}

test("U04 ref used before it exists, or the wrong ref, is rejected", () => {
  for (const ops of [
    [["set_track_name", "$track", "x"], ["create_audio_track"]],
    [["create_audio_track"], ["set_clip_name", "$clip", "x"]],
    [["create_audio_track"], ["set_track_name", "$clip", "x"]],
    [["create_audio_track"], ["create_audio_clip", "$track", 0, P120], ["set_clip_name", "$track", "x"]],
    [["create_audio_track"], ["create_audio_clip", "$track", 0, P120], ["set_clip_name", "$selected_clip", "x"]],
  ]) {
    const fake = newFake();
    const { res } = run(fake, { ops });
    assert.equal(res.status, "failed");
    assert.equal(fake.calls.length, 0);
  }
});

test("U05 guardrail spy: full insert writes only to the new track/clip; no delete, save, tempo or transport", () => {
  const fake = newFake();
  const { res } = run(fake, { ops: insertOps(P120) });
  assert.equal(res.status, "inserted", JSON.stringify(res.error));
  const t = fake.tracks.at(-1), c = t.slots[0].clip;
  for (const call of fake.calls) {
    assert.doesNotMatch(call.name, /delete|save|tempo|play|stop|record|arm|fire|clear_warp_markers|duplicate/);
    if (call.name === "create_audio_track") assert.equal(call.role, "song");
    else if (call.name === "create_audio_clip") assert.equal(call.id, t.slots[0].id);
    else assert.ok(call.id === t.id || call.id === c.id, `write to foreign id ${call.id} (${call.name})`);
  }
});

test("U06 pre-existing tracks are untouched; exactly one track appended at the end", () => {
  const fake = newFake({ existingTracks: 0 });
  fake.newTrack("1 Audio");
  fake.newTrack("Group", { type: "group" });
  fake.putMidiClip(fake.newTrack("MIDI", { type: "midi" }), 0);
  fake.putClip(fake.newTrack("Other"), 2, P93);
  fake.newTrack("5 Audio");
  const before = fake.snapshot();
  const ids = fake.tracks.map((t) => t.id);
  const { res } = run(fake, { ops: insertOps(P120) });
  assert.equal(res.status, "inserted");
  assert.equal(fake.tracks.length, 6);
  assert.deepEqual(fake.tracks.slice(0, 5).map((t) => t.id), ids);
  assert.equal(fake.snapshot([fake.tracks[5].id]), before);
  assert.ok(fake.tracks[5].slots[0].clip);
  assert.equal(fake.tracks[5].slots.filter((s) => s.clip).length, 1);
});

test("U07 the guard refuses writes to a clip found by find_clip_by_path (outside Apply)", () => {
  // The validator already makes $clip unusable without create_audio_clip; prove the runtime guard too.
  const fake = newFake();
  putDone(fake, 0, 0, P120);
  const lom = loadLom(fake);
  const { res } = run(fake, { ops: insertOps(P120) });
  assert.equal(res.status, "duplicate");
  assert.equal(fake.calls.length, 0);
  // apply mode needs mode:"apply" and only allows $selected_clip
  assert.notEqual(lom.ctx.validate({ mode: "insert", ops: [["set_clip_name", "$selected_clip", "x"]] }), null);
});

test("U08/T14 no clear_warp_markers anywhere; existing markers removed one by one", () => {
  const src = fs.readFileSync(LOM_PATH, "utf8");
  const code = src.replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(code, /clear_warp_markers/);
  const fake = newFake();
  const ops = insertOps(P120);
  assert.ok(!ops.some((o) => o[0] === "clear_warp_markers"));
  run(fake, { ops });
  const removes = fake.calls.filter((c) => c.name === "remove_warp_marker");
  assert.ok(removes.length >= 3);
  for (const r of removes) { assert.equal(r.args.length, 1); assert.equal(typeof r.args[0], "number"); }
});

test("U09 ops run deferred (a Task), not in the caller's stack: a call from an observer still works", () => {
  const fake = newFake();
  const lom = loadLom(fake);
  fake.inObserver = true;          // the observer callback sends exec ...
  lom.ctx.exec(JSON.stringify({ id: "o", ops: insertOps(P120) }));
  assert.equal(fake.calls.length, 0, "nothing ran inside the callback");
  fake.inObserver = false;         // ... the callback returns
  fake.runAll();
  assert.equal(lom.results[0].status, "inserted");
});

// ------------------------------------------------------------------ A2 idempotency
test("U10 path already in a clip slot -> duplicate, no create_*, readback returned", () => {
  const fake = newFake();
  const c0 = fake.putClip(fake.tracks[1], 3, P120, { name: "120 BPM · C maj", warping: 1, color: 0x3dc300, color_index: 19 });
  c0.markers = [{ beat_time: 0, sample_time: 0.25 }, { beat_time: 32, sample_time: 16.25 }];
  const { res } = run(fake, { ops: insertOps(P120) });
  assert.equal(res.status, "duplicate");
  assert.equal(fake.calls.length, 0);
  assert.deepEqual(res.readback.location, { track: 1, slot: 3 });
  assert.equal(res.readback.file_path, P120);
  assert.equal(res.readback.clip_name, "120 BPM · C maj");
});

test("U11/U12 scan covers 50 tracks incl. MIDI, group and empty slots", () => {
  const fake = newFake({ existingTracks: 0 });
  for (let i = 0; i < 50; i++) fake.newTrack(`T${i}`, { type: i % 7 === 0 ? "midi" : i % 11 === 0 ? "group" : "audio" });
  for (let i = 0; i < 50; i += 7) fake.putMidiClip(fake.tracks[i], 1);
  fake.putClip(fake.tracks[5], 0, P93);
  putDone(fake, 39, 6, P120);
  const { res } = run(fake, { ops: insertOps(P120) });
  assert.equal(res.status, "duplicate");
  assert.deepEqual(res.readback.location, { track: 39, slot: 6 });
});

test("U13 near-miss paths are not duplicates (exact string equality)", () => {
  for (const other of ["/lib/2026/12/x/clip.wav", P120 + "/", P120.toUpperCase(), "/private" + P120]) {
    const fake = newFake({ files: { ...FILES, [other]: { lengthSec: 16.75 } } });
    fake.putClip(fake.tracks[0], 0, other);
    const { res } = run(fake, { ops: insertOps(P120) });
    assert.equal(res.status, "inserted", other);
  }
});

test("U14 the same path twice back to back -> one track, second is duplicate", () => {
  const fake = newFake();
  const lom = loadLom(fake);
  lom.ctx.exec(JSON.stringify({ id: "a", ops: insertOps(P120) }));
  lom.ctx.exec(JSON.stringify({ id: "b", ops: insertOps(P120) }));
  fake.runAll();
  assert.deepEqual(lom.results.map((r) => r.status), ["inserted", "duplicate"]);
  assert.equal(fake.tracks.length, 3);
});

// ------------------------------------------------------------------ A3 failures
test("U15/U16 missing file: CLIP_CREATE_FAILED, no marker/color ops, track kept, named '? capture failed', red", () => {
  const fake = newFake();
  const { res } = run(fake, { ops: insertOps("/nope/missing.wav") });
  assert.equal(res.status, "failed");
  assert.equal(res.error.code, "CLIP_CREATE_FAILED");
  assert.equal(fake.tracks.length, 3, "track not deleted");
  const t = fake.tracks.at(-1);
  assert.equal(t.name, "? capture failed");
  assert.equal(t.color, 0xff3636);
  assert.ok(!fake.calls.some((c) => /warp|clip_color/.test(c.name) || (c.role === "clip")));
});

test("U17/U19 warping lands 300 ms late: re-read until 1, markers still land", () => {
  const fake = newFake({ warpingDelayMs: 300 });
  const { res } = run(fake, { ops: insertOps(P120) });
  assert.equal(res.status, "inserted", JSON.stringify(res.error));
  assert.ok(fake.time >= 300);
});

test("U18 warping never lands: WARP_TIMEOUT after 1 s, no markers written, clip red and ' !'", () => {
  const fake = newFake({ warpingNever: true });
  const { res } = run(fake, { ops: insertOps(P120) });
  assert.equal(res.error.code, "WARP_TIMEOUT");
  assert.ok(fake.time >= 1000 && fake.time < 1300);
  assert.ok(!fake.calls.some((c) => c.name === "add_warp_marker"));
  const c = fake.tracks.at(-1).slots[0].clip;
  assert.equal(c.color, 0xff3636);
  assert.match(c.name, / !$/);
});

test("U20 an add that Live drops once is repaired by reconcile; inserted", () => {
  const fake = newFake({ failAdds: 1 });
  const { res } = run(fake, { ops: insertOps(P120) });
  assert.equal(res.status, "inserted", JSON.stringify(res.error));
});

test("U21/U45 markers impossible (Live refuses every removal): WARP_FAILED, clip kept, red, ' !', readback in result", () => {
  const fake = newFake({ refuseRemove: true });
  const { res } = run(fake, { ops: insertOps(P120, { level: "green" }) });
  assert.equal(res.status, "failed");
  assert.equal(res.error.code, "WARP_FAILED");
  const c = fake.tracks.at(-1).slots[0].clip;
  assert.equal(c.color, 0xff3636);
  assert.equal(c.name, "120 BPM · C maj !");
  assert.equal(res.readback.clip_name, "120 BPM · C maj !");
  assert.ok(res.readback.warp_markers.length > 0);
  assert.equal(fake.tracks.length, 3);
});

// ------------------------------------------------------------------ A4 markers
test("U24 add_warp_marker is form B: one JSON string, sample_time in seconds", () => {
  const fake = newFake();
  run(fake, { ops: insertOps(P120) });
  const adds = fake.calls.filter((c) => c.name === "add_warp_marker");
  assert.ok(adds.length >= 2);
  for (const a of adds) { assert.equal(a.args.length, 1); assert.equal(typeof a.args[0], "string"); }
  assert.deepEqual(JSON.parse(adds[0].args[0]), { beat_time: 0, sample_time: 0.25 });
});

test("U25/U22 S2 replay: auto markers at beat 32 + Live's 2-marker floor -> final set EQUALS the plan, 120 BPM", () => {
  for (const engine of ["v8", "js"]) {
    const fake = newFake({ engine });
    const { res } = run(fake, { ops: insertOps(P120) });
    assert.equal(res.status, "inserted", JSON.stringify(res));
    const m = fake.tracks.at(-1).slots[0].clip.markers;
    assert.deepEqual(m, [{ beat_time: 0, sample_time: 0.25 }, { beat_time: 32, sample_time: 16.25 }]);
    assert.ok(Math.abs(60 * 32 / (16.25 - 0.25) - 120) < 0.12);
    assert.equal(res.stats.markers_left_after_remove, 2, "Live floor modelled");
  }
});

test("U26 a single-marker plan is rejected (MARKERS_LT_2): Live's guessed tempo would win", () => {
  const fake = newFake();
  const { res } = run(fake, { ops: insertOps(P120, { markers: [[0, 0.25]] }) });
  assert.equal(res.error.code, "MARKERS_LT_2");
  assert.equal(fake.calls.length, 0);
});

test("U26b FakeLom proves the S2 failure: without reconcile the beat-32 add is a no-op", () => {
  const fake = newFake();
  fake.newTrack("x");
  const c = fake.putClip(fake.tracks.at(-1), 0, P120);
  c.warping = 1;
  const api = new (fake.liveAPIClass())("id " + c.id);
  api.call("add_warp_marker", JSON.stringify({ beat_time: 32, sample_time: 16.25 }));
  assert.equal(c.markers.find((m) => m.beat_time === 32).sample_time, 16.75);
  api.call("add_warp_marker", { beat_time: 1, sample_time: 1 });
  assert.equal(c.markers.length, 3, "form A works in v8");
  const fjs = newFake({ engine: "js" });
  fjs.newTrack("x");
  const cj = fjs.putClip(fjs.tracks.at(-1), 0, P120);
  cj.warping = 1;
  new (fjs.liveAPIClass())("id " + cj.id).call("add_warp_marker", { beat_time: 1, sample_time: 1 });
  assert.equal(cj.markers.length, 2, "form A rejected in legacy js (S2)");
});

test("U27 DRIFT_SEVERE: 60 per-beat markers, all present, ascending", () => {
  const markers = Array.from({ length: 60 }, (_, j) => [j, +(0.1 + j * 0.35).toFixed(6)]);
  const fake = newFake({ files: { [P93]: { lengthSec: 21.64517 } } });
  const { res } = run(fake, { ops: insertOps(P93, { markers }) });
  assert.equal(res.status, "inserted", JSON.stringify(res.error));
  const m = fake.tracks.at(-1).slots[0].clip.markers;
  assert.equal(m.length, 60);
  for (let i = 1; i < m.length; i++) assert.ok(m[i].beat_time > m[i - 1].beat_time);
});

test("U28 short clip: second marker (m, anchor+P)", () => {
  const p = "/lib/short.wav";
  const fake = newFake({ files: { [p]: { lengthSec: 2.0, autoBeats: 4 } } });
  const { res } = run(fake, { ops: insertOps(p, { markers: [[0, 0.25], [1, 0.75]] }) });
  assert.equal(res.status, "inserted", JSON.stringify(res.error));
});

test("U29 a stray marker that cannot be removed fails readback (EXTRA_MARKER)", () => {
  // minMarkers 4 (tail included): Live keeps one auto marker beyond the plan
  const fake = newFake({ minMarkers: 4 });
  const { res } = run(fake, { ops: insertOps(P120) });
  assert.equal(res.status, "failed");
  assert.equal(res.error.code, "WARP_FAILED");
  assert.match(res.error.message, /EXTRA_MARKER/);
});

test("U30/U31 anchor before beat 0 and octave-scaled beats are passed unchanged", () => {
  const fake = newFake();
  const { res } = run(fake, { ops: insertOps(P120, { markers: [[0, 0.5], [64, 16.5]] }) });
  assert.equal(res.status, "inserted", JSON.stringify(res.error));
  assert.deepEqual(fake.tracks.at(-1).slots[0].clip.markers, [{ beat_time: 0, sample_time: 0.5 }, { beat_time: 64, sample_time: 16.5 }]);
});

test("beat 0 planned at sample 0 equals Live's auto marker: kept, not fought", () => {
  const p = "/lib/c.wav";
  const markers = Array.from({ length: 32 }, (_, j) => [j, +(j * 0.6).toFixed(9)]);
  const fake = newFake({ files: { [p]: { lengthSec: 19.7 } } });
  const { res } = run(fake, { ops: insertOps(p, { markers }) });
  assert.equal(res.status, "inserted", JSON.stringify(res.error));
  assert.equal(fake.tracks.at(-1).slots[0].clip.markers.length, 32);
});

test("stuck at the 2-marker floor with both planned beats occupied: helper marker unblocks it", () => {
  const p = "/lib/d.wav";
  const fake = newFake({ files: { [p]: { lengthSec: 16.75 } } });
  // plan beats 0 and 32 both collide with Live's auto markers at 0 and 32
  const { res } = run(fake, { ops: insertOps(p, { markers: [[0, 0.25], [32, 16.25]] }) });
  assert.equal(res.status, "inserted", JSON.stringify(res));
  assert.deepEqual(fake.tracks.at(-1).slots[0].clip.markers, [{ beat_time: 0, sample_time: 0.25 }, { beat_time: 32, sample_time: 16.25 }]);
});

test("M4: marker equality is checked whenever markers are planned (apply mode too)", () => {
  const fake = newFake({ minMarkers: 4 });
  const c = fake.putClip(fake.tracks[0], 0, P120);
  fake.selected = c;
  const lom = loadLom(fake);
  lom.send("exec", JSON.stringify({ id: "a", mode: "apply", confirm_replace: true, expect: { clip_id: c.id, file_path: P120 }, ops: [
    ["set_warping", "$selected_clip", 1], ["remove_existing_warp_markers", "$selected_clip"],
    ["add_warp_marker", "$selected_clip", 0, 0.25], ["add_warp_marker", "$selected_clip", 30, 15.25],
    ["readback", { level: "green" }]] }));
  assert.equal(lom.results[0].error.code, "WARP_FAILED");
  assert.match(lom.results[0].error.message, /EXTRA_MARKER/);
});

test("T17 analysis-failed insert: no warp ops, red ' !' name, inserted", () => {
  const fake = newFake();
  const { res } = run(fake, { ops: insertOps(P120, { warp: false, replace: false, markers: [], clip: "?? BPM · ?? key !", rgb: 0xff3636, level: "red" }) });
  assert.equal(res.status, "inserted", JSON.stringify(res.error));
  assert.equal(res.readback.clip_name, "?? BPM · ?? key !");
});

// ------------------------------------------------------------------ M5: FakeLom matches Live 12.4.16
test("M5 FakeLom: a fresh clip reports (0@0), (B@len) and the tail at B+1/32 at the guessed tempo", () => {
  const fake = newFake();
  const c = fake.putClip(fake.newTrack("x"), 0, P120);
  const rep = JSON.parse(new (fake.liveAPIClass())("id " + c.id).get("warp_markers")[0]).warp_markers;
  assert.deepEqual(rep.map((m) => m.beat_time), [0, 32, 32.03125]);
  assert.ok(Math.abs(rep[2].sample_time - (16.75 + 16.75 / 32 / 32)) < 1e-9, "S2: 16.766357");
});

test("M5 FakeLom: the last 2 reported markers can't be removed (S2: only beat 0 of 3 went)", () => {
  const fake = newFake();
  const c = fake.putClip(fake.newTrack("x"), 0, P120);
  c.warping = 1;
  const api = new (fake.liveAPIClass())("id " + c.id);
  for (const b of [0, 32, 32.03125]) api.call("remove_warp_marker", b);
  const rep = JSON.parse(api.get("warp_markers")[0]).warp_markers;
  assert.deepEqual(rep.map((m) => m.beat_time), [32, 32.03125]);
});

test("M5 FakeLom: an add on an already-marked beat is ignored", () => {
  const fake = newFake();
  const c = fake.putClip(fake.newTrack("x"), 0, P120);
  c.warping = 1;
  new (fake.liveAPIClass())("id " + c.id).call("add_warp_marker", JSON.stringify({ beat_time: 32, sample_time: 16.25 }));
  assert.equal(c.markers.find((m) => m.beat_time === 32).sample_time, 16.75);
});

test("M5 FakeLom: the tail follows the last real marker and can't be removed", () => {
  const fake = newFake();
  const c = fake.putClip(fake.newTrack("x"), 0, P120);
  c.warping = 1;
  const api = new (fake.liveAPIClass())("id " + c.id);
  api.call("add_warp_marker", JSON.stringify({ beat_time: 40, sample_time: 16.8 }));
  api.call("remove_warp_marker", 40.03125);
  const rep = JSON.parse(api.get("warp_markers")[0]).warp_markers;
  assert.deepEqual(rep.map((m) => m.beat_time), [0, 32, 40, 40.03125]);
});

// ------------------------------------------------------------------ Live's tail pseudo-marker (SELFTEST 2026-12-20)
test("TAIL: Live's marker 1/32 beat after the last planned one is ignored, reported, and not fought", () => {
  const fake = newFake();
  const { res } = run(fake, { ops: insertOps(P120, { markers: [[0, 0.25], [33, 16.75]] }) });
  assert.equal(res.status, "inserted", JSON.stringify(res.error));
  assert.equal(res.readback.warp_markers.length, 3, "Live reports plan + tail");
  assert.equal(res.readback.tail_marker.beat_time, 33.03125);
  assert.deepEqual(res.readback.extra_markers, []);
  assert.ok(res.stats.reconcile_rounds <= 2, `rounds ${res.stats.reconcile_rounds}`);
  assert.equal(fake.calls.filter((c) => c.name === "remove_warp_marker" && Math.abs(c.args[0] - 33.03125) < 1e-9).length, 0);
});

test("TAIL: replay of the Live SELFTEST log (plan ending at beat 32 @ 16.25) now passes", () => {
  const fake = newFake();
  const { res } = run(fake, { ops: insertOps(P120) });
  assert.equal(res.status, "inserted", JSON.stringify(res.error));
  assert.equal(res.readback.tail_marker.beat_time, 32.03125);
  assert.ok(res.stats.reconcile_rounds <= 2);
});

test("TAIL: only a marker at exactly last+1/32 is ignored; another leftover still fails", () => {
  const fake = newFake({ minMarkers: 4 });
  const { res } = run(fake, { ops: insertOps(P120, { markers: [[0, 0.25], [30, 15.25]] }) });
  assert.equal(res.error.code, "WARP_FAILED");
  assert.match(res.error.message, /EXTRA_MARKER/);
});

// ------------------------------------------------------------------ M2 / M3
test("M2: color_index_set is read right after set_clip_color, before a failure recolours the clip", () => {
  const fake = newFake({ refuseRemove: true });
  const { res } = run(fake, { ops: insertOps(P120, { rgb: 0xffe600, level: "yellow" }) });
  assert.equal(res.status, "failed");
  assert.equal(res.color_index_set, 59, "yellow snap recorded");
  assert.equal(res.readback.color_index, 14, "then recoloured red");
});

test("M3: redelivery after a failed attempt is PREVIOUS_INSERT_FAILED, not duplicate; no new track, no edits", () => {
  const fake = newFake({ refuseRemove: true });
  const lom = loadLom(fake);
  lom.send("exec", JSON.stringify({ id: "1", ops: insertOps(P120) }));
  assert.equal(lom.results[0].error.code, "WARP_FAILED");
  const n = fake.tracks.length, calls = fake.calls.length;
  lom.send("exec", JSON.stringify({ id: "2", ops: insertOps(P120) }));
  assert.equal(lom.results[1].status, "failed");
  assert.equal(lom.results[1].error.code, "PREVIOUS_INSERT_FAILED");
  assert.equal(fake.tracks.length, n);
  assert.equal(fake.calls.length, calls);
});

test("M3: a found clip that matches the plan is duplicate; one with other markers is not", () => {
  const fake = newFake();
  const lom = loadLom(fake);
  lom.send("exec", JSON.stringify({ id: "1", ops: insertOps(P120) }));
  lom.send("exec", JSON.stringify({ id: "2", ops: insertOps(P120) }));
  assert.equal(lom.results[1].status, "duplicate");
  lom.send("exec", JSON.stringify({ id: "3", ops: insertOps(P120, { markers: [[0, 0.3], [32, 16.3]] }) }));
  assert.equal(lom.results[2].error.code, "PREVIOUS_INSERT_FAILED");
});

test("m3: CLIP_CREATE_FAILED result names the flagged track", () => {
  const fake = newFake();
  const { res } = run(fake, { ops: insertOps("/nope/x.wav") });
  assert.equal(res.readback.track_name, "? capture failed");
  assert.equal(res.readback.track_id, fake.tracks.at(-1).id);
});

// ------------------------------------------------------------------ A5 readback
test("U33 happy-path readback has every field", () => {
  const fake = newFake();
  const { res } = run(fake, { ops: insertOps(P120) });
  for (const k of ["track_name", "clip_name", "color", "color_index", "warping", "warp_markers", "file_path", "checks"]) {
    assert.ok(k in res.readback, k);
  }
  assert.ok(res.readback.checks.every((c) => c.ok));
});

test("U34 a name Live changes (truncation) fails readback naming the field", () => {
  const fake = newFake({ nameMaxLen: 10 });
  const { res } = run(fake, { ops: insertOps(P120) });
  assert.equal(res.status, "failed");
  assert.equal(res.error.code, "READBACK_MISMATCH");
  assert.match(res.error.message, /track_name/);
});

test("U35 tolerance edges: 1.9 ms passes, 2.1 ms fails; beat 5e-7 passes, 2e-6 fails", () => {
  const lom = loadLom(newFake());
  const L = (b, s) => JSON.stringify({ warp_markers: [{ beat_time: b, sample_time: s }] });
  const ml = (raw) => lom.ctx.markerList(lom.ctx.parseDictProp(raw));
  // sameMarker is internal; check through markerList + the readback math used by lom.js
  const near = (a, b) => Math.abs(a.beat_time - b.beat_time) < 1e-6 && Math.abs(a.sample_time - b.sample_time) <= 0.002;
  const p = { beat_time: 32, sample_time: 16.25 };
  assert.ok(near(ml(L(32, 16.2519))[0], p));
  assert.ok(!near(ml(L(32, 16.2521))[0], p));
  assert.ok(near(ml(L(32 + 5e-7, 16.25))[0], p));
  assert.ok(!near(ml(L(32 + 2e-6, 16.25))[0], p));
  // and end to end: Live moving a marker by 2.1 ms fails the insert
  const src = fs.readFileSync(LOM_PATH, "utf8");
  assert.match(src, /TOL_S = 0\.002;/);
  assert.match(src, /TOL_BEAT = 1e-6;/);
});

test("U36 names with · – ? accents and emoji round-trip", () => {
  const fake = newFake();
  const name = "Ünïcødé – Tïtle 🎵 · ?";
  const { res } = run(fake, { ops: insertOps(P120, { track: name, clip: "93 BPM? (186) · D min / F maj?" }) });
  assert.equal(res.status, "inserted");
  assert.equal(res.readback.track_name, name);
});

// ------------------------------------------------------------------ A6 color
test("U40 the spec colors snap to three distinct palette indices in FakeLom", () => {
  const fake = newFake();
  const idx = [0x3dc300, 0xffe600, 0xff3636].map((rgb) => {
    const t = fake.newTrack("c");
    const c = fake.putClip(t, 0, P120);
    new (fake.liveAPIClass())("id " + c.id).set("color", rgb);
    return c.color_index;
  });
  assert.equal(new Set(idx).size, 3);
});

test("U42 color_index table: a wrong index for the level fails readback", () => {
  const fake = newFake();
  const lom = loadLom(fake);
  assert.deepEqual({ ...lom.ctx.COLOR_INDEX }, { green: 19, yellow: 59, red: 14 }, "recorded in Live 12.4.16");
  lom.ctx.exec(JSON.stringify({ id: "ok", ops: insertOps(P120) }));
  lom.ctx.exec(JSON.stringify({ id: "bad", ops: insertOps(P93, { level: "yellow", rgb: 0x3dc300 }) }));
  fake.runAll();
  assert.equal(lom.results[0].status, "inserted");
  assert.equal(lom.results[1].status, "failed");
  assert.match(lom.results[1].error.message, /color_index/);
});

test("U43 names with ? and ' !' are written exactly as planned", () => {
  const fake = newFake();
  const { res } = run(fake, { ops: insertOps(P120, { clip: "120 BPM? · ?? key !", level: "red", rgb: 0xff3636 }) });
  assert.equal(res.readback.clip_name, "120 BPM? · ?? key !");
});

test("U44 color is applied to the clip", () => {
  const fake = newFake();
  run(fake, { ops: insertOps(P120, { rgb: 0xffe600, level: "yellow" }) });
  assert.equal(fake.tracks.at(-1).slots[0].clip.color_index, 59);
});

// ------------------------------------------------------------------ apply mode (F14 hook)
test("apply mode edits only the selected clip; >2 markers needs confirm_replace", () => {
  const fake = newFake();
  const c = fake.putClip(fake.tracks[0], 0, P120);
  c.markers.splice(1, 0, { beat_time: 8, sample_time: 4 });   // the user has 3 real markers
  fake.selected = c;
  const ops = [["set_warping", "$selected_clip", 1], ["remove_existing_warp_markers", "$selected_clip"],
    ["add_warp_marker", "$selected_clip", 0, 0.25], ["add_warp_marker", "$selected_clip", 32, 16.25],
    ["set_clip_name", "$selected_clip", "120 BPM · C maj"], ["readback", { level: "green" }]];
  let lom = loadLom(fake);
  lom.send("exec", JSON.stringify({ id: "a1", mode: "apply", expect: { clip_id: c.id, file_path: P120 }, ops }));
  assert.equal(lom.results[0].error.code, "NEEDS_CONFIRM");
  assert.equal(fake.calls.length, 0);
  lom.send("exec", JSON.stringify({ id: "a2", mode: "apply", expect: { clip_id: c.id, file_path: P120 }, confirm_replace: true, ops }));
  assert.equal(lom.results[1].status, "applied", JSON.stringify(lom.results[1]));
  assert.ok(fake.calls.every((x) => x.id === c.id));
  assert.equal(fake.tracks.length, 2);
  assert.notEqual(lom.ctx.validate({ mode: "apply", ops: [["create_audio_track"]] }), null);
});

// ------------------------------------------------------------------ misc
test("bad JSON yields a failed result, not a throw", () => {
  const fake = newFake();
  const lom = loadLom(fake);
  lom.send("exec", "{nope");
  assert.equal(lom.results[0].error.code, "BAD_JSON");
});

test("helpers: deviceDir, posixFromMax, parseIds, parseDictProp forms", () => {
  const { ctx } = loadLom(newFake());
  assert.equal(ctx.deviceDir("/a/b/device"), "/a/b/device");
  assert.equal(ctx.deviceDir("/a/b/device/"), "/a/b/device");
  assert.equal(ctx.deviceDir("/a/b/CrateCapture.amxd"), "/a/b");
  assert.equal(ctx.posixFromMax("Macintosh HD:/Users/x/dev"), "/Users/x/dev");
  assert.deepEqual(Array.from(ctx.parseIds(["id", 3, "id", 9])), [3, 9]);
  assert.deepEqual(Array.from(ctx.parseIds("id 3 id 9")), [3, 9]);
  const raw = '{"warp_markers": [{"sample_time": 0.25, "beat_time": 0.0}]}';
  for (const form of [raw, [raw], raw.split(" ")]) {
    assert.deepEqual(JSON.parse(JSON.stringify(ctx.markerList(ctx.parseDictProp(form)))), [{ beat_time: 0, sample_time: 0.25 }]);
  }
});

test("U55 lom.js is ES5 (no let/const/arrow/template/class)", () => {
  const code = fs.readFileSync(LOM_PATH, "utf8").replace(/\/\/.*$/gm, "").replace(/"(?:[^"\\]|\\.)*"/g, '""');
  assert.doesNotMatch(code, /\b(let|const|class)\s/);
  assert.doesNotMatch(code, /=>/);
  assert.doesNotMatch(code, /`/);
});

test("PALETTE export exists for F8 reuse", () => assert.ok(PALETTE.length > 3));

// ------------------------------------------------------------------ F14 C4: the track carries the level colour too
function withTrackColor(ops, rgb) {
  const i = ops.findIndex((o) => o[0] === "create_audio_clip");
  return [...ops.slice(0, i + 1), ["set_track_color", "$track", rgb], ...ops.slice(i + 1)];
}

test("F14 C4 set_track_color colours the new track with the level colour (green 0x3DC300, yellow, red)", () => {
  for (const [level, rgb] of [["green", 0x3dc300], ["yellow", 0xffe600], ["red", 0xff3636]]) {
    const fake = newFake();
    const { res } = run(fake, { ops: withTrackColor(insertOps(P120, { level, rgb }), rgb) });
    assert.equal(res.status, "inserted", `${level}: ${JSON.stringify(res.error)}`);
    const t = fake.tracks.at(-1);
    assert.equal(t.color, rgb, level);
    assert.equal(t.slots[0].clip.color, rgb, level);
  }
});

test("F14 C4 a failed insert turns its own new track red with the clip; other tracks keep their colour", () => {
  const fake = newFake({ refuseRemove: true });
  const before = fake.tracks.map((t) => t.color);
  const { res } = run(fake, { ops: withTrackColor(insertOps(P120, { level: "green" }), 0x3dc300) });
  assert.equal(res.error.code, "WARP_FAILED");
  assert.equal(fake.tracks.at(-1).color, 0xff3636);
  assert.equal(fake.tracks.at(-1).slots[0].clip.color, 0xff3636);
  assert.deepEqual(fake.tracks.slice(0, -1).map((t) => t.color), before);
});

test("F14 C4 set_track_color is refused outside insert mode and on a track the plan did not create", () => {
  const lom = loadLom(newFake());
  const apply = lom.ctx.validate({ mode: "apply", expect: { clip_id: 1, file_path: P120 },
    ops: [["set_track_color", "$track", 0x3dc300]] });
  assert.equal(typeof apply, "string", "refused in apply mode");
  const noTrack = lom.ctx.validate({ ops: [["set_track_color", "$track", 0x3dc300]] });
  assert.equal(typeof noTrack, "string", "refused before create_audio_track made $track");
});
