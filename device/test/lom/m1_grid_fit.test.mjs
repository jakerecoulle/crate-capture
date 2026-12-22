// M1 grid fit on the device: the service's real capture.insert payloads for generated click WAVs
// (m1_events.json, written by service/tests/integration/pipeline/test_m1_grid_fit.py) go through
// plan.mjs -> lom.js on FakeLive. Asserted from Live's own readback: start/end/loop markers and warp
// markers within 1 ms of the true downbeats; non-green BPM is never looped or cut.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FakeLive, loadLom } from "./fake_lom.mjs";
import { planInsert, validateInsert } from "../../src/node/plan.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const FX = JSON.parse(fs.readFileSync(path.join(here, "m1_events.json"), "utf8"));
const MS = 0.001;

const ev = (payload, seq = 1) => ({ seq, type: "capture.insert", capture_id: `c${seq}`, payload });
const clone = (o) => JSON.parse(JSON.stringify(o));

// sample time (s) of a beat along Live's warp markers (the reported tail pseudo-marker excluded)
function beatToS(markers, beat) {
  for (let i = 1; i < markers.length; i++) {
    const a = markers[i - 1], b = markers[i];
    if (beat <= b.beat_time || i === markers.length - 1) {
      return a.sample_time + (beat - a.beat_time) * (b.sample_time - a.sample_time) / (b.beat_time - a.beat_time);
    }
  }
  throw new Error("no markers");
}

function insert(name, { fakeOpts = {}, payload = null } = {}) {
  const fx = FX[name];
  const p = payload ?? clone(fx.payload);
  const fake = new FakeLive({ files: { [p.clip_path]: { lengthSec: p.clip_len_s } }, ...fakeOpts });
  const plan = planInsert(ev(p));
  assert.ok(plan.ok, JSON.stringify(plan.error));
  const lom = loadLom(fake);
  lom.send("exec", JSON.stringify(plan.request));
  assert.equal(lom.results.length, 1);
  const track = fake.tracks[fake.tracks.length - 1];
  return { res: lom.results[0], plan, fake, clip: track.slots[0].clip, fx };
}

const real = (rb) => rb.warp_markers.filter((m) => m !== rb.tail_marker &&
  !(rb.tail_marker && Math.abs(m.beat_time - rb.tail_marker.beat_time) < 1e-9));

for (const name of Object.keys(FX).filter((n) => FX[n].payload.warp.region.looping)) {
  test(`M1 ${name}: cropped to ${FX[name].truth.bars} bars from the downbeat, looped, markers within 1 ms`, () => {
    const { res, clip, fx } = insert(name);
    assert.equal(res.status, "inserted", JSON.stringify(res.error));
    const rb = res.readback, t = fx.truth, bpb = fx.beats_per_bar;
    assert.equal(rb.clip_name, fx.payload.warp.region.octave ? `${fx.bpm} BPM (or ${2 * fx.bpm})` : `${fx.bpm} BPM`);
    if (fx.payload.warp.region.octave) assert.equal(res.octave.chosen, fx.bpm);   // FakeLive set tempo 120 -> 90
    assert.equal(rb.region.looping, 1);
    const mk = real(rb);
    assert.ok(mk.length >= 2, "at least 2 warp markers (S2)");
    // start marker = loop start = beat 0 = the true first downbeat
    assert.equal(rb.region.start_marker, 0);
    assert.equal(rb.region.loop_start, 0);
    assert.ok(Math.abs(beatToS(mk, 0) - t.anchor_s) < MS, `start ${beatToS(mk, 0)} vs ${t.anchor_s}`);
    // end marker = loop end = the last whole bar (power of two) that fits
    assert.equal(rb.region.loop_end, t.bars * bpb);
    assert.equal(rb.region.end_marker, t.bars * bpb);
    const endS = beatToS(mk, rb.region.loop_end);
    assert.ok(Math.abs(endS - t.end_s) < MS, `loop end ${endS} vs ${t.end_s}`);
    assert.ok(endS <= t.clip_len_s, "the loop never passes the end of the audio");
    assert.equal(t.bars & (t.bars - 1), 0, "a power of two");
    assert.ok(t.anchor_s + 2 * t.bars * (bpb * 60 / fx.bpm) > t.clip_len_s, "and the largest one that fits");
    // every bar line lands on a true downbeat
    for (let n = 0; n <= t.bars; n++) {
      assert.ok(Math.abs(beatToS(mk, n * bpb) - (t.anchor_s + n * bpb * 60 / fx.bpm)) < MS, `bar ${n}`);
    }
    // the set tempo plays it: warping on, the markers' tempo is the name's
    assert.equal(rb.warping, 1);
    const eff = 60 * (mk[mk.length - 1].beat_time - mk[0].beat_time) / (mk[mk.length - 1].sample_time - mk[0].sample_time);
    assert.ok(Math.abs(eff / fx.bpm - 1) < 0.001, `effective ${eff}`);
    assert.equal(clip.looping, 1);
  });
}

for (const name of Object.keys(FX).filter((n) => !FX[n].payload.warp.region.looping)) {
  test(`M1 R1 ${name}: BPM not green -> inserted with ?, never looped, nothing cut`, () => {
    const { res, fx } = insert(name);
    assert.equal(res.status, "inserted", JSON.stringify(res.error));
    const rb = res.readback;
    assert.ok(rb.clip_name.includes("?"));
    assert.equal(rb.color_index, 59);   // yellow
    assert.equal(rb.region.looping, 0);
    const mk = real(rb);
    assert.ok(Math.abs(beatToS(mk, rb.region.start_marker)) < MS, "start marker at the file start");
    assert.ok(Math.abs(beatToS(mk, rb.region.end_marker) - fx.truth.clip_len_s) < 0.002, "end marker at the file end");
  });
}

test("M1 a clip Live created looped with the loop past the new end: the order-safe set still lands", () => {
  // initial loop/start/end at beats 100..200: setting loop_start 0 first is fine, end 64 first would be refused
  const name = "click_120";
  const p = clone(FX[name].payload);
  const fake = new FakeLive({ files: { [p.clip_path]: { lengthSec: p.clip_len_s } }, autoBeats: 400 });
  const orig = fake.putClip.bind(fake);
  fake.putClip = (...a) => { const c = orig(...a); Object.assign(c, { loop_start: 100, loop_end: 200, start_marker: 100, end_marker: 200 }); return c; };
  const lom = loadLom(fake);
  lom.send("exec", JSON.stringify(planInsert(ev(p)).request));
  const res = lom.results[0];
  assert.equal(res.status, "inserted", JSON.stringify(res.error));
  assert.deepEqual([res.readback.region.loop_start, res.readback.region.loop_end], [0, 64]);
});

test("M1 Live refuses the region: loud WARP_FAILED (red, !), never a silent unlooped green", () => {
  const { res, clip } = insert("click_120", { fakeOpts: { refuseRegion: true } });
  assert.equal(res.status, "failed");
  assert.equal(res.error.code, "WARP_FAILED");
  assert.ok(clip.name.endsWith(" !"));
  assert.equal(clip.color_index, 14);
});

test("M1 warp none: looping is turned off, no beats set", () => {
  const p = clone(FX.click_120_short.payload);
  p.warp = { mode: "none" };
  p.level = "red"; p.color_rgb = 0xff3636; p.clip_name = "?? BPM !"; p.reasons = ["NO_BEATS"];
  const { res, plan, clip } = insert("click_120_short", { payload: p });
  assert.deepEqual(plan.request.ops.find((o) => o[0] === "set_clip_region")[2], { looping: 0 });
  assert.equal(res.status, "inserted", JSON.stringify(res.error));
  assert.equal(clip.looping, 0);
});

test("M1 plan rejects a region that would cut on a wrong grid or past the audio", () => {
  const code = (mut) => { const p = clone(FX.click_120.payload); mut(p); return validateInsert(ev(p))?.code ?? null; };
  assert.equal(code(() => {}), null);
  assert.equal(code((p) => { p.warp.region.end_beat = 1000; p.warp.region.bars = 250; }), "INVALID_EVENT");   // past the audio
  assert.equal(code((p) => { p.warp.region.bars = 8; }), "INVALID_EVENT");                                  // wrong bar count
  assert.equal(code((p) => { p.warp.region.start_beat = 1; }), "INVALID_EVENT");                            // not at the downbeat
  assert.equal(code((p) => { p.warp.region.cropped = false; }), "INVALID_EVENT");
  const u = (mut) => { const p = clone(FX.click_120_short.payload); mut(p); return validateInsert(ev(p))?.code ?? null; };
  assert.equal(u(() => {}), null);
  assert.equal(u((p) => { p.warp.region.start_beat = p.warp.markers[0].beat_time + 0.5; }), "INVALID_EVENT"); // would cut the head
  assert.equal(u((p) => { p.warp.region.start_beat = -0.45; }), "INVALID_EVENT");                           // Live refuses it
  // an older payload without region still plans (no region op: Live's default)
  const p = clone(FX.click_120.payload); delete p.warp.region;
  assert.ok(!planInsert(ev(p)).request.ops.some((o) => o[0] === "set_clip_region"));
});

test("M1 lom.js: set_clip_region is insert-only, after the markers, once", () => {
  const lom = loadLom(new FakeLive());
  const base = planInsert(ev(clone(FX.click_120.payload))).request;
  assert.equal(lom.ctx.validate(base), null);
  const ops = base.ops.filter((o) => o[0] !== "set_clip_region");
  const reg = base.ops.find((o) => o[0] === "set_clip_region");
  const iMark = ops.findIndex((o) => o[0] === "add_warp_marker");
  const early = [...ops.slice(0, iMark), reg, ...ops.slice(iMark)];
  assert.match(String(lom.ctx.validate({ ...base, ops: early })), /add_warp_marker after set_clip_region|needs the warp markers/);
  const twice = [...base.ops.slice(0, -1), reg, base.ops[base.ops.length - 1]];
  assert.match(String(lom.ctx.validate({ ...base, ops: twice })), /at most one set_clip_region/);
  const apply = { id: "a", mode: "apply", expect: { clip_id: 5, file_path: "/x.wav" },
    ops: [["set_clip_region", "$selected_clip", { looping: 0 }], ["readback", {}]] };
  assert.match(String(lom.ctx.validate(apply)), /not allowed in apply/);
  const bad = base.ops.map((o) => (o[0] === "set_clip_region" ? [o[0], o[1], { looping: 1 }] : o));
  assert.match(String(lom.ctx.validate({ ...base, ops: bad })), /a loop needs/);
});

// Leader ruling: an octave-only doubt warps at the octave nearest the set tempo (by ratio: the split is
// at 127.3 = 90 x sqrt 2); bar lines hold both ways.
for (const [setTempo, want] of [[120, 90], [170, 180], [125, 90], [130, 180], [60, 90]]) {
  test(`M1 octave doubt click_90, set at ${setTempo} -> warped at ${want}; even bars; markers within 1 ms`, () => {
    const { res, fx } = insert("click_90", { fakeOpts: { tempo: setTempo } });
    assert.equal(res.status, "inserted", JSON.stringify(res.error));
    assert.equal(res.octave.chosen, want);
    const rb = res.readback, t = fx.truth, f = want / 90;
    const mk = real(rb);
    const eff = 60 * (mk[mk.length - 1].beat_time - mk[0].beat_time) / (mk[mk.length - 1].sample_time - mk[0].sample_time);
    assert.ok(Math.abs(eff / want - 1) < 0.001, `effective ${eff}`);
    assert.equal(rb.region.looping, 1);
    assert.equal(rb.region.loop_start, 0);
    assert.equal(rb.region.loop_end, t.bars * 4 * f);
    assert.equal(t.bars % 2, 0);
    assert.ok(Math.abs(beatToS(mk, 0) - t.anchor_s) < MS);
    assert.ok(Math.abs(beatToS(mk, rb.region.loop_end) - t.end_s) < MS, "same loop end in seconds either way");
    // every bar line of the reading Live uses falls on a true beat-grid bar (lower-octave bars = 2 upper bars)
    for (let n = 0; n <= t.bars * f; n++) {
      assert.ok(Math.abs(beatToS(mk, n * 4) - (t.anchor_s + n * 4 * 60 / want)) < MS, `bar ${n}`);
    }
    assert.equal(rb.clip_name, "90 BPM (or 180)");
    assert.equal(rb.color_index, 59);   // stays yellow
  });
}

test("M1 octave: plan carries it; lom.js refuses a malformed one", () => {
  const p = clone(FX.click_90.payload);
  assert.deepEqual(planInsert(ev(p)).request.octave, { low: 90, high: 180 });
  const odd = clone(p); odd.warp.region.bars = 7; odd.warp.region.end_beat = 28;
  assert.equal(validateInsert(ev(odd))?.code, "INVALID_EVENT");
  const lom = loadLom(new FakeLive());
  const req = planInsert(ev(p)).request;
  assert.match(String(lom.ctx.validate({ ...req, octave: { low: 90, high: 170 } })), /octave/);
});
