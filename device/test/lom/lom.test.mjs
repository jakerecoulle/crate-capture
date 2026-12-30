// lom.js v2 on FakeLive (pragmatist §8): whitelist, guard, position, unwarp readback, R3 readback, dedupe,
// CLIP_CREATE_FAILED flags our own track, RECORDING refuses before any mutation, status mode.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeLive, loadLom } from "./fake_lom.mjs";

const WAV = "/drops/2026-12/0190/Tab title.wav";
const files = { [WAV]: { lengthSec: 4 }, "/other.wav": { lengthSec: 2 } };

function insertReq(pos = 16, { id = "d1", path = WAV, find = true } = {}) {
  const ops = [];
  if (find) ops.push(["find_arrangement_clip_by_path", path]);
  ops.push(["create_audio_track"], ["create_arrangement_clip", "$track", pos, path], ["set_unwarped", "$clip"], ["readback", {}]);
  return { id, mode: "insert", ops };
}
function run(fake, req) {
  const h = loadLom(fake);
  h.send("exec", JSON.stringify(req));
  assert.equal(h.results.length, 1);
  return { res: h.results[0], h };
}

test("insert: new track at the end, clip at the beat, warping 0 and looping 0 read back, others unchanged", () => {
  const fake = new FakeLive({ files, existingTracks: 3, existingClips: 2 });
  const before = JSON.parse(fake.snapshot()).slice(0, 3);
  const { res } = run(fake, insertReq(64));
  assert.equal(res.status, "ok", JSON.stringify(res.error));
  assert.equal(fake.tracks.length, 4);
  const rb = res.readback;
  assert.equal(rb.track_index, 3);
  assert.equal(rb.start_beat, 64);
  assert.equal(rb.warping, 0);
  assert.equal(rb.looping, 0);
  assert.equal(rb.file_path, WAV);
  assert.equal(rb.others_unchanged, true);
  assert.equal(rb.arranger_visible, true);
  assert.deepEqual(JSON.parse(fake.snapshot()).slice(0, 3), before);
  assert.deepEqual(res.song.sig, [4, 4]);
  // D3: no rename, no colour; the clip is named after the file
  assert.ok(!fake.calls.some((c) => c.name === "name" || c.name === "color"));
  assert.equal(fake.tracks[3].arr[0].name, "Tab title");
});

test("position 'playhead' = current_song_time at insert; clamped to [0, 1576800]", () => {
  const fake = new FakeLive({ files, songTime: 37.5 });
  assert.equal(run(fake, insertReq("playhead")).res.readback.start_beat, 37.5);
  const f2 = new FakeLive({ files });
  assert.equal(run(f2, insertReq(-5)).res.readback.start_beat, 0);
  const f3 = new FakeLive({ files });
  assert.equal(run(f3, insertReq(9e9)).res.readback.start_beat, 1576800);
});

test("auto-warp from prefs is undone; warping that never clears -> WARP_STUCK, clip kept, track not flagged", () => {
  const ok = run(new FakeLive({ files, autoWarp: true, warpingDelayMs: 300 }), insertReq());
  assert.equal(ok.res.status, "ok");
  assert.equal(ok.res.readback.warping, 0);
  const fake = new FakeLive({ files, warpingNever: true });
  const { res } = run(fake, insertReq());
  assert.equal(res.status, "error");
  assert.equal(res.error.code, "WARP_STUCK");
  assert.equal(fake.tracks.at(-1).arr.length, 1, "clip kept");
  assert.notEqual(fake.tracks.at(-1).name, "? capture failed");
  const f2 = new FakeLive({ files, loopingNever: true, initialLooping: 1 });
  assert.equal(run(f2, insertReq()).res.error.code, "WARP_STUCK");
});

test("returned id 0 (Live < 12.2.13): the clip is still found by the arrangement_clips diff", () => {
  const { res } = run(new FakeLive({ files, returnsClipId: false }), insertReq());
  assert.equal(res.status, "ok");
  assert.ok(res.readback.clip_id > 0);
});

test("duplicate: the same path already in the arrangement -> no new track", () => {
  const fake = new FakeLive({ files });
  run(fake, insertReq(8));
  const n = fake.tracks.length, calls = fake.calls.length;
  const { res } = run(fake, insertReq(99, { id: "d2" }));
  assert.equal(res.status, "duplicate");
  assert.equal(fake.tracks.length, n);
  assert.equal(fake.calls.length, calls, "no mutation on duplicate");
  assert.equal(res.readback.start_beat, 8);
  assert.equal(res.readback.track_index, n - 1);
});

test("CLIP_CREATE_FAILED: Live refuses the file -> our empty track flagged red, nothing deleted", () => {
  const fake = new FakeLive({ files, clipCreateError: "file is not audio" });
  const { res } = run(fake, insertReq());
  assert.equal(res.error.code, "CLIP_CREATE_FAILED");
  assert.match(res.error.message, /not audio/);
  const t = fake.tracks.at(-1);
  assert.equal(t.name, "? capture failed");
  assert.equal(t.color, 0xff3636);
  assert.equal(res.flagged_track, "? capture failed");
  assert.equal(fake.tracks.length, 3);
  // missing file: Live returns without a clip
  const f2 = new FakeLive({ files });
  const r2 = run(f2, insertReq(0, { path: "/missing.wav" })).res;
  assert.equal(r2.error.code, "CLIP_CREATE_FAILED");
});

test("RECORDING: arrangement record + playing -> refused before any mutation", () => {
  const fake = new FakeLive({ files, playing: true, recordMode: 1 });
  const { res } = run(fake, insertReq());
  assert.equal(res.error.code, "RECORDING");
  assert.equal(fake.calls.length, 0);
  assert.equal(fake.tracks.length, 2);
  // record_mode on but stopped: fine
  assert.equal(run(new FakeLive({ files, recordMode: 1 }), insertReq()).res.status, "ok");
});

test("TRACKS_CHANGED: a foreign track changing during the insert is caught by the readback", () => {
  const fake = new FakeLive({ files, warpingDelayMs: 150 });
  const h = loadLom(fake);
  fake.schedule(() => { fake.putArrangementClip(fake.tracks[0], "/x.wav", 0, { lengthSec: 1 }); }, 50);
  h.send("exec", JSON.stringify(insertReq()));
  assert.equal(h.results[0].error.code, "TRACKS_CHANGED");
  assert.equal(h.results[0].readback.others_unchanged, false);
});

test("whitelist and validation: unknown ops, v1 ops, refs before use, relative paths, order", () => {
  const fake = new FakeLive({ files });
  const bad = (req) => { const { res } = run(fake, req); assert.equal(res.status, "error"); return res.error; };
  assert.equal(bad({ id: "x", ops: [["delete_track", 0]] }).code, "OP_NOT_ALLOWED");
  for (const v1 of ["set_warping", "add_warp_marker", "set_clip_region", "set_clip_color", "create_audio_clip"]) {
    assert.equal(bad({ id: "x", ops: [[v1, "$clip", 1]] }).code, "OP_NOT_ALLOWED", v1);
  }
  assert.equal(bad({ id: "x", mode: "apply", ops: [["create_audio_track"]] }).code, "INVALID_OPS");
  assert.equal(bad({ id: "x", ops: [["create_arrangement_clip", "$track", 0, WAV]] }).code, "INVALID_OPS");
  assert.equal(bad({ id: "x", ops: [["create_audio_track"], ["create_arrangement_clip", "$track", 0, "rel.wav"], ["set_unwarped", "$clip"]] }).code, "INVALID_OPS");
  assert.equal(bad({ id: "x", ops: [["create_audio_track"], ["create_arrangement_clip", "$track", 0, WAV]] }).code, "INVALID_OPS", "needs set_unwarped");
  assert.equal(bad({ id: "x", ops: [["create_audio_track"], ["find_arrangement_clip_by_path", WAV]] }).code, "INVALID_OPS");
  assert.equal(bad({ id: "x", ops: [["create_audio_track"], ["create_audio_track"]] }).code, "INVALID_OPS");
  assert.equal(bad({ id: "x", ops: [["find_arrangement_clip_by_path", WAV], ["create_audio_track"], ["create_arrangement_clip", "$track", 0, "/other.wav"], ["set_unwarped", "$clip"]] }).code, "INVALID_OPS");
  assert.equal(bad({ id: "x", ops: [["song_status"]] }).code, "INVALID_OPS", "song_status only in status mode");
  assert.equal(bad({ ops: [["create_audio_track"]] }).code, "INVALID_OPS", "id required");
  assert.equal(fake.calls.length, 0);
});

test("guard: lom.js can only mutate what this request created", () => {
  const fake = new FakeLive({ files });
  const h = loadLom(fake);
  const ex = { trackOwned: false, trackId: 0, clipOwned: false, clipId: 0 };
  const foreign = new h.ctx.LiveAPI("live_set tracks 0");
  assert.throws(() => h.ctx.mutSet(ex, "track", foreign, "name", "x"), (e) => e.code === "GUARDRAIL");
  assert.throws(() => h.ctx.mutCall(ex, "track", foreign, "create_audio_clip", [WAV, 0]), (e) => e.code === "GUARDRAIL");
  assert.throws(() => h.ctx.mutCall(ex, "song", new h.ctx.LiveAPI("live_set"), "create_audio_track", [0]), (e) => e.code === "GUARDRAIL");
  assert.throws(() => h.ctx.mutSet(ex, "track", foreign, "mute", 1), (e) => e.code === "GUARDRAIL");
  assert.equal(fake.calls.length, 0);
});

test("status mode: transport, tempo, sig, song_beats, arranger_visible; no mutation", () => {
  const fake = new FakeLive({ files, tempo: 128, sig: [6, 8], songTime: 12, arrangerVisible: false });
  const { res } = run(fake, { id: "s", mode: "status", ops: [["song_status"]] });
  assert.equal(res.status, "ok");
  assert.deepEqual(res.song, { tempo: 128, sig: [6, 8], playing: false, song_beats: 12, record_mode: 0, tracks: 2, arranger_visible: false });
  assert.equal(fake.calls.length, 0);
});

test("queue: two inserts of one path in a row -> ok then duplicate (one track)", () => {
  const fake = new FakeLive({ files });
  const h = loadLom(fake);
  h.ctx.exec(JSON.stringify(insertReq(0, { id: "a" })));
  h.ctx.exec(JSON.stringify(insertReq(0, { id: "b" })));
  fake.runAll();
  assert.deepEqual(h.results.map((r) => r.status), ["ok", "duplicate"]);
  assert.equal(fake.tracks.length, 3);
});

test("snapshot ignores names and session clips (no false TRACKS_CHANGED from Session recording or a rename)", () => {
  const fake = new FakeLive({ files, warpingDelayMs: 150 });
  const h = loadLom(fake);
  fake.schedule(() => { fake.tracks[0].name = "renamed"; fake.putClip(fake.tracks[1], 0, WAV); }, 50);
  h.send("exec", JSON.stringify(insertReq()));
  assert.equal(h.results[0].status, "ok", JSON.stringify(h.results[0].error));
});

test("B1: Live reports the path in NFD -> readback passes and the retry dedupes (no second track)", () => {
  const nfc = "/drops/2026-12/0190a1b2-c3d4-7e5f-8a9b-000000000001/Café del Mar.wav";
  const fake = new FakeLive({ files: { [nfc]: { lengthSec: 3 } } });
  const h = loadLom(fake);
  const orig = fake.putArrangementClip.bind(fake);
  fake.putArrangementClip = (t, p, b, f) => { const c = orig(t, p, b, f ?? fake.files[p]); if (c) c.file_path = p.normalize("NFD"); return c; };
  h.send("exec", JSON.stringify(insertReq(0, { path: nfc })));
  assert.equal(h.results[0].status, "ok", JSON.stringify(h.results[0].error));
  h.send("exec", JSON.stringify(insertReq(0, { id: "d2", path: nfc })));
  assert.equal(h.results[1].status, "duplicate");
  assert.equal(fake.tracks.length, 3);
  assert.ok(h.ctx.samePath("/a/0190a1b2-c3d4-7e5f-8a9b-000000000001/x.wav", "/private/a/0190a1b2-c3d4-7e5f-8a9b-000000000001/y.wav"), "same drop folder");
  assert.ok(!h.ctx.samePath("/a/b/x.wav", "/a/c/x.wav"));
});

test("READBACK_MISMATCH: the clip lands elsewhere than asked -> error with the readback (Node stores it as placed)", () => {
  const fake = new FakeLive({ files });
  const orig = fake.putArrangementClip.bind(fake);
  fake.putArrangementClip = (t, p, b, f) => orig(t, p, b + 1, f);
  const { res } = run(fake, insertReq(8));
  assert.equal(res.error.code, "READBACK_MISMATCH");
  assert.equal(res.readback.start_beat, 9);
  assert.ok(res.readback.track_index >= 0);
  assert.notEqual(fake.tracks.at(-1).name, "? capture failed", "a placed clip's track is never flagged");
});

test("deadline: expires_at in the past, or abort <id> -> EXPIRED before any mutation", () => {
  const fake = new FakeLive({ files });
  const { res } = run(fake, { ...insertReq(), expires_at: Date.now() - 1 });
  assert.equal(res.error.code, "EXPIRED");
  assert.equal(fake.calls.length, 0);
  const h = loadLom(fake);
  h.ctx.abort("late1");
  h.send("exec", JSON.stringify(insertReq(0, { id: "late1" })));
  assert.equal(h.results[0].error.code, "EXPIRED");
  assert.equal(fake.calls.length, 0);
  assert.equal(fake.tracks.length, 2);
});

test("queue: a request that throws outside the executor answers EXEC_CRASHED and the queue keeps going", () => {
  const fake = new FakeLive({ files });
  const h = loadLom(fake);
  const real = h.ctx.runRequest;
  let n = 0;
  h.ctx.runRequest = (req, done) => { if (n++ === 0) throw new Error("boom"); return real(req, done); };
  h.ctx.exec(JSON.stringify({ id: "s1", mode: "status", ops: [["song_status"]] }));
  h.ctx.exec(JSON.stringify({ id: "s2", mode: "status", ops: [["song_status"]] }));
  fake.runAll();
  assert.deepEqual(h.results.map((r) => [r.id, r.error?.code ?? r.status]), [["s1", "EXEC_CRASHED"], ["s2", "ok"]]);
});

test("reuse_track: a foreign track id, or a track that is no longer our flagged one -> a new track", () => {
  const fake = new FakeLive({ files });
  const reuse = (id) => ({ id: "r" + id, ops: [["find_arrangement_clip_by_path", WAV], ["reuse_track", id, "x", 0], ["create_arrangement_clip", "$track", 0, WAV], ["set_unwarped", "$clip"], ["readback", {}]] });
  const foreign = fake.tracks[0];
  const { res } = run(fake, reuse(foreign.id));
  assert.equal(res.status, "ok"); assert.equal(res.reused_track, false);
  assert.equal(fake.tracks.length, 3); assert.equal(foreign.name, "1 Audio");
  // named "? capture failed" by the user but not red: not ours
  const f2 = new FakeLive({ files });
  f2.tracks[1].name = "? capture failed";
  const r2 = run(f2, reuse(f2.tracks[1].id)).res;
  assert.equal(r2.reused_track, false);
  assert.equal(f2.tracks[1].name, "? capture failed");
});
