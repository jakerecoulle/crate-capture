import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { FakeLive } from "../../../../device/test/lom/fake_lom.mjs";
import { Svc } from "./svc.mjs";
import { device, add, mkClip, payload, waitFor, sleep, LIB, FAST } from "./rig.mjs";

const WIRE = process.env.WIRE || path.join(os.tmpdir(), "f8it-wire.jsonl");
const mk = (o = {}) => new Svc({ wireFile: WIRE, ...o });
const insertsByPath = (fake) => fake.tracks.slice(2).length;
const ackStatuses = (svc) => svc.events.filter((e) => e.type === "capture.insert").map((e) => e.ack?.status ?? null);
const liveOps = (d) => d.fake.calls.filter((c) => c.kind === "call" && c.name === "create_audio_track").length;

test("IT1 20 captures, 2 devices, separate Live sets: exactly 20 inserts, observer never inserts", async () => {
  const svc = await mk({ name: "it1", silenceMs: 60000 }).listen();
  const A = device(svc, { name: "A" }), B = device(svc, { name: "B" });
  A.start(); await sleep(80); B.start();
  const levels = ["green", "yellow", "red"];
  for (let i = 0; i < 20; i++) { add(svc, [A, B], { level: levels[i % 3], track_name: `T${i}` }); if (i % 4 === 0) await sleep(30); }
  await waitFor(() => svc.acked().length === 20, 15000, "20 acks");
  await sleep(300);
  assert.equal(A.tracks().length + B.tracks().length, 20, "total new tracks");
  assert.equal(B.tracks().length, 0, "observer inserted nothing");
  assert.deepEqual(ackStatuses(svc), Array(20).fill("inserted"));
  assert.equal(svc.wire.filter((r) => r.method === "POST").length, 20, "exactly one ack POST per event");
  // every track named from its event, colors per level
  const byName = Object.fromEntries(A.tracks().map((t) => [t.name, t]));
  for (let i = 0; i < 20; i++) assert.ok(byName[`T${i}`], `track T${i}`);
  assert.equal(B.ui.filter(([n]) => n === "onStatus").at(-1)[1].status, "observer");
  assert.equal(svc.violations.length, 0);
  await A.stop(); await B.stop(); await svc.close();
});

test("IT1b 20 captures, 2 devices on ONE Live set (two copies of the device): 20 tracks, not 40", async () => {
  const svc = await mk({ name: "it1b" }).listen();
  const fake = new FakeLive({ files: {} });
  const A = device(svc, { name: "A", fake }), B = device(svc, { name: "B", fake });
  A.start(); B.start();
  for (let i = 0; i < 20; i++) add(svc, [A], { level: "green", track_name: `S${i}` });
  await waitFor(() => svc.acked().length === 20, 15000);
  await sleep(300);
  assert.equal(fake.tracks.length - 2, 20);
  assert.equal(fake.calls.filter((c) => c.name === "create_audio_track").length, 20);
  await A.stop(); await B.stop(); await svc.close();
});

test("IT1c two devices, holder dies (silent): observer takes over, no duplicates for the in-flight capture", async () => {
  const svc = await mk({ name: "it1c", silenceMs: 400 }).listen();
  const A = device(svc, { name: "A", config: { holderSilenceS: 0.4 } }), B = device(svc, { name: "B", config: { holderSilenceS: 0.4 } });
  A.start(); await sleep(100); B.start();
  for (let i = 0; i < 5; i++) add(svc, [A, B], { track_name: `P${i}` });
  await waitFor(() => svc.acked().length === 5);
  await A.stop();                      // holder dies silently (no lease release)
  for (let i = 5; i < 12; i++) add(svc, [A, B], { track_name: `P${i}` });
  await waitFor(() => svc.acked().length === 12, 8000, "takeover");
  assert.equal(A.tracks().length, 5); assert.equal(B.tracks().length, 7);
  assert.deepEqual(ackStatuses(svc), Array(12).fill("inserted"));
  await B.stop(); await svc.close();
});

test("IT2a service killed mid-poll (poll held open), events appended while down, restart on same port", async () => {
  const svc = await mk({ name: "it2a" }).listen();
  const A = device(svc, { name: "A" }); A.start();
  add(svc, [A], { track_name: "R0" });
  await waitFor(() => svc.acked().length === 1);
  await sleep(150);                    // the next poll is now parked on the server
  const polls0 = svc.wire.filter((r) => r.path === "/v1/events").length;
  await svc.kill();                    // socket destroyed mid-poll
  add(svc, [A], { track_name: "R1" }); add(svc, [A], { track_name: "R2" });
  await sleep(500);                    // device must be backing off, status down
  assert.ok(A.ui.some(([n, a]) => n === "onStatus" && a.status === "service down"), "status service down");
  assert.equal(A.tracks().length, 1, "nothing inserted while down");
  await svc.listen();
  await waitFor(() => svc.acked().length === 3, 8000, "recover");
  await sleep(200);
  assert.equal(A.tracks().length, 3); assert.deepEqual(ackStatuses(svc), ["inserted", "inserted", "inserted"]);
  assert.equal(A.ui.filter(([n, a]) => n === "onStatus").at(-1)[1].status, "ok");
  await A.stop(); await svc.close();
});

test("IT2b service killed while the ack is in flight, BEFORE it is recorded: ack retried, one track", async () => {
  const svc = await mk({ name: "it2b" }).listen();
  const A = device(svc, { name: "A" }); A.start();
  let n = 0;
  svc.ackHook = async () => (n++ === 0 ? "drop" : null);   // first ack: connection destroyed, nothing recorded
  add(svc, [A], { track_name: "K0" });
  await waitFor(() => svc.acked().length === 1, 8000);
  assert.equal(A.tracks().length, 1); assert.equal(svc.acksFor(1).length, 2);
  await A.stop(); await svc.close();
});

test("IT2c service restarts, lease row lost (no persistence): device re-leases, no double insert", async () => {
  const svc = await mk({ name: "it2c", persistLease: false }).listen();
  const A = device(svc, { name: "A" }); A.start();
  add(svc, [A]); await waitFor(() => svc.acked().length === 1);
  await svc.kill(); add(svc, [A]); await sleep(200); await svc.listen();
  await waitFor(() => svc.acked().length === 2);
  assert.equal(A.tracks().length, 2);
  await A.stop(); await svc.close();
});

test("IT2d restart while a capture is mid-insert (ack lost): redelivered, acked duplicate, one track", async () => {
  const svc = await mk({ name: "it2d" }).listen();
  const A = device(svc, { name: "A" }); A.start();
  svc.ackHook = async (rec, seq) => { if (seq === 1 && !svc._dropped) { svc._dropped = true; rec.__record = true; await svc.kill(); return "drop"; } };
  add(svc, [A], { track_name: "D0" });
  await waitFor(() => A.tracks().length === 1);
  await sleep(300); await svc.listen();
  await waitFor(() => svc.acked().length === 1, 8000);
  assert.equal(A.tracks().length, 1);
  assert.equal(svc.events[0].ack.status, "inserted");   // pending ack replayed, ops not re-run
  assert.equal(liveOps(A), 1);
  await A.stop(); await svc.close();
});

test("IT2e Node restarts mid-capture (T15): new boot, same event redelivered -> duplicate, one track", async () => {
  const svc = await mk({ name: "it2e", silenceMs: 500 }).listen();
  const fake = new FakeLive({ files: {} });
  const A = device(svc, { name: "A", fake });
  svc.ackHook = async () => "drop";                        // acks never arrive: device "crashes" with ack pending
  A.start(); add(svc, [A], { track_name: "T15" });
  await waitFor(() => fake.tracks.length === 3);
  await sleep(150); await A.stop(); svc.ackHook = null;
  const A2 = device(svc, { name: "A2", fake, config: { holderSilenceS: 0.5 } }); A2.start();
  await waitFor(() => svc.acked().length === 1, 8000, "lease pause then duplicate ack");
  assert.equal(fake.tracks.length, 3);
  assert.equal(svc.events[0].ack.status, "duplicate");
  await A2.stop(); await svc.close();
});

test("IT3a timeout in the middle of the op list: ack failed (timeout), late result no 2nd ack/insert, redelivery guarded", async () => {
  const svc = await mk({ name: "it3a" }).listen();
  const A = device(svc, { name: "A", config: { opTimeoutMs: 300 } });
  A.cfg.hang = true; A.start();
  const ev = add(svc, [A], { track_name: "H0" });
  await waitFor(() => svc.acked().length === 1, 5000);
  assert.equal(ev.ack.status, "failed"); assert.match(ev.ack.error.code, /^[A-Z][A-Z0-9_]+$/); assert.equal(ev.ack.error.code, "EXECUTOR_TIMEOUT");
  assert.equal(A.tracks().length, 0, "nothing in Live yet (result held)");
  // while hung the device must not insert more: add another capture
  const ev2 = add(svc, [A], { track_name: "H1" });
  await sleep(600);
  const pollsAsInserterAfterTimeout = svc.wire.filter((r) => r.path === "/v1/events" && r.t > ev.ack.t).length;
  assert.equal(svc.wire.filter((r) => r.path === "/v1/events" && r.query.role === "inserter" && r.t > (svc.wire.find((w) => w.path === "/v1/events/1/ack")?.t ?? 0) + 100).length, 0, "no inserter polls while executor hung");
  assert.ok(!ev2.ack, "second capture not inserted while hung");
  assert.ok(A.sent.length === 1, "second op list not sent while hung");
  A.cfg.hang = false; A.release();                          // late completion: lom.js finally creates the track
  await sleep(300);
  assert.equal(A.tracks().length, 1, "late completion made exactly one track");
  assert.equal(svc.acksFor(1).length, 1, "no second ack for the timed-out event");
  await waitFor(() => ev2.ack, 8000, "second capture after recovery");
  assert.equal(A.tracks().length, 2);
  // user clicks Retry on H0: redeliver
  svc.add("capture.insert", ev.payload, { capture_id: ev.capture_id });
  await waitFor(() => svc.events.at(-1).ack, 6000);
  assert.equal(svc.events.at(-1).ack.status, "duplicate"); assert.equal(A.tracks().length, 2);
  await A.stop(); await svc.close();
});

test("IT3b timeout PARTWAY through the op list (track made, clip not yet) then retry: no orphan accepted as ok", async () => {
  const svc = await mk({ name: "it3b" }).listen();
  const A = device(svc, { name: "A", config: { opTimeoutMs: 300 } }); A.start();
  // Partial execution: run only create_audio_track + set_track_name, then the executor goes silent.
  let first = true;
  const origSend = A.bridge;
  A.cfg.hang = true;
  const ev = add(svc, [A], { track_name: "PART" });
  await waitFor(() => A.held.length === 1);
  const req = JSON.parse(A.held.shift());
  const partial = { ...req, ops: req.ops.filter((o) => ["find_clip_by_path", "create_audio_track", "set_track_name"].includes(o[0])) };
  A.cfg.hang = false;
  // run the partial list directly in lom.js, drop its result (executor wedged afterwards)
  A.lom.send("exec", JSON.stringify(partial)); A.lom.results.length = 0;
  await waitFor(() => ev.ack, 5000);
  assert.equal(ev.ack.status, "failed");
  assert.equal(A.tracks().length, 1); assert.equal(A.tracks()[0].slots[0].clip, null, "orphan track without clip");
  // late full result never arrives for the old id; executor considered hung until reset
  A.bridge.reset();
  svc.add("capture.insert", ev.payload, { capture_id: ev.capture_id });
  await waitFor(() => svc.events.at(-1).ack, 8000);
  const last = svc.events.at(-1).ack;
  const clips = A.fake.tracks.map((t) => t.slots[0].clip).filter(Boolean);
  assert.equal(last.status, "inserted", JSON.stringify(last));
  assert.equal(clips.length, 1, "exactly one clip after retry");
  console.log("IT3b tracks after retry:", A.tracks().map((t) => t.name + (t.slots[0].clip ? "(clip)" : "(EMPTY)")).join(", "));
  await A.stop(); await svc.close();
});

test("IT4 every ack rejected with 4xx: backoff grows, ACK_REJECTED raised, Live runs once per event", async () => {
  for (const status of [400, 422, 403]) {
    const svc = await mk({ name: "it4-" + status }).listen();
    svc.rejectAcks = { status, code: "BAD_REQUEST" };
    const A = device(svc, { name: "A", config: { pollTimeoutS: 0.05 } }); A.start();
    add(svc, [A], { track_name: "X0" });
    await waitFor(() => svc.acksFor(1).length >= 4, 8000, "4 ack attempts");
    const ts = svc.acksFor(1).map((r) => r.t);
    const gaps = ts.slice(1).map((t, i) => t - ts[i]);
    assert.ok(gaps[0] >= 90 && gaps[1] >= gaps[0] * 1.4 && gaps[2] >= gaps[1] * 1.4, `${status} exponential gaps ${gaps}`);
    assert.ok(A.errs("ACK_REJECTED").length >= 4, "ACK_REJECTED raised each time");
    assert.equal(A.tracks().length, 1, "Live ran once");
    assert.equal(A.sent.length, 1);
    // later capture still flows
    add(svc, [A], { track_name: "X1" }); await sleep(400);
    assert.equal(A.tracks().length, 2); assert.equal(A.sent.length, 2);
    assert.equal(svc.events[0].ack, undefined, "service never recorded an ack"); 
    await A.stop(); await svc.close();
  }
});

// ---- readback mismatches. Two models: lom.js lies/misses (tamper), and the Live/LOM itself diverges.
const mismatch = [
  ["track name", (r) => { r.readback.track_name = "Other"; return r; }],
  ["clip name", (r) => { r.readback.clip_name = r.readback.clip_name + " "; return r; }],
  ["color_index (swapped to red's)", (r) => { r.readback.color_index = r.readback.color_index === 14 ? 19 : 14; return r; }],
  ["extra marker", (r) => { r.readback.warp_markers = [...r.readback.warp_markers, { beat_time: 7, sample_time: 3.1 }]; return r; }],
  ["missing marker", (r) => { r.readback.warp_markers = r.readback.warp_markers.slice(0, 1); return r; }],
  ["marker off by 5 ms", (r) => { r.readback.warp_markers = r.readback.warp_markers.map((m, i) => i === 0 ? { ...m, sample_time: m.sample_time + 0.005 } : m); return r; }],
  ["warping 0", (r) => { r.readback.warping = 0; return r; }],
  ["file_path", (r) => { r.readback.file_path = "/Users/other/clip.wav"; return r; }],
  ["file_path missing", (r) => { delete r.readback.file_path; return r; }],
  ["readback absent", (r) => { delete r.readback; return r; }],
  ["checks failed list but status inserted", (r) => { r.readback.checks = [{ name: "name", ok: false }]; return r; }],
];
for (const level of ["green", "yellow", "red"]) for (const [what, fn] of mismatch) {
  if (level === "red" && /marker|warping/.test(what)) continue;   // red stub: warp none
  test(`IT5 readback mismatch [${level}] ${what}: failed, never inserted`, async () => {
    const svc = await mk({ name: "it5" }).listen();
    const A = device(svc, { name: "A", tamper: (r) => (r.status === "inserted" || r.status === "duplicate") ? fn(structuredClone(r)) : r }); A.start();
    const ev = add(svc, [A], { level });
    await waitFor(() => ev.ack, 5000);
    assert.equal(ev.ack.status, "failed", `${what}: ${JSON.stringify(ev.ack)}`);
    assert.match(ev.ack.error.code, /^[A-Z][A-Z0-9_]+$/);
    assert.ok(A.ui.some(([n]) => n === "onInsertFailed"));
    assert.ok(!A.ui.some(([n]) => n === "onInserted"));
    await A.stop(); await svc.close();
  });
}

test("IT5b real divergences inside the mock LOM (not tampering): names truncated, palette swapped, adds dropped, color collapsed", async () => {
  const cases = {
    "Live truncates names to 5": { nameMaxLen: 5 },
    "palette collapsed (all colors snap to same index)": { palette: [[0x878787, 20], [0x3dc300, 14], [0xffe600, 14], [0xff3636, 14]] },
    "marker adds silently dropped (failAdds)": { failAdds: 100 },
  };
  for (const [what, opts] of Object.entries(cases)) {
    const svc = await mk({ name: "it5b" }).listen();
    const fake = new FakeLive({ files: {}, ...opts });
    const A = device(svc, { name: "A", fake }); A.start();
    const ev = add(svc, [A], { level: "yellow" });
    await waitFor(() => ev.ack, 8000, what);
    assert.equal(ev.ack.status, "failed", `${what}: ${JSON.stringify(ev.ack).slice(0, 300)}`);
    await A.stop(); await svc.close();
  }
});

test("IT5c a MISSING readback field in lom.js `failed` result keeps code UPPER_SNAKE and message bounded", async () => {
  const svc = await mk({ name: "it5c" }).listen();
  const A = device(svc, { name: "A", tamper: (r) => ({ ...r, status: "failed", error: { code: "weird code!", message: "x".repeat(10000) + "\n\u0000" } }) }); A.start();
  const ev = add(svc, [A]);
  await waitFor(() => ev.ack);
  assert.equal(ev.ack.status, "failed"); assert.match(ev.ack.error.code, /^[A-Z][A-Z0-9_]+$/); assert.ok(ev.ack.error.message.length <= 600);
  await A.stop(); await svc.close();
});

test("IT6 stale missing -> inboxed, no Live call; stale:true inboxed; stale:'false'/null inboxed; created_offline alone inserts", async () => {
  const svc = await mk({ name: "it6" }).listen();
  const A = device(svc, { name: "A" }); A.start();
  const e1 = add(svc, [A], { ev: { omitStale: true } });
  const e2 = add(svc, [A], { ev: { stale: true } });
  const e3 = add(svc, [A], {}); e3.stale = null;
  const e4 = add(svc, [A], {}); e4.stale = "false";
  const e5 = add(svc, [A], { ev: { created_offline: true, stale: false } });
  await waitFor(() => svc.acked().length === 5);
  assert.deepEqual([e1, e2, e3, e4, e5].map((e) => e.ack.status), ["inboxed", "inboxed", "inboxed", "inboxed", "inserted"]);
  assert.equal(A.sent.length, 1, "only the non-stale event reached lom.js");
  assert.equal(A.fake.calls.length > 0 ? A.tracks().length : 0, 1);
  assert.equal(A.ui.filter(([n]) => n === "onInboxed").length, 4);
  await A.stop(); await svc.close();
});

test("IT7 '..' and other bad paths refused before any Live op or fs touch; ack failed with code", async () => {
  const svc = await mk({ name: "it7", libraryRoot: LIB }).listen();
  const A = device(svc, { name: "A" }); A.start();
  const good = mkClip([A.fake]);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "f8it-out-")); fs.writeFileSync(path.join(outside, "clip.wav"), Buffer.alloc(64, 1));
  const link = path.join(LIB, "linkdir-" + Date.now()); fs.symlinkSync(outside, link);
  A.fake.files[path.join(outside, "clip.wav")] = { lengthSec: 16.75 };
  const bads = {
    dotdot_mid: path.dirname(good) + "/../" + path.basename(path.dirname(good)) + "/clip.wav",
    dotdot_end: "/Users/me/../../etc/passwd.wav/..",
    dotdot_lead: "/../tmp/x.wav", dot: "/tmp/./x.wav", relative: "clip.wav", relative_dot: "./clip.wav", tilde: "~/x.wav",
    empty: "", nonstr: 12, long: "/" + "a".repeat(5000) + ".wav", fileurl: "file:///tmp/x.wav", nul: "/tmp/x\u0000.wav", notwav: "/tmp/x.mp3",
    symlink_outside_root: path.join(link, "clip.wav"), missing: LIB + "/nope/clip.wav",
  };
  const evs = {};
  for (const [k, p] of Object.entries(bads)) evs[k] = svc.add("capture.insert", { ...payload({ clip_path: good }), clip_path: p });
  const sentBefore = A.sent.length;
  await waitFor(() => svc.acked().length === Object.keys(bads).length, 10000);
  for (const [k, e] of Object.entries(evs)) assert.equal(e.ack.status, "failed", `${k}: ${JSON.stringify(e.ack)}`);
  assert.equal(A.sent.length, 0, "no op list was sent for any bad path");
  assert.equal(A.fake.calls.length, 0, "no LOM mutation");
  const codes = Object.fromEntries(Object.entries(evs).map(([k, e]) => [k, e.ack.error.code])); console.log("path codes", JSON.stringify(codes));
  assert.equal(codes.dotdot_mid, "BAD_PATH");
  await A.stop(); await svc.close();
});

test("IT8 unknown event types: logged, never acked, loop alive, later captures still inserted, no hot loop", async () => {
  const svc = await mk({ name: "it8" }).listen();
  const A = device(svc, { name: "A" }); A.start();
  const u1 = svc.raw({ seq: ++svc.seq, type: "capture.cancel", capture_id: svc.uuid(), created_at: new Date().toISOString(), payload: {} });
  const e1 = add(svc, [A], { track_name: "U0" });
  const u2 = svc.raw({ seq: ++svc.seq, type: "totally.new", capture_id: svc.uuid(), created_at: new Date().toISOString(), payload: { x: 1 } });
  const e2 = add(svc, [A], { track_name: "U1" });
  await waitFor(() => e1.ack && e2.ack);
  await sleep(1500);
  assert.equal(svc.acksFor(u1.seq).length + svc.acksFor(u2.seq).length, 0, "unknown types never acked");
  assert.ok(A.logs.some(([l, m]) => l === "WARN" && /unknown event type "capture.cancel"/.test(m)), "logged");
  assert.ok(A.ui.some(([n, a]) => n === "onWarning" && a.code === "UNKNOWN_EVENT_TYPE"));
  const polls = svc.wire.filter((r) => r.path === "/v1/events").length;
  assert.ok(polls < 25, "polls " + polls);
  assert.equal(A.tracks().length, 2);
  await A.stop(); await svc.close();
});
