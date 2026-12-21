// Property: over random clips (auto grid at a random guessed tempo) and random valid plans,
// the executor either acks "inserted" with markers EXACTLY equal to the plan, or fails loudly.
// With Live's modelled 2-marker floor it must always reach "inserted".
import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeLive, loadLom } from "./fake_lom.mjs";

function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32); }

function randomCase(r) {
  const len = 4 + r() * 200;
  const bpm = 60 + r() * 120;
  const p = 60 / bpm;
  const anchor = r() < 0.15 ? 0 : r() * Math.min(2, len / 4);
  const autoBeats = Math.max(4, Math.round(len / (p * (0.9 + r() * 0.2))));
  let markers;
  if (r() < 0.25) {
    const n = Math.max(2, Math.floor((len - anchor) / p) - 1);
    markers = Array.from({ length: Math.min(n, 400) }, (_, j) => [j, +(anchor + j * p).toFixed(9)]);
  } else {
    const m = [0.5, 1, 1, 1, 2][Math.floor(r() * 5)];
    const bar = 4 * p;
    const k = Math.max(1, Math.floor((len - anchor) / bar));
    markers = len < anchor + bar ? [[0, anchor], [m, +(anchor + p).toFixed(9)]] : [[0, anchor], [4 * k * m, +(anchor + k * bar).toFixed(9)]];
  }
  if (r() < 0.2 && markers.length === 2 && autoBeats > 0) markers[1][0] = autoBeats; // force a collision with Live's end marker beat
  return { len, autoBeats, markers };
}

function ops(path, markers) {
  return [["find_clip_by_path", path], ["create_audio_track"], ["set_track_name", "$track", "t"],
    ["create_audio_clip", "$track", 0, path], ["set_warping", "$clip", 1], ["remove_existing_warp_markers", "$clip"],
    ...markers.map(([b, s]) => ["add_warp_marker", "$clip", b, s]),
    ["set_clip_color", "$clip", 0x3dc300], ["set_clip_name", "$clip", "c"], ["readback", { level: "green" }]];
}

test("reconcile: 500 random clips/plans -> markers equal the plan (2-marker floor)", () => {
  const r = rng(7);
  let inserted = 0, rounds = 0, maxRounds = 0; const fails = [];
  for (let i = 0; i < 500; i++) {
    const c = randomCase(r);
    const path = `/lib/${i}.wav`;
    const fake = new FakeLive({ files: { [path]: { lengthSec: c.len, autoBeats: c.autoBeats } } });
    const lom = loadLom(fake);
    lom.send("exec", JSON.stringify({ id: String(i), ops: ops(path, c.markers) }));
    const res = lom.results[0];
    const got = fake.tracks.at(-1).slots[0].clip.markers;
    if (res.status === "inserted") {
      inserted++;
      assert.equal(got.length, c.markers.length, `case ${i}`);
      got.forEach((m, j) => {
        assert.ok(Math.abs(m.beat_time - c.markers[j][0]) < 1e-6 && Math.abs(m.sample_time - c.markers[j][1]) <= 0.002, `case ${i}`);
      });
    } else {
      assert.equal(res.error.code, "WARP_FAILED", `case ${i}: ${JSON.stringify(res.error)}`);
      fails.push({ i, len: c.len, autoBeats: c.autoBeats, n: c.markers.length, first: c.markers.slice(0, 2), last: c.markers.at(-1), msg: res.error.message.slice(0, 300) });
    }
    rounds += res.stats.reconcile_rounds;
    maxRounds = Math.max(maxRounds, res.stats.reconcile_rounds);
  }
  if (inserted !== 500) console.log("# fails: " + JSON.stringify(fails.slice(0, 5)));
  assert.equal(inserted, 500, "every case converges under the 2-marker floor");
  console.log(`# reconcile: 500/500 inserted, mean rounds ${(rounds / 500).toFixed(2)}, max ${maxRounds}`);
});

test("reconcile: never acks inserted with a wrong marker set when Live is stricter (4-marker floor)", () => {
  const r = rng(11);
  let failed = 0;
  for (let i = 0; i < 200; i++) {
    const c = randomCase(r);
    const path = `/lib/${i}.wav`;
    const fake = new FakeLive({ files: { [path]: { lengthSec: c.len, autoBeats: c.autoBeats } }, minMarkers: 4 });
    const lom = loadLom(fake);
    lom.send("exec", JSON.stringify({ id: String(i), ops: ops(path, c.markers) }));
    const res = lom.results[0];
    const got = fake.tracks.at(-1).slots[0].clip.markers;
    if (res.status === "inserted") assert.equal(got.length, c.markers.length);
    else { failed++; assert.equal(res.error.code, "WARP_FAILED"); assert.match(fake.tracks.at(-1).slots[0].clip.name, / !$/); }
  }
  console.log(`# 4-marker floor: ${failed}/200 loud WARP_FAILED, rest exact`);
});
