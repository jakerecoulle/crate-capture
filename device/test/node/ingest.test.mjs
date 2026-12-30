// ingest.mjs with the real lom.js on FakeLive: naming, bar maths, placed shape, position rule D4, idempotency
// and retry storage (leader ruling), FIFO gap, RECORDING wait, LIVE_BUSY, CLIP_CREATE_FAILED -> reuse_track,
// SILENT/TOO_LONG/BAD_AUDIO, afconvert, stale drops (D5).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { FakeLive, loadLom } from "../lom/fake_lom.mjs";
import { createIngest, friendlyName, barOf, monthOf } from "../../src/node/ingest.mjs";
import { createLomBridge } from "../../src/node/lombridge.mjs";
import { parseWav, tone, encodeWav } from "../../src/node/wavio.mjs";

const ID = (n) => `0190a1b2-c3d4-7e5f-8a9b-${String(n).padStart(12, "0")}`;

function world(fakeOpts = {}, ingestOpts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ingest-"));
  const fake = new FakeLive({
    resolveFile: (p) => { try { const i = parseWav(fs.readFileSync(p)); return { lengthSec: i.frames / i.sampleRate }; } catch { return null; } },
    ...fakeOpts,
  });
  const h = loadLom(fake);
  let last = null;
  h.ctx.outlet = (_n, a, v) => { if (a === "/lom/result") last = JSON.parse(v); };
  const lom = {
    reqs: [], hang: false, times: [],
    exec(req) {
      this.reqs.push(req);
      if (req.mode === "insert") this.times.push(Date.now());
      if (this.hang) return Promise.resolve({ id: req.id, status: "error", timed_out: true });
      h.ctx.exec(JSON.stringify(req)); fake.runAll();
      return Promise.resolve(last);
    },
  };
  const states = [];
  const ing = createIngest({ root, lom, gapMs: 0, recordPollMs: 5, onState: (e) => states.push(e.state), ...ingestOpts });
  const file = (buf) => { const p = path.join(root, `in-${Math.random()}.part`); fs.writeFileSync(p, buf); return p; };
  const drop = (n, buf = tone({ seconds: 2, dbfs: -20, padSilenceS: 0.5 }), extra = {}) =>
    ({ drop_id: ID(n), source: "chrome", title: "Some Tab — YouTube", created_at: Date.now(), file: file(buf), pos_policy: "insert_marker", ...extra });
  return { root, fake, h, lom, ing, drop, states, file };
}
const inserts = (lom) => lom.reqs.filter((r) => r.mode === "insert");

test("friendlyName: slashes, control chars, emoji kept, long titles cut, empty -> Capture", () => {
  assert.equal(friendlyName("AC/DC: Back in Black"), "AC-DC- Back in Black");
  assert.equal(friendlyName("  bad\u0000name\n "), "bad name");
  assert.equal(friendlyName("🔥 Fire 🔥"), "🔥 Fire 🔥");
  assert.equal(Array.from(friendlyName("x".repeat(200))).length, 100);
  assert.ok(Buffer.byteLength(friendlyName("🔥".repeat(200)) + ".wav") <= 240);
  assert.equal(friendlyName(""), "Capture");
  assert.equal(friendlyName("..."), "Capture");
  assert.equal(friendlyName(".hidden"), "hidden");
});

test("barOf: 4/4, 3/4, 6/8", () => {
  assert.equal(barOf(0, [4, 4]), 1); assert.equal(barOf(64, [4, 4]), 17); assert.equal(barOf(63.99, [4, 4]), 16);
  assert.equal(barOf(9, [3, 4]), 4); assert.equal(barOf(6, [6, 8]), 3); assert.equal(barOf(5, null), 2);
});

test("placed: contract body, trimmed file at drops/YYYY-MM/<id>/<name>.wav, new track at the end", async () => {
  const w = world({ songTime: 64, existingTracks: 6 });
  const r = await w.ing.ingest(w.drop(1));
  assert.equal(r.http, 200, JSON.stringify(r.body));
  const b = r.body;
  assert.equal(b.state, "placed");
  assert.equal(b.track_number, 7);
  assert.equal(b.bar, 17); assert.equal(b.beat_time, 64);
  assert.match(b.file_path, /\/drops\/\d{4}-\d\d\/0190a1b2-c3d4-7e5f-8a9b-000000000001\/Some Tab — YouTube\.wav$/);
  assert.ok(Math.abs(b.trimmed_ms.head - 450) <= 1 && Math.abs(b.trimmed_ms.tail - 450) <= 1);
  assert.ok(Math.abs(b.dur_s - 2.1) < 0.01);
  assert.equal(b.arranger_visible, true);
  assert.equal(r.status, "placed"); assert.equal(r.track, 7); assert.equal(r.bar, 17);   // relay.md §7 seam shape
  assert.ok(fs.existsSync(b.file_path) && !fs.existsSync(b.file_path + ".tmp"));
  assert.ok(Math.abs(parseWav(fs.readFileSync(b.file_path)).frames / 44100 - 2.1) < 0.01);
  assert.deepEqual(w.states.slice(0, 2), ["saving", "placing"]);
  assert.equal(w.states.at(-1), "done");
});

test("position rule D4: playing + X-Drop-At -> the Record beat; stopped -> playhead; no at -> playhead", async () => {
  const w = world({ playing: true, songTime: 100 });
  const r = await w.ing.ingest(w.drop(1, undefined, { pos_policy: "record_start", at_beats: 32 }));
  assert.equal(r.body.beat_time, 32);
  const w2 = world({ songTime: 12 });
  const r2 = await w2.ing.ingest(w2.drop(2, undefined, { pos_policy: "record_start", at_beats: 32 }));
  assert.equal(r2.body.beat_time, 12, "stopped: the playhead at insert");
  const w3 = world({ playing: true, songTime: 40 });
  const r3 = await w3.ing.ingest(w3.drop(3));
  assert.equal(inserts(w3.lom)[0].ops[2][2], "playhead");
  assert.ok(r3.body.beat_time >= 40);
});

test("idempotent: same id again returns the stored body, one insert; concurrent same id shares one insert", async () => {
  const w = world();
  const a = await w.ing.ingest(w.drop(1));
  const b = await w.ing.ingest(w.drop(1));
  assert.deepEqual(b.body, a.body);
  assert.equal(inserts(w.lom).length, 1);
  const [c, d] = await Promise.all([w.ing.ingest(w.drop(2)), w.ing.ingest(w.drop(2))]);
  assert.deepEqual(c.body, d.body);
  assert.equal(inserts(w.lom).length, 2);
  assert.equal(w.fake.tracks.length, 4);
  // a new ingest instance on the same root reads index.json
  const again = createIngest({ root: w.root, lom: w.lom });
  assert.deepEqual((await again.ingest(w.drop(1))).body, a.body);
  assert.equal(inserts(w.lom).length, 2);
  assert.deepEqual(again.get(ID(1)).body, a.body);
});

test("index lost but clip in the set -> duplicate (the set is the ledger)", async () => {
  const w = world();
  const a = await w.ing.ingest(w.drop(1));
  fs.rmSync(path.join(w.root, "drops", "index.json"));
  const fresh = createIngest({ root: w.root, lom: w.lom, gapMs: 0 });
  const r = await fresh.ingest(w.drop(1));
  assert.equal(r.body.state, "duplicate");
  assert.equal(r.body.track_number, a.body.track_number);
  assert.equal(w.fake.tracks.length, 3);
});

test("SILENT, TOO_LONG, BAD_AUDIO: no Live call, not stored (a retry runs again)", async () => {
  const w = world();
  const silent = encodeWav({ sampleRate: 44100, bitDepth: 24 }, [new Float32Array(44100)]);
  const r = await w.ing.ingest(w.drop(1, silent));
  assert.equal(r.http, 422); assert.equal(r.body.code, "SILENT");
  assert.equal(r.body.message, "That was silent — nothing was added to Live.");
  assert.ok(r.body.fix);
  assert.equal(inserts(w.lom).length, 0);
  assert.equal(w.ing.get(ID(1)).body.code, "SILENT");
  const ok = await w.ing.ingest(w.drop(1));   // same id, real audio this time
  assert.equal(ok.body.state, "placed");
  const long = tone({ seconds: 301, sampleRate: 8000, channels: 1, bitDepth: 16 });
  assert.equal((await w.ing.ingest(w.drop(2, long))).body.code, "TOO_LONG");
  assert.equal((await w.ing.ingest(w.drop(3, Buffer.from("garbage bytes, not audio")))).body.code, process.platform === "darwin" ? "BAD_AUDIO" : "BAD_AUDIO");
  assert.equal(inserts(w.lom).length, 1);
});

test("RECORDING: waits (waiting_for_recording), then places when recording stops; the take is untouched", async () => {
  const w = world({ playing: true, recordMode: 1, existingClips: 1 });
  // stop recording only once the device is waiting (a fixed delay raced on slow CI runners)
  const stop = setInterval(() => { if (w.states.includes("waiting_for_recording")) { w.fake.recordMode = 0; clearInterval(stop); } }, 5);
  const r = await w.ing.ingest(w.drop(1));
  assert.equal(r.body.state, "placed");
  assert.ok(w.states.includes("waiting_for_recording"));
  assert.equal(w.fake.tracks[0].arr.length, 1);
});

test("LIVE_BUSY on timeout: not stored, GET shows it, a retry with the same id inserts once", async () => {
  const w = world();
  w.lom.hang = true;
  const r = await w.ing.ingest(w.drop(1));
  assert.equal(r.http, 503); assert.equal(r.body.code, "LIVE_BUSY");
  assert.equal(w.ing.get(ID(1)).body.code, "LIVE_BUSY");
  w.lom.hang = false;
  const ok = await w.ing.ingest(w.drop(1));
  assert.equal(ok.body.state, "placed");
  assert.equal(w.ing.get(ID(1)).body.state, "placed");
});

test("CLIP_CREATE_FAILED: flagged track; the retry reuses it (name/colour restored) instead of a new track", async () => {
  const w = world({ clipCreateError: "not an audio file" });
  const r = await w.ing.ingest(w.drop(1));
  assert.equal(r.body.code, "CLIP_CREATE_FAILED");
  assert.match(r.body.message, /not an audio file/);
  assert.equal(r.body.track_number, 3);
  const t = w.fake.tracks[2];
  assert.equal(t.name, "? capture failed");
  w.fake.clipCreateError = null;
  const ok = await w.ing.ingest(w.drop(1));
  assert.equal(ok.body.state, "placed", JSON.stringify(ok.body));
  assert.equal(w.fake.tracks.length, 3, "no second track");
  assert.equal(ok.body.track_number, 3);
  assert.equal(t.name, "3 Audio"); assert.notEqual(t.color, 0xff3636, "red flag colour removed");
  assert.equal(inserts(w.lom).at(-1).ops[1][0], "reuse_track");
});

test("CLIP_CREATE_FAILED then the user touched the flagged track -> retry makes a new track", async () => {
  const w = world({ clipCreateError: "nope" });
  await w.ing.ingest(w.drop(1));
  w.fake.tracks[2].name = "mine now";
  w.fake.clipCreateError = null;
  const ok = await w.ing.ingest(w.drop(1));
  assert.equal(ok.body.state, "placed");
  assert.equal(w.fake.tracks.length, 4);
  assert.equal(w.fake.tracks[2].name, "mine now");
});

test("WARP_STUCK is stored (the clip is in Live): a retry replays it, no second clip", async () => {
  const w = world({ warpingNever: true });
  const r = await w.ing.ingest(w.drop(1));
  assert.equal(r.http, 500); assert.equal(r.body.code, "WARP_STUCK");
  assert.equal(r.body.track_number, 3); assert.ok(r.body.bar >= 1);
  assert.deepEqual((await w.ing.ingest(w.drop(1))).body, r.body);
  assert.equal(inserts(w.lom).length, 1);
});

test("FIFO: one insert at a time, at least 250 ms apart", async () => {
  const w = world({}, { gapMs: 250 });
  await Promise.all([1, 2, 3].map((n) => w.ing.ingest(w.drop(n))));
  const t = w.lom.times;
  assert.equal(t.length, 3);
  assert.ok(t[1] - t[0] >= 245 && t[2] - t[1] >= 245, JSON.stringify(t));
  assert.equal(w.fake.tracks.length, 5);
});

test("stale phone drop (> 10 min) waits for Drop in (D5); chrome drops never wait", async () => {
  const w = world();
  const old = Date.now() - 11 * 60 * 1000;
  const r = await w.ing.ingest(w.drop(1, undefined, { source: "phone", created_at: old }));
  assert.equal(r.http, 202); assert.equal(r.body.state, "waiting");
  assert.equal(w.ing.waiting().length, 1);
  assert.equal(inserts(w.lom).length, 0);
  assert.equal(w.ing.get(ID(1)).body.state, "waiting");
  const placed = await w.ing.dropIn(ID(1));
  assert.equal(placed.body.state, "placed");
  assert.equal(w.ing.waiting().length, 0);
  const c = await w.ing.ingest(w.drop(2, undefined, { created_at: old }));
  assert.equal(c.body.state, "placed");
});

test("bad ids are refused before any work", async () => {
  const w = world();
  for (const id of ["", "../../etc", "a b", undefined]) {
    const r = await w.ing.ingest({ ...w.drop(1), drop_id: id });
    assert.equal(r.body.code, "BAD_REQUEST");
  }
  assert.equal(w.lom.reqs.length, 0);
});

const hasAfconvert = fs.existsSync("/usr/bin/afconvert");
test("m4a goes through afconvert, then the same path", { skip: !hasAfconvert && "needs macOS /usr/bin/afconvert" }, async () => {
  const w = world();
  const wav = path.join(w.root, "src.wav"), m4a = path.join(w.root, "memo.m4a");
  fs.writeFileSync(wav, tone({ seconds: 1.5, dbfs: -20 }));
  execFileSync("/usr/bin/afconvert", ["-f", "m4af", "-d", "aac", wav, m4a]);
  const part = path.join(w.root, "0190.1.part");   // the server hands ingest a .part file, whatever the format
  fs.renameSync(m4a, part);
  const r = await w.ing.ingest({ ...w.drop(1), file: part, source: "phone", title: "Memo 12" });
  assert.equal(r.body.state, "placed", JSON.stringify(r.body));
  assert.match(r.body.file_path, /Memo 12\.wav$/);
  const i = parseWav(fs.readFileSync(r.body.file_path));
  assert.equal(i.bitDepth, 24);
  assert.ok(r.body.dur_s > 1.3 && r.body.dur_s < 1.8, String(r.body.dur_s));
});

test("B1: non-ASCII title, Live reports the path in NFD -> placed (stored); the retry is a replay, no second track", async () => {
  const w = world();
  const orig = w.fake.putArrangementClip.bind(w.fake);
  w.fake.putArrangementClip = (t, p, b, f) => { const c = orig(t, p, b, f); if (c) c.file_path = p.normalize("NFD"); return c; };
  const d = w.drop(1, undefined, { title: "Café del Mar — Señorita" });
  const r = await w.ing.ingest(d);
  assert.equal(r.body.state, "placed", JSON.stringify(r.body));
  assert.equal(w.fake.tracks.length, 3);
  // even with the index lost, the drop folder segment dedupes
  fs.rmSync(path.join(w.root, "drops", "index.json"));
  const again = createIngest({ root: w.root, lom: w.lom, gapMs: 0 });
  const r2 = await again.ingest(w.drop(1, undefined, { title: "Café del Mar — Señorita" }));
  assert.equal(r2.body.state, "duplicate");
  assert.equal(w.fake.tracks.length, 3);
});

test("READBACK_MISMATCH on a placed clip -> 200 placed with the actual beat and readback_mismatch, stored", async () => {
  const w = world({ songTime: 16 });
  const orig = w.fake.putArrangementClip.bind(w.fake);
  w.fake.putArrangementClip = (t, p, b, f) => orig(t, p, b + 2, f);
  const r = await w.ing.ingest(w.drop(1));
  assert.equal(r.http, 200); assert.equal(r.body.state, "placed");
  assert.equal(r.body.beat_time, 18);
  assert.match(r.body.readback_mismatch, /clip at 18 beats, asked 16/);
  assert.deepEqual((await w.ing.ingest(w.drop(1))).body, r.body);
  assert.equal(inserts(w.lom).length, 1);
});

test("phone drops ignore X-Drop-At (always the playhead)", async () => {
  const w = world({ playing: true, songTime: 100 });
  await w.ing.ingest(w.drop(1, undefined, { source: "phone", pos_policy: "record_start", at_beats: 8 }));
  assert.equal(inserts(w.lom)[0].ops[2][2], "playhead");
});

test("monthOf: from the uuidv7 timestamp (stable across retries), 'other' for non-v7 ids", () => {
  const ms = Date.UTC(2026, 11, 31, 23, 59);
  const hex = ms.toString(16).padStart(12, "0");
  const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7abc-8def-0123456789ab`;
  assert.equal(monthOf(id), "2026-12");
  assert.equal(monthOf("0190a1b2-c3d4-4e5f-8a9b-000000000001"), "other");
});

test("a retry does not rewrite the WAV under a placed clip (same size -> untouched)", async () => {
  const w = world();
  w.lom.hang = true;
  const r = await w.ing.ingest(w.drop(1));
  assert.equal(r.body.code, "LIVE_BUSY");
  const wav = fs.readdirSync(path.join(w.root, "drops"), { recursive: true }).find((f) => String(f).endsWith(".wav"));
  const full = path.join(w.root, "drops", String(wav));
  const ino = fs.statSync(full).ino;
  w.lom.hang = false;
  await w.ing.ingest(w.drop(1));
  assert.equal(fs.statSync(full).ino, ino, "same inode: not replaced");
});

test("TOO_LONG counts the trimmed length: 5:10 with 15 s of leading silence is fine", async () => {
  const w = world();
  const sr = 8000, lead = new Float32Array(15 * sr), body = Float32Array.from({ length: 295 * sr }, (_, i) => 0.1 * Math.sin(i / 3));
  const r = await w.ing.ingest(w.drop(1, encodeWav({ sampleRate: sr, bitDepth: 16 }, [Float32Array.from([...lead, ...body])])));
  assert.equal(r.body.state, "placed", JSON.stringify(r.body));
});

test("recording for over an hour -> RECORDING_TOO_LONG (named), not LIVE_BUSY", async () => {
  let t = 0;
  const w = world({ playing: true, recordMode: 1 }, { now: () => (t += 20 * 60 * 1000), recordPollMs: 1 });
  const r = await w.ing.ingest(w.drop(1));
  assert.equal(r.body.code, "RECORDING_TOO_LONG");
  assert.match(r.body.message, /recording for over an hour/);
});

test("lom says ok but has no readback -> LIVE_ERROR with detail, never a placed body without track/bar", async () => {
  const w = world();
  const real = w.lom.exec.bind(w.lom);
  w.lom.exec = async (req) => { const r = await real(req); if (req.mode === "insert") delete r.readback; return r; };
  const r = await w.ing.ingest(w.drop(1));
  assert.equal(r.body.code, "LIVE_ERROR");
  assert.match(r.body.message, /without a track\/clip readback/);
});

test("bridge: expires_at is sent; on timeout it sends abort <id> and resolves timed_out", async () => {
  const sent = [], aborted = [];
  const b = createLomBridge((j) => sent.push(JSON.parse(j)), { abort: (id) => aborted.push(id), graceMs: 10 });
  const r = await b.exec({ id: "x1", mode: "status", ops: [["song_status"]] }, 20);
  assert.equal(r.timed_out, true);
  assert.ok(sent[0].expires_at > Date.now() - 1000);
  assert.deepEqual(aborted, ["x1"]);
});

// ---------------------------------------------------------------- #144: EXPIRED from lom.js (checked before each Live change)
function expireAfter(w, callName) {
  // Node's expires_at is real time; lom.js reads its own clock: move it past the deadline once callName happened.
  // The test lom stands in for the bridge, so it adds expires_at the way lombridge.mjs does.
  const real = Date.now, exec = w.lom.exec.bind(w.lom);
  w.lom.exec = (req, timeoutMs = 10_000) => exec(req.mode === "insert" ? { ...req, expires_at: real() + timeoutMs } : req);
  w.h.ctx.now = () => (w.fake.calls.some((c) => c.name === callName) ? real() + 60 * 60_000 : real());
}

test("#144: EXPIRED after our track was made -> LIVE_BUSY (true: no clip), track flagged, the retry reuses it", async () => {
  const w = world();
  expireAfter(w, "create_audio_track");
  const r = await w.ing.ingest(w.drop(1));
  assert.equal(r.http, 503); assert.equal(r.body.code, "LIVE_BUSY");
  assert.equal(w.fake.tracks.length, 3);
  assert.equal(w.fake.tracks[2].arr.length, 0, "no clip in Live");
  assert.equal(w.fake.tracks[2].name, "? capture failed");
  w.h.ctx.now = Date.now;
  const ok = await w.ing.ingest(w.drop(1));
  assert.equal(ok.body.state, "placed", JSON.stringify(ok.body));
  assert.equal(w.fake.tracks.length, 3, "the flagged track is reused, no second track");
  assert.equal(w.fake.tracks[2].name, "3 Audio");
  assert.equal(inserts(w.lom).at(-1).ops[1][0], "reuse_track");
});

test("#144: EXPIRED after the clip landed -> WARP_STUCK with the clip's place (stored), never LIVE_BUSY", async () => {
  const w = world();
  expireAfter(w, "create_audio_clip");
  const r = await w.ing.ingest(w.drop(1));
  assert.equal(r.body.code, "WARP_STUCK");
  assert.equal(r.body.track_number, 3); assert.ok(r.body.bar >= 1);
  assert.equal(w.fake.tracks[2].arr.length, 1);
  w.h.ctx.now = Date.now;
  assert.deepEqual((await w.ing.ingest(w.drop(1))).body, r.body, "stored: replayed, no second insert");
  assert.equal(inserts(w.lom).length, 1);
});

test("#145: the bridge forgets timed-out ids after 10 min", async () => {
  let t = 1_000_000;
  const b = createLomBridge(() => {}, { graceMs: 1, now: () => t });
  await b.exec({ id: "a", mode: "status", ops: [["song_status"]] }, 1);
  assert.equal(b.timedOutCount(), 1);
  t += 11 * 60_000;
  await b.exec({ id: "b", mode: "status", ops: [["song_status"]] }, 1);
  assert.equal(b.timedOutCount(), 1, "a dropped, b kept");
  b.onResult({ id: "b", status: "ok" });   // a late result removes it as before
  assert.equal(b.timedOutCount(), 0);
});

// ---------------------------------------------------------------- #151 L7 (fake Live only): drop during Arrangement recording
test("#151 L7: drop while Arrangement-recording -> waits (RECORDING, nothing touched), places after stop; the take is untouched", async () => {
  const w = world({ playing: true, recordMode: 1, startTime: 32 }, { recordPollMs: 5 });
  const armed = w.fake.tracks[0];
  armed.arm = 1;
  w.fake.recordingTracks.add(armed.id);
  const take = w.fake.putArrangementClip(armed, "/takes/Take 1.wav", 32, { lengthSec: 1 });
  const grow = setInterval(() => { take.end_time += 1; take.length += 1; }, 2);   // the take grows while recording
  let rejected = 0, callsAtStop = -1, takeAtStop = null;
  const realExec = w.lom.exec.bind(w.lom);
  w.lom.exec = async (req) => {
    const r = await realExec(req);
    if (r?.error?.code === "RECORDING" && ++rejected === 3) {   // the user stops recording after a few polls
      clearInterval(grow);
      w.fake.stopPlaying(); w.fake.recordMode = 0; w.fake.recordingTracks.clear();
      callsAtStop = w.fake.calls.length;
      takeAtStop = JSON.stringify(Object.fromEntries(Object.entries(take).filter(([k]) => k !== "track")));
    }
    return r;
  };
  const r = await w.ing.ingest(w.drop(1));
  clearInterval(grow);
  assert.equal(rejected, 3);
  assert.equal(callsAtStop, 0, "no Live change at all while recording");
  assert.ok(w.states.includes("waiting_for_recording"));
  assert.equal(r.body.state, "placed", JSON.stringify(r.body));
  assert.equal(r.body.track_number, 3, "a new track, never the armed one");
  assert.equal(r.body.beat_time, 32, "at the playhead after stop (back at the start marker)");
  assert.equal(armed.arr.length, 1);
  assert.equal(JSON.stringify(Object.fromEntries(Object.entries(take).filter(([k]) => k !== "track"))), takeAtStop, "the take is byte-for-byte untouched");
  assert.ok(!w.fake.calls.some((c) => c.id === armed.id || c.id === take.id));
});

test("#208: a trailing audio extension is dropped from the name (no 'tone.wav.wav')", () => {
  assert.equal(friendlyName("tone.wav"), "tone");
  assert.equal(friendlyName("Mix Final.AIFF"), "Mix Final");
  assert.equal(friendlyName("song.mp3 "), "song");
  assert.equal(friendlyName("My.Track.Name"), "My.Track.Name");
  assert.equal(friendlyName("x.flac"), "x");
});
