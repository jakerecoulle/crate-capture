// F14 lom.js ops against FakeLom: Apply on the selected clip (T10 T16 T17 T58 T59 T60) and the orphan
// cleanup (T72, ruling A4). Runs the real lom.js; plans come from ui.mjs planApply.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeLive, loadLom } from "../lom/fake_lom.mjs";
import { planApply, checkApplyReadback } from "../../src/node/ui.mjs";
import { LEVEL_RGB } from "../../src/node/plan.mjs";
import { examples } from "./schema.mjs";

const P = "/Users/me/Samples/loop 120.wav";
const FILES = { [P]: { lengthSec: 16.75 }, "/Users/me/b.wav": { lengthSec: 10 } };
const res = (f) => examples("valid", "result").find((e) => e.file === f).json;
const GREEN = (() => { const r = structuredClone(res("result.green-all.json")); r.display.color_rgb = LEVEL_RGB.green;
  r.warp.markers = [{ beat_time: 0, sample_time: 0.25 }, { beat_time: 33, sample_time: 16.75 }]; return r; })();
const YELLOW = (() => { const r = structuredClone(res("result.t3-yellow-octave.json"));
  r.warp.markers = [{ beat_time: 0, sample_time: 0.25 }, { beat_time: 33, sample_time: 16.75 }]; return r; })();

function setup(o = {}) {
  const fake = new FakeLive({ files: FILES, ...o });
  const clip = fake.putClip(fake.tracks[0], 0, P);
  fake.selected = clip;
  const other = fake.putClip(fake.tracks[1], 0, "/Users/me/b.wav");
  const lom = loadLom(fake);
  return { fake, clip, other, lom };
}
const analyzedOf = (clip) => ({ clip_id: clip.id, file_path: clip.file_path, name: clip.name,
  warp_markers: FakeLive.reported(clip) });
function exec(lom, req) { const n = lom.results.length; lom.send("exec", JSON.stringify(req)); return lom.results[n]; }

test("T58 Apply happy path (green, yellow): warping, exact markers, colour, name; readback passes", () => {
  for (const r of [GREEN, YELLOW]) {
    const { fake, clip, lom } = setup();
    const before = fake.snapshot([fake.tracks[0].id]);
    const plan = planApply({ result: r, analyzed: analyzedOf(clip), id: "a1" });
    assert.ok(plan.ok, plan.message);
    const out = exec(lom, plan.request);
    assert.equal(out.status, "applied", JSON.stringify(out.error));
    assert.equal(checkApplyReadback(out, plan), null);
    assert.equal(clip.name, r.display.clip_name);
    assert.equal(clip.warping, 1);
    assert.deepEqual(clip.markers, r.warp.markers);
    assert.equal(fake.snapshot([fake.tracks[0].id]), before, "T16: other tracks unchanged");
    assert.equal(fake.tracks.length, 2, "T16: no track created");
    assert.ok(fake.calls.every((c) => c.id === clip.id), "T16: only the selected clip is touched");
    assert.ok(!fake.calls.some((c) => /create|delete|tempo|save|fire/.test(c.name)));
  }
});

test("T59 Apply is idempotent: same end state, no marker growth, no name drift", () => {
  const { clip, lom } = setup();
  const plan = () => planApply({ result: YELLOW, analyzed: analyzedOf(clip), id: `a${Math.random()}` });
  exec(lom, plan().request);
  const once = JSON.stringify({ n: clip.name, m: clip.markers, c: clip.color });
  const second = exec(lom, plan().request);
  assert.equal(second.status, "applied");
  assert.equal(JSON.stringify({ n: clip.name, m: clip.markers, c: clip.color }), once);
  assert.ok(!/\? \?/.test(clip.name));
});

test("T60/m5 analysis failed on an existing clip: '? ' prefix, red, no warp; twice gives no drift", () => {
  const { clip, lom } = setup();
  const failed = res("result.t17-analysis-failed.json");
  for (let i = 0; i < 2; i++) {
    const plan = planApply({ result: failed, analyzed: analyzedOf(clip), id: `f${i}` });
    const out = exec(lom, plan.request);
    assert.equal(out.status, "applied", JSON.stringify(out.error));
    assert.equal(clip.name, "? loop 120");
    assert.equal(clip.color_index, 14);
    assert.equal(clip.warping, 0);
  }
});

test("T10 Apply targets the analyzed clip: another selection or another file -> SELECTION_CHANGED, no change", () => {
  const { fake, clip, other, lom } = setup();
  const plan = planApply({ result: GREEN, analyzed: analyzedOf(clip), id: "a1" });
  fake.selected = other;
  const out = exec(lom, plan.request);
  assert.equal(out.error.code, "SELECTION_CHANGED");
  assert.equal(fake.calls.length, 0);
  fake.selected = clip;
  clip.file_path = "/Users/me/b.wav";   // same clip id, other file (the user replaced the sample)
  assert.equal(exec(lom, { ...plan.request, id: "a2" }).error.code, "SELECTION_CHANGED");
  assert.equal(fake.calls.length, 0);
});

test("an apply request without expect is rejected before any Live call", () => {
  const { fake, lom } = setup();
  const out = exec(lom, { id: "x", mode: "apply", ops: [["set_clip_name", "$selected_clip", "x"], ["readback", {}]] });
  assert.equal(out.status, "failed"); assert.match(out.error.message, /expect/);
  assert.equal(fake.calls.length, 0);
});

test("T17 > 2 user markers: refused without confirm_replace (no change); confirmed replaces them", () => {
  const { fake, clip, lom } = setup();
  clip.warping = 1;
  clip.markers = [{ beat_time: 0, sample_time: 0 }, { beat_time: 4, sample_time: 2.1 }, { beat_time: 8, sample_time: 4 }, { beat_time: 32, sample_time: 16.75 }];
  const analyzed = analyzedOf(clip);
  const p = planApply({ result: GREEN, analyzed, id: "a1" });
  assert.equal(p.needsConfirm, true);
  assert.equal(exec(lom, p.request).error.code, "NEEDS_CONFIRM");
  assert.equal(fake.calls.length, 0);
  const q = planApply({ result: GREEN, analyzed, id: "a2", confirmReplace: true });
  const out = exec(lom, q.request);
  assert.equal(out.status, "applied", JSON.stringify(out.error));
  assert.deepEqual(clip.markers, GREEN.warp.markers);
});

test("T58 readback mismatch: Apply failed, clip red with ' !'", () => {
  const { clip, lom } = setup({ minMarkers: 4 });   // Live refuses to drop to the planned set
  clip.warping = 1;
  const p = planApply({ result: GREEN, analyzed: analyzedOf(clip), id: "a1", confirmReplace: true });
  const out = exec(lom, p.request);
  assert.equal(out.status, "failed");
  assert.equal(out.error.code, "WARP_FAILED");
  assert.match(clip.name, / !$/);
  assert.equal(clip.color_index, 14);
});

// ------------------------------------------------------------------ orphan cleanup (A4, T72)
test("T72 cleanup renames the empty track of a failed insert to '? capture failed' and colours it red; deletes nothing", () => {
  const fake = new FakeLive({ files: FILES });
  fake.newTrack("Artist – Title");                 // the orphan: named, no clip
  const lom = loadLom(fake);
  const n = fake.tracks.length;
  const out = exec(lom, { id: "o1", mode: "cleanup", ops: [["flag_orphan_track", "Artist – Title"]] });
  assert.equal(out.status, "cleaned", JSON.stringify(out.error));
  assert.equal(out.orphan.flagged, 1);
  assert.equal(fake.tracks.length, n);
  assert.equal(fake.tracks.at(-1).name, "? capture failed");
  assert.equal(fake.tracks.at(-1).color, 0xff3636);
  assert.ok(fake.calls.every((c) => c.kind === "set" && c.role === "track"));
});

test("T72 cleanup never touches a track that holds a clip, or another name; picks only the last match", () => {
  const fake = new FakeLive({ files: FILES });
  const full = fake.newTrack("Artist – Title");
  fake.putClip(full, 0, P);
  const empty1 = fake.newTrack("Artist – Title");
  const empty2 = fake.newTrack("Artist – Title");
  fake.newTrack("Other");
  const lom = loadLom(fake);
  exec(lom, { id: "o1", mode: "cleanup", ops: [["flag_orphan_track", "Artist – Title"]] });
  assert.equal(full.name, "Artist – Title");
  assert.equal(empty1.name, "Artist – Title");
  assert.equal(empty2.name, "? capture failed");
  const none = exec(lom, { id: "o2", mode: "cleanup", ops: [["flag_orphan_track", "Nobody – Nothing"]] });
  assert.equal(none.status, "cleaned"); assert.equal(none.orphan.flagged, 0);
});

test("cleanup mode is whitelisted: one op only; flag_orphan_track is refused in insert/apply mode", () => {
  const fake = new FakeLive({ files: FILES });
  const lom = loadLom(fake);
  assert.notEqual(lom.ctx.validate({ mode: "cleanup", ops: [["flag_orphan_track", "a"], ["flag_orphan_track", "b"]] }), null);
  assert.notEqual(lom.ctx.validate({ mode: "cleanup", ops: [["create_audio_track"]] }), null);
  assert.notEqual(lom.ctx.validate({ mode: "cleanup", ops: [["set_clip_name", "$clip", "x"]] }), null);
  assert.notEqual(lom.ctx.validate({ mode: "insert", ops: [["flag_orphan_track", "a"]] }), null);
  assert.notEqual(lom.ctx.validate({ mode: "apply", expect: { clip_id: 1, file_path: "/a" }, ops: [["flag_orphan_track", "a"]] }), null);
  assert.equal(lom.ctx.validate({ mode: "cleanup", ops: [["flag_orphan_track", "a"]] }), null);
});
