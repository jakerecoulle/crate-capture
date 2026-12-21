// Tests for the R1 review rulings (B1, B2, S1) and S3-S6, plus missing P0 cases (K03, F01, F09, R03, V04).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { rig, waitFor, newTracks, FAST, insertPayload, tmpLib, fakeLomBridge } from "./harness.mjs";
import { FakeService } from "./fake_service.mjs";
import { FakeLive } from "../lom/fake_lom.mjs";
import { createBrain, bootIdentity, checkReadback, createLomBridge, installCrashHandlers } from "../../src/node/main.mjs";
import { createClient } from "../../src/node/client.mjs";
import { planInsert } from "../../src/node/plan.mjs";

const polls = (svc) => svc.log.filter((e) => e.path === "/v1/events");
const ackReqs = (svc, seq) => svc.log.filter((e) => e.path.endsWith("/ack") && (seq === undefined || e.path === `/v1/events/${seq}/ack`));
const ui = (r, name) => r.uiCalls.filter(([n]) => n === name).map(([, a]) => a);
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
const REJECT = { status: 400, body: { error: { code: "BAD_REQUEST", message: "schema says no", retryable: false } } };

// ------------------------------------------------------------------ B1
test("B1 every ack answered 400 by a service that always redelivers: ~1 min (scaled 100x) -> <= 10 acks, one Live run", async () => {
  const svc = await new FakeService({ ignoreAfter: true }).listen();
  const r = await rig({ svc, config: { rejectBackoffMs: [10, 600] } });     // 1 s .. 60 s scaled by 1/100
  try {
    const ev = r.addCapture();
    svc.fault((e) => e.path.endsWith("/ack"), REJECT, 1e9);
    r.brain.start();
    await waitFor(() => ackReqs(svc).length >= 1);
    await sleep(600);                                                       // = 60 s unscaled
    const n = ackReqs(svc).length;
    assert.ok(n <= 10, `${n} ack requests in a scaled minute`);
    assert.ok(n >= 3, `repeats do happen with backoff (${n})`);   // 0, 10, 30, 70, 150, 310 ms -> 6 expected
    assert.equal(r.lom.sent.length, 1, "Live scanned once, never per repeat");
    assert.ok(polls(svc).length < 40, `no hot poll loop (${polls(svc).length} polls)`);
    assert.ok(r.log.some(([l, m]) => l === "ERROR" && /ACK_REJECTED/.test(m)));
    const alerts = ui(r, "onError").filter((e) => e.code === "ACK_REJECTED");
    assert.ok(alerts.length >= 1 && alerts[0].seq === ev.seq && alerts[0].service_code === "BAD_REQUEST");
    // backoff grows: gaps between repeats are non-decreasing
    const ts = ackReqs(svc).map((e) => e.t);
    assert.ok(ts.at(-1) - ts.at(-2) > ts[1] - ts[0], `backoff grows: ${ts.map((t) => t - ts[0]).join(",")}`);
  } finally { await r.done(); }
});

test("B1b a permanently rejected ack does not block later captures; its event is never re-run", async () => {
  const svc = await new FakeService({ ignoreAfter: true }).listen();
  const r = await rig({ svc, config: { rejectBackoffMs: [10, 600] } });
  try {
    const a = r.addCapture();
    const b = r.addCapture();
    svc.fault((e) => e.path === `/v1/events/${a.seq}/ack`, REJECT, 1e9);
    r.brain.start();
    await waitFor(() => svc.ackOf(b.seq));
    await sleep(200);
    assert.equal(svc.ackOf(b.seq).status, "inserted");
    assert.equal(r.lom.sent.filter((q) => q.ops[0][1] === a.payload.clip_path).length, 1);
    assert.deepEqual(r.brain.state().rejected, [a.seq]);
    const c = r.addCapture();
    await waitFor(() => svc.ackOf(c.seq));
    assert.equal(newTracks(r.fake).length, 3);
  } finally { await r.done(); }
});

// ------------------------------------------------------------------ B2
test("B2 two device copies on one machine, same device-id file: different per-boot instances, exactly one inserter", async () => {
  const dir = tmpLib();
  const idFile = path.join(dir, "device-id");
  const A = bootIdentity(idFile), B = bootIdentity(idFile);
  assert.equal(A.label, B.label, "same machine label");
  assert.notEqual(A.instance, B.instance, "lease identities differ");
  const svc = await new FakeService({ leaseMode: "sticky" }).listen();
  const fake = new FakeLive({ files: {} });                                   // ONE Live set, two lom.js copies
  const brains = [A, B].map((id) => createBrain({ client: createClient({ baseUrl: svc.baseUrl }), lom: fakeLomBridge(fake),
    instance: id.instance, label: id.label, config: FAST, log: () => {} }));
  try {
    brains[0].start();
    await waitFor(() => brains[0].state().status === "ok");
    brains[1].start();
    await waitFor(() => brains[1].state().status === "observer");
    const evs = [];
    for (let i = 0; i < 5; i++) {
      const p = path.join(dir, `c${i}`, "clip.wav");
      fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, "x");
      fake.files[p] = { lengthSec: 16.75 };
      evs.push(svc.append("capture.insert", crypto.randomUUID(), insertPayload({ clip_path: p })));
    }
    await waitFor(() => evs.every((e) => svc.ackOf(e.seq)));
    await sleep(100);
    assert.deepEqual(brains.map((b) => b.state().status).sort(), ["observer", "ok"]);
    assert.equal(new Set(evs.map((e) => svc.ackOf(e.seq).instance)).size, 1);
    assert.ok(evs.every((e) => svc.ackOf(e.seq).status === "inserted"));
    assert.equal(newTracks(fake).length, 5);
    assert.equal(svc.log.filter((e) => e.path.endsWith("/ack") && e.status === 409).length, 0);
  } finally { for (const b of brains) await b.stop(); await svc.close(); }
});

// ------------------------------------------------------------------ S1
const P = "/lib/s1/clip.wav";
function s1Fixture(level = "yellow") {
  const ev = { seq: 5, type: "capture.insert", capture_id: crypto.randomUUID(), stale: false, created_offline: false,
    created_at: "2026-12-21T10:00:00Z", payload: insertPayload({ clip_path: P, level }) };
  const plan = planInsert(ev).request;
  const mk = plan.ops.filter((o) => o[0] === "add_warp_marker").map((o) => ({ beat_time: o[2], sample_time: o[3] }));
  const last = mk.at(-1) ?? { beat_time: 0, sample_time: 0 };
  const rb = { track_name: ev.payload.track_name, clip_name: ev.payload.clip_name, color_index: { green: 19, yellow: 59, red: 14 }[level],
    warping: 1, file_path: P, checks: [{ name: "clip_name", ok: true }],
    warp_markers: [...mk, { beat_time: last.beat_time + 0.03125, sample_time: last.sample_time + 0.0161 }] };
  return { ev, plan, rb };
}
const chk = (rb, f) => checkReadback(rb, { plan: f.plan, ev: f.ev, real: P, realpath: async (p) => p });

test("S1 checkReadback: a faithful readback (with Live's tail marker) passes", async () => {
  const f = s1Fixture();
  assert.equal(await chk(f.rb, f), null);
  const g = s1Fixture("red");   // red has no markers in insertPayload (warp none)
  delete g.rb.warp_markers; g.rb.warping = 0;
  assert.equal(await chk(g.rb, g), null);
});

for (const [name, mutate] of [
  ["K03 track name differs (Live prefix)", (rb) => { rb.track_name = "1-" + rb.track_name; }],
  ["clip name differs", (rb) => { rb.clip_name = rb.clip_name.replace("?", ""); }],
  ["color_index of another level", (rb) => { rb.color_index = 14; }],
  ["color_index missing", (rb) => { delete rb.color_index; }],
  ["file path differs", (rb) => { rb.file_path = "/lib/other/clip.wav"; }],
  ["warping 0", (rb) => { rb.warping = 0; }],
  ["a planned marker missing", (rb) => { rb.warp_markers.splice(1, 1); }],
  ["an extra marker", (rb) => { rb.warp_markers.splice(1, 0, { beat_time: 3, sample_time: 1.75 }); }],
  ["marker 3 ms off", (rb) => { rb.warp_markers[0] = { ...rb.warp_markers[0], sample_time: rb.warp_markers[0].sample_time + 0.003 }; }],
  ["marker beat off by 1e-5", (rb) => { rb.warp_markers[0] = { ...rb.warp_markers[0], beat_time: 1e-5 }; }],
  ["two tail-like markers", (rb) => { rb.warp_markers.push({ ...rb.warp_markers.at(-1) }); }],
  ["a lom.js check failed", (rb) => { rb.checks.push({ name: "markers", ok: false }); }],
  ["warp_markers missing", (rb) => { delete rb.warp_markers; }],
]) {
  test(`S1 checkReadback rejects: ${name}`, async () => {
    const f = s1Fixture();
    const rb = JSON.parse(JSON.stringify(f.rb));
    mutate(rb);
    assert.notEqual(await chk(rb, f), null);
  });
}

test("S1 marker 1.9 ms off passes, 2.1 ms fails (K08 boundary)", async () => {
  const f = s1Fixture();
  const at = (d) => { const rb = JSON.parse(JSON.stringify(f.rb)); rb.warp_markers[0].sample_time += d; return rb; };
  assert.equal(await chk(at(0.0019), f), null);
  assert.notEqual(await chk(at(0.0021), f), null);
});

test("S1/K03 brain: lom.js says inserted with all its checks ok, but the track name differs -> ack failed READBACK_MISMATCH", async () => {
  const svc = await new FakeService().listen();
  const dir = tmpLib(); const p = path.join(dir, "clip.wav"); fs.writeFileSync(p, "x");
  const ev = svc.append("capture.insert", crypto.randomUUID(), insertPayload({ clip_path: p, level: "yellow" }));
  const f = s1Fixture();
  const lom = { exec: async () => ({ status: "inserted", readback: { ...f.rb, file_path: p, track_name: "1-Artist – Title" } }), hung: () => false };
  const brain = createBrain({ client: createClient({ baseUrl: svc.baseUrl }), lom, instance: crypto.randomUUID(), config: FAST, log: () => {} });
  brain.start();
  await waitFor(() => svc.ackOf(ev.seq));
  assert.equal(svc.ackOf(ev.seq).status, "failed");
  assert.equal(svc.ackOf(ev.seq).error.code, "READBACK_MISMATCH");
  assert.match(svc.ackOf(ev.seq).error.message, /track_name/);
  await brain.stop(); await svc.close();
});

// ------------------------------------------------------------------ S3 / B07
test("S3 out-of-order batch [3,2,1] with 2's ack lost once: seq 1 is still delivered (contiguous watermark)", async () => {
  const r = await rig();
  try {
    const e1 = r.addCapture(), e2 = r.addCapture(), e3 = r.addCapture();
    r.svc.holder = { instance: r.brain.instance, seenAt: Date.now() };
    r.svc.fault((e) => e.path === "/v1/events", { status: 200, body: { lease: "inserter", cursor: 0,
      events: [e3, e2, e1].map((x) => JSON.parse(JSON.stringify(x))) } });
    r.svc.fault((e) => e.path === `/v1/events/${e2.seq}/ack`, "drop", 1);
    r.brain.start();
    await waitFor(() => [e1, e2, e3].every((e) => r.svc.ackOf(e.seq)), 5000);
    assert.equal(newTracks(r.fake).length, 3);
    await waitFor(() => r.brain.state().afterInserter === 3, 3000, "watermark reaches 3 (from the service cursor)");
  } finally { await r.done(); }
});

test("B07 the service replays an already acked seq: the device runs it (duplicate), no loop", async () => {
  const r = await rig();
  try {
    const ev = r.addCapture();
    r.brain.start();
    await waitFor(() => r.svc.ackOf(ev.seq));
    r.svc.fault((e) => e.path === "/v1/events", { status: 200, body: { lease: "inserter", cursor: ev.seq, events: [{ ...ev, ack: undefined }] } });
    await waitFor(() => r.lom.sent.length === 2);
    await waitFor(() => ackReqs(r.svc, ev.seq).length === 2);
    await sleep(100);
    assert.equal(r.lom.sent.length, 2);
    assert.equal(newTracks(r.fake).length, 1);
  } finally { await r.done(); }
});

// ------------------------------------------------------------------ S4: missing P0 tests
test("F01 create_audio_track fails: ack failed TRACK_CREATE_FAILED, no clip ops, next event inserted", async () => {
  const r = await rig();
  try {
    const orig = r.fake.newTrack.bind(r.fake);
    r.fake.newTrack = () => null;                     // Live refuses the new track
    const a = r.addCapture();
    r.brain.start();
    await waitFor(() => r.svc.ackOf(a.seq));
    assert.equal(r.svc.ackOf(a.seq).error.code, "TRACK_CREATE_FAILED");
    assert.ok(!r.fake.calls.some((c) => c.name === "create_audio_clip"));
    r.fake.newTrack = orig;
    const b = r.addCapture();
    await waitFor(() => r.svc.ackOf(b.seq));
    assert.equal(r.svc.ackOf(b.seq).status, "inserted");
  } finally { await r.done(); }
});

test("F09 an exception inside the batch: logged, status error, LOOP_ERROR to UI, loop continues and acks", async () => {
  const svc = await new FakeService().listen();
  const dir = tmpLib(); const p = path.join(dir, "clip.wav"); fs.writeFileSync(p, "x");
  const fake = new FakeLive({ files: { [p]: { lengthSec: 16.75 } } });
  const real = fakeLomBridge(fake);
  let n = 0;
  const lom = { ...real, exec: (req, t) => { if (n++ === 0) throw new Error("bridge exploded"); return real.exec(req, t); },
    hung: () => real.hung(), takeLateResults: () => real.takeLateResults() };
  const statuses = [], errors = [], logs = [];
  const brain = createBrain({ client: createClient({ baseUrl: svc.baseUrl }), lom, instance: crypto.randomUUID(), config: FAST,
    log: (l, m) => logs.push([l, m]) });
  brain.registerUi({ onStatus: (s) => statuses.push(s.status), onError: (e) => errors.push(e.code) });
  const ev = svc.append("capture.insert", crypto.randomUUID(), insertPayload({ clip_path: p }));
  brain.start();
  await waitFor(() => svc.ackOf(ev.seq), 5000);
  assert.equal(svc.ackOf(ev.seq).status, "inserted");
  assert.ok(statuses.includes("error"));
  assert.ok(errors.includes("LOOP_ERROR"));
  assert.ok(logs.some(([l, m]) => l === "ERROR" && /bridge exploded/.test(m)));
  await brain.stop(); await svc.close();
});

test("R03 uncaughtException: posts ERROR, reports stopped, exits 1 (the patcher restarts Node)", async () => {
  const proc = new EventEmitter();
  const exits = [], posts = [];
  let fatal = 0;
  proc.exit = (c) => exits.push(c);
  installCrashHandlers(proc, { post: (l, m) => posts.push([l, m]), onFatal: () => fatal++, exitDelayMs: 5 });
  proc.emit("uncaughtException", new Error("kaboom"));
  await sleep(20);
  assert.deepEqual(exits, [1]);
  assert.equal(fatal, 1);
  assert.ok(posts.some(([l, m]) => l === "ERROR" && /kaboom/.test(m)));
  proc.emit("unhandledRejection", new Error("meh"));
  assert.deepEqual(exits, [1], "a rejection is logged, not fatal");
});

test("V04 slow executor (300 ms): no poll at all between sending the op list and the ack", async () => {
  const r = await rig({ hang: true, config: { opTimeoutMs: 3000 } });
  try {
    r.brain.start();
    await waitFor(() => r.brain.state().status === "ok");
    const ev = r.addCapture();
    await waitFor(() => r.lom.sent.length === 1);
    const tSent = Date.now();
    await sleep(300);
    r.lom.release();
    await waitFor(() => r.svc.ackOf(ev.seq));
    const tAck = ackReqs(r.svc, ev.seq)[0].t;
    const inside = polls(r.svc).filter((p) => p.t > tSent && p.t < tAck);
    assert.equal(inside.length, 0);
    assert.ok(tAck - tSent >= 290);
  } finally { await r.done(); }
});

// ------------------------------------------------------------------ S5, S6, m3, m4
test("S5 Apply shares the executor lock with inserts and is refused while the executor is hung", async () => {
  const r = await rig({ hang: true, config: { opTimeoutMs: 150 } });
  try {
    const ev = r.addCapture();
    r.brain.start();
    await waitFor(() => r.lom.sent.length === 1);
    const apply = { id: "apply-1", mode: "apply", ops: [["set_clip_name", "$selected_clip", "x"], ["readback", {}]] };
    const pending = r.brain.exec(apply);
    await sleep(50);
    assert.equal(r.lom.sent.length, 1, "Apply waits for the insert");
    await waitFor(() => r.svc.ackOf(ev.seq));         // insert timed out
    const res = await pending;                         // Apply ran after the insert timed out ...
    assert.ok(res.timed_out || res.status);
    assert.equal(r.lom.sent.length, 2);
    const refused = await r.brain.exec({ ...apply, id: "apply-2" });   // ... and now the executor is hung
    assert.equal(refused.error.code, "EXECUTOR_BUSY");
    assert.equal(r.lom.sent.length, 2);
  } finally { await r.done(); }
});

test("S6 lom.js reload ('device ready') clears a hung executor: the device goes back to inserting", async () => {
  const r = await rig({ hang: true, config: { opTimeoutMs: 100 } });
  try {
    const ev = r.addCapture();
    r.brain.start();
    await waitFor(() => r.svc.ackOf(ev.seq) && r.brain.state().status === "error");
    r.lom.onLog("device ready; dir /x");
    r.lom.setHang(false);
    await waitFor(() => r.brain.state().status === "ok", 4000);
    const b = r.addCapture();
    await waitFor(() => r.svc.ackOf(b.seq), 4000);
    assert.equal(r.svc.ackOf(b.seq).status, "inserted");
  } finally { await r.done(); }
});

test("S6 bridge.resetIfStale: only when lom.js answered a ping after the hang and the hang is old enough", async () => {
  let t = 1000;
  const sent = [];
  const br = createLomBridge((j) => sent.push(j), { now: () => t, ping: () => sent.push("ping") });
  const p = br.exec({ id: "x", mode: "insert", ops: [["readback", {}]] }, 1);
  await p;
  assert.ok(br.hung());
  t = 5000;
  assert.equal(br.resetIfStale(3000), false, "no pong yet");
  br.ping(); br.onLog("pong engine=v8");
  assert.equal(br.resetIfStale(10000), false, "not old enough");
  assert.equal(br.resetIfStale(3000), true);
  assert.equal(br.hung(), false);
});

test("m3 request ids carry a per-boot nonce: two boots never reuse ev<seq>.1", async () => {
  const ids = [];
  for (let i = 0; i < 2; i++) {
    const r = await rig();
    const ev = r.addCapture();
    r.brain.start();
    await waitFor(() => r.svc.ackOf(ev.seq));
    ids.push(r.lom.sent[0].id);
    await r.done();
  }
  assert.notEqual(ids[0], ids[1]);
  assert.match(ids[0], /^ev1\.[0-9a-f]{6}\.1$/);
});

test("m4 control characters in a clip path are rejected", () => {
  const ev = { seq: 1, type: "capture.insert", capture_id: "c", stale: false, payload: insertPayload({ clip_path: "/a/b\nc/clip.wav" }) };
  assert.equal(planInsert(ev).error.code, "BAD_PATH");
});

test("S2 /health is re-read after a recovery (library_root appears once the service is up)", async () => {
  const lib = tmpLib();
  const svc = await new FakeService({ libraryRoot: lib }).listen();
  const port = svc.port;
  await svc.close();
  const r = await rig({ svc });
  try {
    r.brain.start();
    await waitFor(() => r.brain.state().status === "service down");
    await svc.listen(port);
    await waitFor(() => r.brain.state().status === "ok", 4000);
    await waitFor(() => r.brain.state().libraryRoot === lib, 2000);
  } finally { await r.done(); }
});
