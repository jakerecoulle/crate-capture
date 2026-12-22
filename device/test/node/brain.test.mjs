// Brain tests: real HTTP FakeService + FakeLom (real lom.js). IDs refer to .team/features/F8/test-plan.md.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { rig, waitFor, newTracks, FAST, insertPayload, tmpLib, fakeLomBridge } from "./harness.mjs";
import { FakeService } from "./fake_service.mjs";
import { FakeLive } from "../lom/fake_lom.mjs";
import { createBrain, loadInstanceId, createLomBridge } from "../../src/node/main.mjs";
import { createClient } from "../../src/node/client.mjs";
import { PALETTE } from "../lom/fake_lom.mjs";

const polls = (svc, from = 0) => svc.log.slice(from).filter((e) => e.path === "/v1/events");
const ackReqs = (svc) => svc.log.filter((e) => e.path.endsWith("/ack"));
const ui = (r, name) => r.uiCalls.filter(([n]) => n === name).map(([, a]) => a);

// ------------------------------------------------------------------ happy path, ack after readback
test("A01/K01/K02/K13/B01 poll -> ops -> readback -> ack inserted; request shape; ack after the lom result", async () => {
  const r = await rig();
  try {
    const ev = r.addCapture({ level: "yellow" });
    r.brain.start();
    await waitFor(() => r.svc.ackOf(ev.seq), 5000, "ack");
    const ack = r.svc.ackOf(ev.seq);
    assert.equal(ack.status, "inserted");
    assert.equal(ack.instance, r.brain.instance);
    assert.ok(ack.readback.checks.length >= 5 && ack.readback.checks.every((c) => c.ok));
    assert.equal(ack.readback.file_path, ev.payload.clip_path);
    assert.equal(ack.readback.clip_name, ev.payload.clip_name);
    assert.equal(ack.readback.color_index, 59);
    assert.equal(newTracks(r.fake).length, 1);
    const p = polls(r.svc)[0];
    assert.deepEqual(Object.keys(p.query).sort(), ["after", "instance", "role", "timeout"]);
    assert.equal(p.query.role, "inserter");
    assert.equal(p.headers.origin, null);
    // the readback op ran before the ack request was made
    const ackT = ackReqs(r.svc)[0].t;
    assert.ok(r.lom.sent.length === 1 && r.lom.sent[0].ops.at(-1)[0] === "readback");
    assert.ok(ui(r, "onInserted").length === 1 && ui(r, "onInserted")[0].t === undefined);
    assert.ok(ackT >= polls(r.svc)[0].t);
    await waitFor(() => r.brain.state().status === "ok");
  } finally { await r.done(); }
});

test("K02 the ack is never sent before lom.js answers (hung executor: no ack until result)", async () => {
  const r = await rig({ hang: true, config: { opTimeoutMs: 3000 } });
  try {
    const ev = r.addCapture();
    r.brain.start();
    await waitFor(() => r.lom.sent.length === 1);
    await new Promise((res) => setTimeout(res, 150));
    assert.equal(ackReqs(r.svc).length, 0);
    const pollsBefore = polls(r.svc).length;
    await new Promise((res) => setTimeout(res, 150));
    assert.equal(polls(r.svc).length, pollsBefore, "V04/A10: no poll while ops run");
    r.lom.release();
    await waitFor(() => r.svc.ackOf(ev.seq));
    assert.equal(r.svc.ackOf(ev.seq).status, "inserted");
  } finally { await r.done(); }
});

// ------------------------------------------------------------------ stale
test("S01/S04 stale -> ack inboxed, no LOM op, UI gets level and reasons", async () => {
  const r = await rig();
  try {
    const ev = r.addCapture({ level: "red", eventOpts: { stale: true } });
    r.brain.start();
    await waitFor(() => r.svc.ackOf(ev.seq));
    assert.equal(r.svc.ackOf(ev.seq).status, "inboxed");
    assert.equal(r.lom.sent.length, 0);
    assert.equal(r.fake.calls.length, 0);
    const inb = ui(r, "onInboxed")[0];
    assert.equal(inb.level, "red");
    assert.deepEqual(inb.reasons, ["ANALYZER_UNAVAILABLE"]);
  } finally { await r.done(); }
});

test("S03/A7 missing stale -> inboxed, never an auto-insert", async () => {
  const r = await rig();
  try {
    const ev = r.addCapture({ eventOpts: { omitStale: true } });
    r.brain.start();
    await waitFor(() => r.svc.ackOf(ev.seq));
    assert.equal(r.svc.ackOf(ev.seq).status, "inboxed");
    assert.equal(r.lom.sent.length, 0);
  } finally { await r.done(); }
});

test("S02 created_offline with stale:false is inserted (the service decides stale)", async () => {
  const r = await rig();
  try {
    const ev = r.addCapture({ eventOpts: { created_offline: true, stale: false } });
    r.brain.start();
    await waitFor(() => r.svc.ackOf(ev.seq));
    assert.equal(r.svc.ackOf(ev.seq).status, "inserted");
  } finally { await r.done(); }
});

test("S05 a stale batch of 20 acks in order, no insert, < 2 s; S06 then a forced redeliver inserts", async () => {
  const r = await rig();
  try {
    const evs = Array.from({ length: 20 }, () => r.addCapture({ eventOpts: { stale: true } }));
    const t0 = Date.now();
    r.brain.start();
    await waitFor(() => evs.every((e) => r.svc.ackOf(e.seq)));
    assert.ok(Date.now() - t0 < 2000);
    assert.deepEqual(ackReqs(r.svc).map((a) => Number(a.path.split("/")[3])), evs.map((e) => e.seq));
    assert.equal(r.lom.sent.length, 0);
    const again = r.svc.redeliver(evs[3].capture_id);
    await waitFor(() => r.svc.ackOf(again.seq));
    assert.equal(r.svc.ackOf(again.seq).status, "inserted");
    assert.equal(newTracks(r.fake).length, 1);
  } finally { await r.done(); }
});

// ------------------------------------------------------------------ lease / observer
test("V01 lease observer with a capture.insert (service bug): no ops, no ack, error to UI", async () => {
  const r = await rig();
  try {
    const ev = r.addCapture();
    const scripted = { events: [JSON.parse(JSON.stringify({ ...ev }))], lease: "observer", cursor: 0 };
    r.svc.fault((e) => e.path === "/v1/events", { status: 200, body: scripted }, 1);
    r.brain.start();
    await waitFor(() => ui(r, "onError").some((e) => e.code === "OBSERVER_GOT_INSERT"));
    assert.equal(r.lom.sent.length, 0);
    assert.equal(ackReqs(r.svc).length, 0);
    await waitFor(() => ui(r, "onStatus").some((s) => s.status === "observer"));
  } finally { await r.done(); }
});

test("V02/V03/V05 sticky lease: second instance is observer, gets review.changed, takes over when the holder goes silent", async () => {
  const svc = await new FakeService({ leaseMode: "sticky", holderSilenceS: 0.4 }).listen();
  const a = await rig({ svc });
  const b = await rig({ svc, config: { holderSilenceS: 0.4 } });
  try {
    a.brain.start();
    await waitFor(() => a.brain.state().status === "ok");
    b.brain.start();
    await waitFor(() => b.brain.state().status === "observer");
    const rc = svc.append("review.changed", crypto.randomUUID(), { capture_id: crypto.randomUUID() });
    await waitFor(() => ui(b, "onReviewChanged").some((x) => x.seq === rc.seq));
    assert.ok(polls(svc).some((p) => p.query.instance === b.brain.instance && p.query.role === "observer"));
    await a.brain.stop();
    const ev = b.addCapture();
    await waitFor(() => svc.ackOf(ev.seq), 5000, "b inserts after takeover");
    assert.equal(svc.ackOf(ev.seq).instance, b.brain.instance);
    assert.equal(newTracks(a.fake).length, 0);
    assert.equal(newTracks(b.fake).length, 1);
    await waitFor(() => b.brain.state().status === "ok");
  } finally { await a.brain.stop(); await b.brain.stop(); await svc.close(); }
});

test("V06b lease lost on an ack mid-batch: the rest of the batch is not run", async () => {
  const r = await rig();
  try {
    const a = r.addCapture(), b = r.addCapture();
    r.svc.fault((e) => e.path.endsWith("/ack"), { status: 409, body: { error: { code: "NOT_LEASE_HOLDER", message: "x", retryable: false } } }, 1);
    r.brain.start();
    await waitFor(() => ui(r, "onError").some((e) => e.code === "LEASE_LOST"));
    assert.equal(r.lom.sent.length, 1, "b was not run after the lease was lost");
    await waitFor(() => r.svc.ackOf(a.seq) && r.svc.ackOf(b.seq), 5000);
    assert.equal(newTracks(r.fake).length, 2);
  } finally { await r.done(); }
});

test("V06 ack 409 NOT_LEASE_HOLDER: dropped, UI warns LEASE_LOST, device turns observer, no retry loop", async () => {
  const r = await rig();
  try {
    const ev = r.addCapture();
    r.svc.fault((e) => e.path.endsWith("/ack"), { status: 409, body: { error: { code: "NOT_LEASE_HOLDER", message: "x", retryable: false } } }, 1);
    r.brain.start();
    await waitFor(() => ui(r, "onError").some((e) => e.code === "LEASE_LOST"));
    assert.equal(ackReqs(r.svc).length, 1);
    assert.equal(ui(r, "onAckRejected")[0].code, "NOT_LEASE_HOLDER");
    assert.equal(r.brain.state().mode !== undefined, true);
    // the event is redelivered when we take the lease again: duplicate, one track
    await waitFor(() => r.svc.ackOf(ev.seq), 5000, "redelivered ack");
    assert.equal(r.svc.ackOf(ev.seq).status, "duplicate");
    assert.equal(newTracks(r.fake).length, 1);
  } finally { await r.done(); }
});

test("V07 two Live instances on one service (sticky lease): each capture inserted exactly once overall", async () => {
  const svc = await new FakeService({ leaseMode: "sticky" }).listen();
  const a = await rig({ svc });
  const b = await rig({ svc });
  try {
    a.brain.start(); b.brain.start();
    const evs = [];
    for (let i = 0; i < 6; i++) { const ra = i % 2 ? a : b; evs.push(ra.addCapture()); }
    // the files exist on disk for both; make them loadable in both fake sets
    for (const e of evs) { a.fake.files[e.payload.clip_path] = { lengthSec: 16.75 }; b.fake.files[e.payload.clip_path] = { lengthSec: 16.75 }; }
    await waitFor(() => evs.every((e) => svc.ackOf(e.seq)), 8000);
    assert.equal(newTracks(a.fake).length + newTracks(b.fake).length, 6);
    assert.ok(evs.every((e) => svc.ackOf(e.seq).status === "inserted"));
  } finally { await a.brain.stop(); await b.brain.stop(); await svc.close(); }
});

// ------------------------------------------------------------------ backoff and restarts
test("B03 service down: status 'service down', backoff grows then caps; recovers on the same port", async () => {
  const r = await rig({ config: { backoffMs: [50, 100, 200, 300] } });
  try {
    const port = r.svc.port;
    await r.svc.close();
    const t0 = Date.now();
    r.brain.start();
    await waitFor(() => r.brain.state().counters.poll_errors >= 5, 5000);
    assert.equal(r.brain.state().status, "service down");
    const el = Date.now() - t0;
    assert.ok(el >= 50 + 100 + 200 + 300 - 30, `backoff too fast: ${el} ms`);
    await r.svc.listen(port);
    const ev = r.addCapture();
    await waitFor(() => r.svc.ackOf(ev.seq), 3000);
    assert.equal(r.brain.state().status, "ok");
  } finally { await r.done(); }
});

test("B04 5xx, 503, garbage HTML, events-not-array: backoff, no event processed from garbage", async () => {
  const r = await rig();
  try {
    const isPoll = (e) => e.path === "/v1/events";
    r.svc.fault(isPoll, { status: 500 });
    r.svc.fault(isPoll, { status: 503, body: { error: { code: "NOT_READY", message: "x", retryable: true } } });
    r.svc.fault(isPoll, "garbage");
    r.svc.fault(isPoll, { status: 200, body: { events: "nope", lease: "inserter" } });
    r.svc.fault(isPoll, { status: 200, body: { events: [], lease: "boss" } });
    const ev = r.addCapture();
    r.brain.start();
    await waitFor(() => r.svc.ackOf(ev.seq), 5000);
    assert.equal(r.brain.state().counters.poll_errors, 5);
    assert.equal(r.lom.sent.length, 1);
  } finally { await r.done(); }
});

test("B05 service restart mid-poll (socket killed): reconnects, same instance, no duplicate, nothing skipped", async () => {
  const r = await rig({ config: { pollTimeoutS: 5 } });
  try {
    r.brain.start();
    await waitFor(() => polls(r.svc).length >= 1);
    await new Promise((res) => setTimeout(res, 50));    // poll is parked in the long-poll
    const port = r.svc.port;
    await r.svc.close();
    const ev = r.addCapture();                          // appended while down (persisted like SQLite)
    await new Promise((res) => setTimeout(res, 100));
    await r.svc.listen(port);
    await waitFor(() => r.svc.ackOf(ev.seq), 5000);
    assert.equal(r.svc.ackOf(ev.seq).status, "inserted");
    assert.equal(newTracks(r.fake).length, 1);
    assert.ok(new Set(polls(r.svc).map((p) => p.query.instance)).size === 1);
  } finally { await r.done(); }
});

test("B02 an empty long-poll is not an error (no backoff); B10 one poll in flight at a time", async () => {
  const r = await rig({ config: { pollTimeoutS: 0.2 } });
  try {
    r.brain.start();
    await waitFor(() => polls(r.svc).length >= 4, 3000);
    assert.equal(r.brain.state().counters.poll_errors, 0);
    const ts = polls(r.svc).map((p) => p.t);
    assert.equal(polls(r.svc)[0].query.timeout, "0", "first poll returns at once (status dot)");
    assert.equal(polls(r.svc)[1].query.timeout, "0.2");
    for (let i = 2; i < ts.length; i++) assert.ok(ts[i] - ts[i - 1] >= 150, "polls overlap");
  } finally { await r.done(); }
});

test("B06/T16 fresh device after acked history: nothing replayed", async () => {
  const r = await rig();
  try {
    for (let i = 0; i < 3; i++) { const e = r.addCapture(); e.ack = { status: "inserted", instance: "old" }; }
    r.brain.start();
    await waitFor(() => polls(r.svc).length >= 2);
    assert.equal(r.lom.sent.length, 0);
    assert.equal(polls(r.svc)[0].query.after, "0");
  } finally { await r.done(); }
});

test("B08 stop() aborts the in-flight long-poll promptly and makes no further requests", async () => {
  const r = await rig({ config: { pollTimeoutS: 20 } });
  try {
    r.brain.start();
    await waitFor(() => polls(r.svc).length === 2);   // the second one is the 20 s long-poll
    await new Promise((res) => setTimeout(res, 50));
    const t0 = Date.now();
    await r.brain.stop();
    assert.ok(Date.now() - t0 < 500);
    const n = r.svc.log.length;
    await new Promise((res) => setTimeout(res, 100));
    assert.equal(r.svc.log.length, n);
    assert.equal(r.brain.state().status, "stopped");
  } finally { await r.done(); }
});

test("R05 events queued while Node was down are all delivered once on start", async () => {
  const r = await rig();
  try {
    const evs = [r.addCapture(), r.addCapture({ level: "yellow" }), r.addCapture({ level: "red" })];
    r.brain.start();
    await waitFor(() => evs.every((e) => r.svc.ackOf(e.seq)));
    assert.deepEqual(evs.map((e) => r.svc.ackOf(e.seq).status), ["inserted", "inserted", "inserted"]);
    assert.equal(newTracks(r.fake).length, 3);
  } finally { await r.done(); }
});

// ------------------------------------------------------------------ T15 and replay
// Node is killed after Live inserted but before any ack reached the service. Deterministic: every ack from
// boot 1 is lost on the wire (matched by a header only boot 1 sends), so no ack of boot 1 can ever land.
async function crashBeforeAck(n) {
  const svc = await new FakeService({ holderSilenceS: 0.2 }).listen();
  const dir = tmpLib();
  const fake = new FakeLive({ files: {} });
  const evs = Array.from({ length: n }, (_, i) => {
    const p = path.join(dir, `c${i}`, "clip.wav");
    fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, "x");
    fake.files[p] = { lengthSec: 16.75 };
    return svc.append("capture.insert", crypto.randomUUID(), insertPayload({ clip_path: p }));
  });
  svc.fault((e) => e.headers.brain === "1" && e.path.endsWith("/ack"), "drop", 1e9);
  const boot1Fetch = (url, init) => fetch(url, { ...init, headers: { ...(init.headers ?? {}), "x-test-brain": "1" } });
  const lom1 = fakeLomBridge(fake);
  const brain1 = createBrain({ client: createClient({ baseUrl: svc.baseUrl, fetch: boot1Fetch }), lom: lom1,
    instance: crypto.randomUUID(), config: FAST, log: () => {} });
  brain1.start();
  await waitFor(() => lom1.sent.length >= 1 && ackReqs(svc).some((a) => a.status === "drop"), 5000, "a lost ack");
  await brain1.stop();                   // "kill -9" of Node
  assert.equal(evs.filter((e) => svc.ackOf(e.seq)).length, 0, "boot 1 delivered no ack");
  // Node restarts (B2: new per-boot instance; the old lease expires), same Live set, a fresh lom.js bridge
  const lom2 = fakeLomBridge(fake);
  const brain2 = createBrain({ client: createClient({ baseUrl: svc.baseUrl }), lom: lom2, instance: crypto.randomUUID(),
    config: { ...FAST, holderSilenceS: 0.2 }, log: () => {} });
  brain2.start();
  await waitFor(() => evs.every((e) => svc.ackOf(e.seq)), 8000, "acks after restart");
  await brain2.stop(); await svc.close();
  return { evs, svc, fake, sent1: lom1.sent.length, sent2: lom2.sent };
}

test("D01/A06/T15 device crash after insert, before ack: redelivery acks duplicate; one track", async () => {
  const { evs, svc, fake, sent2 } = await crashBeforeAck(1);
  assert.equal(svc.ackOf(evs[0].seq).status, "duplicate");
  assert.equal(newTracks(fake).length, 1);
  // the duplicate was found by reading Live back (find_clip_by_path on the capture's own clip path), not by timing
  assert.equal(sent2[0].ops[0][0], "find_clip_by_path");
  assert.ok(sent2[0].ops[0][1].includes(evs[0].payload.clip_path.split("/").at(-2)));
  assert.equal(svc.ackOf(evs[0].seq).readback.file_path, evs[0].payload.clip_path);
});

test("D05 replay after a crash: every capture ends inserted|duplicate, exactly one track each", async () => {
  const { evs, svc, fake } = await crashBeforeAck(5);
  assert.ok(evs.every((e) => ["inserted", "duplicate"].includes(svc.ackOf(e.seq).status)));
  assert.equal(svc.acks().filter((a) => a.status === "duplicate").length >= 1, true);
  assert.equal(newTracks(fake).length, 5);
  const paths = newTracks(fake).map((t) => t.slots[0].clip.file_path);
  assert.equal(new Set(paths).size, 5);
});

test("D02/M04 same seq twice in one batch: handled once", async () => {
  const r = await rig();
  try {
    const ev = r.addCapture();
    r.svc.appendRaw(JSON.parse(JSON.stringify({ ...ev, ack: undefined })));
    r.brain.start();
    await waitFor(() => r.svc.ackOf(ev.seq));
    await new Promise((res) => setTimeout(res, 100));
    assert.equal(r.lom.sent.length, 1);
    assert.equal(ackReqs(r.svc).length, 1);
    assert.ok(r.log.some(([, m]) => /twice in one batch/.test(m)));
  } finally { await r.done(); }
});

test("D03 two captures with the same clip_path: second is duplicate", async () => {
  const r = await rig();
  try {
    const a = r.addCapture();
    const b = r.addCapture({ clip_path: a.payload.clip_path });
    r.brain.start();
    await waitFor(() => r.svc.ackOf(b.seq));
    assert.equal(r.svc.ackOf(b.seq).status, "duplicate");
    assert.equal(newTracks(r.fake).length, 1);
  } finally { await r.done(); }
});

test("D04 user deleted the track, redeliver: inserted again", async () => {
  const r = await rig();
  try {
    const a = r.addCapture();
    r.brain.start();
    await waitFor(() => r.svc.ackOf(a.seq));
    r.fake.tracks.pop();
    const again = r.svc.redeliver(a.capture_id);
    await waitFor(() => r.svc.ackOf(again.seq));
    assert.equal(r.svc.ackOf(again.seq).status, "inserted");
  } finally { await r.done(); }
});

// ------------------------------------------------------------------ failure paths
test("F02 clip cannot load: track kept, renamed '? capture failed', red; ack failed CLIP_CREATE_FAILED", async () => {
  const r = await rig();
  try {
    const ev = r.addCapture();
    delete r.fake.files[ev.payload.clip_path];
    r.brain.start();
    await waitFor(() => r.svc.ackOf(ev.seq));
    const ack = r.svc.ackOf(ev.seq);
    assert.equal(ack.status, "failed");
    assert.equal(ack.error.code, "CLIP_CREATE_FAILED");
    assert.equal(newTracks(r.fake)[0].name, "? capture failed");
    assert.equal(ui(r, "onInsertFailed")[0].code, "CLIP_CREATE_FAILED");
  } finally { await r.done(); }
});

test("F03/K05 warping never reaches 1: ack failed WARP_TIMEOUT, clip red with ' !'", async () => {
  const r = await rig({ fakeOpts: { warpingNever: true } });
  try {
    const ev = r.addCapture();
    r.brain.start();
    await waitFor(() => r.svc.ackOf(ev.seq));
    const ack = r.svc.ackOf(ev.seq);
    assert.equal(ack.status, "failed");
    assert.equal(ack.error.code, "WARP_TIMEOUT");
    assert.ok(newTracks(r.fake)[0].slots[0].clip.name.endsWith(" !"));
  } finally { await r.done(); }
});

test("K04/A5 Live truncates the clip name: ack failed READBACK_MISMATCH, not inserted", async () => {
  const r = await rig({ fakeOpts: { nameMaxLen: 8 } });
  try {
    const ev = r.addCapture();
    r.brain.start();
    await waitFor(() => r.svc.ackOf(ev.seq));
    assert.equal(r.svc.ackOf(ev.seq).status, "failed");
    assert.equal(r.svc.ackOf(ev.seq).error.code, "READBACK_MISMATCH");
  } finally { await r.done(); }
});

test("L05 Live palette maps yellow to the red index: ack failed, never inserted", async () => {
  const palette = PALETTE.map(([i, rgb]) => (rgb === 0xffe600 ? [14, rgb] : [i, rgb]));
  const r = await rig({ fakeOpts: { palette } });
  try {
    const ev = r.addCapture({ level: "yellow" });
    r.brain.start();
    await waitFor(() => r.svc.ackOf(ev.seq));
    assert.equal(r.svc.ackOf(ev.seq).status, "failed");
  } finally { await r.done(); }
});

test("K06/K07 markers cannot be set (adds fail): ack failed WARP_FAILED with the readback", async () => {
  const r = await rig({ fakeOpts: { failAdds: 1000 } });
  try {
    const ev = r.addCapture();
    r.brain.start();
    await waitFor(() => r.svc.ackOf(ev.seq));
    const ack = r.svc.ackOf(ev.seq);
    assert.equal(ack.status, "failed");
    assert.equal(ack.error.code, "WARP_FAILED");
    assert.ok(ack.readback && Array.isArray(ack.readback.warp_markers));
  } finally { await r.done(); }
});

test("F05/F06/A8 executor timeout: ack failed EXECUTOR_TIMEOUT, observer polls while hung, late insert -> redeliver duplicate", async () => {
  const r = await rig({ hang: true, config: { opTimeoutMs: 150 } });
  try {
    const ev = r.addCapture();
    r.brain.start();
    await waitFor(() => r.svc.ackOf(ev.seq));
    assert.equal(r.svc.ackOf(ev.seq).status, "failed");
    assert.equal(r.svc.ackOf(ev.seq).error.code, "EXECUTOR_TIMEOUT");
    await waitFor(() => r.brain.state().status === "error");
    const n = polls(r.svc).length;
    await waitFor(() => polls(r.svc).length > n);
    assert.ok(polls(r.svc, 0).slice(n).every((p) => p.query.role === "observer"), "no inserter poll while hung");
    r.lom.setHang(false);
    r.lom.release();                                   // the late result: Live finished after all
    await waitFor(() => !r.brain.state().hung);
    await waitFor(() => ui(r, "onLateResult").length === 1);
    assert.equal(ui(r, "onLateResult")[0].status, "inserted");
    assert.equal(newTracks(r.fake).length, 1);
    const again = r.svc.redeliver(ev.capture_id);
    await waitFor(() => r.svc.ackOf(again.seq));
    assert.equal(r.svc.ackOf(again.seq).status, "duplicate");
    assert.equal(newTracks(r.fake).length, 1);
    assert.equal(r.lom.sent.length, 2);
  } finally { await r.done(); }
});

test("F07 event 3 of 5 invalid: all five acked in order, 3 failed, 4 and 5 inserted", async () => {
  const r = await rig();
  try {
    const evs = [];
    for (let i = 0; i < 5; i++) evs.push(r.addCapture(i === 2 ? { payloadPatch: { color_rgb: 0x3dc300 }, level: "yellow" } : {}));
    r.brain.start();
    await waitFor(() => evs.every((e) => r.svc.ackOf(e.seq)));
    assert.deepEqual(ackReqs(r.svc).map((a) => Number(a.path.split("/")[3])), evs.map((e) => e.seq));
    assert.deepEqual(evs.map((e) => r.svc.ackOf(e.seq).status), ["inserted", "inserted", "failed", "inserted", "inserted"]);
    assert.equal(r.svc.ackOf(evs[2].seq).error.code, "COLOR_MISMATCH");
    assert.equal(r.lom.sent.length, 4, "rejected plan never reached lom.js");
  } finally { await r.done(); }
});

test("F08 PREVIOUS_INSERT_FAILED: ack failed with that code; UI gets a retry that redelivers", async () => {
  const r = await rig();
  try {
    const ev = r.addCapture();
    // a red " !" clip from an earlier failed attempt sits in the set
    const c = r.fake.putClip(r.fake.tracks[0], 3, ev.payload.clip_path, { name: "120 BPM · C maj !", warping: 1 });
    c.color_index = 14;
    r.brain.start();
    await waitFor(() => r.svc.ackOf(ev.seq));
    assert.equal(r.svc.ackOf(ev.seq).error.code, "PREVIOUS_INSERT_FAILED");
    assert.equal(newTracks(r.fake).length, 0);
    const f = ui(r, "onInsertFailed")[0];
    assert.equal(f.code, "PREVIOUS_INSERT_FAILED");
    assert.equal(f.level, "green");
    // user deletes that track's clip, then Retry
    r.fake.tracks[0].slots[3].clip = null;
    const { seq } = await f.retry();
    await waitFor(() => r.svc.ackOf(seq));
    assert.equal(r.svc.ackOf(seq).status, "inserted");
  } finally { await r.done(); }
});

test("K10/F04 executor says inserted with no/failed readback: ack failed READBACK_MISMATCH", async () => {
  for (const res of [{ status: "inserted" }, { status: "inserted", readback: { checks: [{ name: "clip_name", ok: false }], file_path: "/x" } },
    { status: "inserted", readback: [] }, { status: "duplicate", readback: { checks: [{ name: "a", ok: true }], file_path: "/elsewhere.wav" } },
    { status: "weird" }, null]) {
    const svc = await new FakeService().listen();
    const dir = tmpLib();
    const p = path.join(dir, "clip.wav"); fs.writeFileSync(p, "x");
    const lom = { exec: async () => (res ? { ...res } : { status: undefined }), hung: () => false };
    const brain = createBrain({ client: createClient({ baseUrl: svc.baseUrl }), lom, instance: crypto.randomUUID(), config: FAST, log: () => {} });
    const ev = svc.append("capture.insert", crypto.randomUUID(), insertPayload({ clip_path: p }));
    brain.start();
    await waitFor(() => svc.ackOf(ev.seq));
    const ack = svc.ackOf(ev.seq);
    assert.equal(ack.status, "failed", JSON.stringify(res));
    assert.match(ack.error.code, /^(READBACK_MISMATCH|OP_FAILED)$/);
    await brain.stop(); await svc.close();
  }
});

test("F12 a 10 KB error message is truncated in the ack", async () => {
  const svc = await new FakeService().listen();
  const dir = tmpLib(); const p = path.join(dir, "clip.wav"); fs.writeFileSync(p, "x");
  const lom = { exec: async () => ({ status: "failed", error: { code: "OP_FAILED", message: "é\n".repeat(5000) } }), hung: () => false };
  const brain = createBrain({ client: createClient({ baseUrl: svc.baseUrl }), lom, instance: crypto.randomUUID(), config: FAST, log: () => {} });
  const ev = svc.append("capture.insert", crypto.randomUUID(), insertPayload({ clip_path: p }));
  brain.start();
  await waitFor(() => svc.ackOf(ev.seq));
  assert.ok(svc.ackOf(ev.seq).error.message.length <= 500);
  await brain.stop(); await svc.close();
});

// ------------------------------------------------------------------ ack delivery
test("A04/A05/A07/A09 ack fails (drop, 500) then lands: no re-run of ops, no inserter poll until it lands", async () => {
  const r = await rig();
  try {
    const ev = r.addCapture();
    r.svc.fault((e) => e.path.endsWith("/ack"), "drop", 2);
    r.svc.fault((e) => e.path.endsWith("/ack"), { status: 500 }, 1);
    r.brain.start();
    await waitFor(() => r.svc.ackOf(ev.seq), 5000);
    const acks = ackReqs(r.svc);
    assert.equal(acks.length, 4);
    assert.equal(r.lom.sent.length, 1);
    const first = r.svc.log.indexOf(acks[0]), last = r.svc.log.indexOf(acks[3]);
    assert.equal(r.svc.log.slice(first, last).filter((e) => e.path === "/v1/events").length, 0);
  } finally { await r.done(); }
});

test("F10/F11 ack 404 and 400: dropped with an error, never retried forever; next event processed", async () => {
  const r = await rig();
  try {
    const a = r.addCapture(), b = r.addCapture(), c = r.addCapture();
    r.svc.fault((e) => e.path === `/v1/events/${a.seq}/ack`, { status: 404, body: { error: { code: "NOT_FOUND", message: "gone", retryable: false } } });
    r.svc.fault((e) => e.path === `/v1/events/${b.seq}/ack`, { status: 400, body: { error: { code: "BAD_REQUEST", message: "x", retryable: false } } });
    r.brain.start();
    await waitFor(() => r.svc.ackOf(c.seq));
    assert.deepEqual(ui(r, "onAckRejected").map((x) => x.code), ["NOT_FOUND", "BAD_REQUEST"]);
    assert.equal(ackReqs(r.svc).filter((x) => x.path.includes(`/${a.seq}/`)).length, 1);
  } finally { await r.done(); }
});

// ------------------------------------------------------------------ malformed / unknown
test("M01/M03/M09 unknown type warned and not acked; missing seq skipped; out-of-order processed as given", async () => {
  const r = await rig();
  try {
    const cid = crypto.randomUUID();
    const e2 = r.addCapture();
    const e1 = r.addCapture();
    r.svc.appendRaw({ seq: 900, type: "capture.cancel", capture_id: cid, created_at: "2026-12-21T10:00:00Z", payload: {} });
    r.svc.appendRaw({ type: "capture.insert", capture_id: cid, payload: {} });
    // scripted batch: out of order
    r.svc.fault((e) => e.path === "/v1/events", { status: 200, body: { lease: "inserter", cursor: 0,
      events: [r.svc.events[1], r.svc.events[0], r.svc.events[2], r.svc.events[3]].map((x) => JSON.parse(JSON.stringify(x))) } });
    r.svc.holder = { instance: r.brain.instance, seenAt: Date.now() };   // the scripted reply bypasses the lease
    r.brain.start();
    await waitFor(() => r.svc.ackOf(e1.seq) && r.svc.ackOf(e2.seq));
    assert.deepEqual(ackReqs(r.svc).map((a) => Number(a.path.split("/")[3])), [e1.seq, e2.seq]);
    await waitFor(() => ui(r, "onWarning").some((w) => w.code === "UNKNOWN_EVENT_TYPE"), 2000, "unknown-type warning");
    await waitFor(() => ui(r, "onError").some((w) => w.code === "INVALID_EVENT"), 2000, "malformed-event error");
    assert.ok(!ackReqs(r.svc).some((a) => a.path.includes("/900/")));
  } finally { await r.done(); }
});

test("O11 invalid insert event (no level) -> ack failed INVALID_EVENT, nothing in Live", async () => {
  const r = await rig();
  try {
    const ev = r.addCapture({ payloadPatch: { level: undefined } });
    r.brain.start();
    await waitFor(() => r.svc.ackOf(ev.seq));
    assert.equal(r.svc.ackOf(ev.seq).error.code, "INVALID_EVENT");
    assert.equal(r.fake.calls.length, 0);
  } finally { await r.done(); }
});

// ------------------------------------------------------------------ paths on disk
test("P04/A13 file missing, a directory, or 0 bytes -> CLIP_MISSING before any LOM op", async () => {
  const r = await rig();
  try {
    const missing = r.addCapture({ noFile: true });
    const dirEv = r.addCapture({ noFile: true });
    fs.mkdirSync(dirEv.payload.clip_path, { recursive: true });
    const empty = r.addCapture({ noFile: true });
    fs.mkdirSync(path.dirname(empty.payload.clip_path), { recursive: true });
    fs.writeFileSync(empty.payload.clip_path, "");
    r.brain.start();
    await waitFor(() => [missing, dirEv, empty].every((e) => r.svc.ackOf(e.seq)));
    for (const e of [missing, dirEv, empty]) assert.equal(r.svc.ackOf(e.seq).error.code, "CLIP_MISSING");
    assert.equal(r.lom.sent.length, 0);
  } finally { await r.done(); }
});

test("P07/A13 library root from /health: a clip outside it -> BAD_PATH", async () => {
  const lib = tmpLib();
  const r = await rig({ libraryRoot: lib });
  try {
    const outside = r.addCapture();                       // r.dir is another tmp dir
    const insideP = path.join(lib, "x", "clip.wav");
    const inside = r.addCapture({ clip_path: insideP });
    r.brain.start();
    await waitFor(() => r.svc.ackOf(inside.seq));
    assert.equal(r.svc.ackOf(outside.seq).error.code, "BAD_PATH");
    assert.equal(r.svc.ackOf(inside.seq).status, "inserted");
    assert.equal(r.brain.state().libraryRoot, lib);
  } finally { await r.done(); }
});

test("K09/P08/A6 path through a symlink: the realpath goes to Live; readback matches; inserted", async () => {
  const r = await rig();
  try {
    const ev0 = r.addCapture({ noFile: true });
    const real = path.join(r.dir, "real", "clip.wav");
    fs.mkdirSync(path.dirname(real), { recursive: true });
    fs.writeFileSync(real, "x");
    const link = path.join(r.dir, "link");
    fs.symlinkSync(path.join(r.dir, "real"), link);
    r.svc.events.pop();
    const ev = r.addCapture({ clip_path: path.join(link, "clip.wav"), noFile: true });
    r.fake.files[real] = { lengthSec: 16.75 };
    r.brain.start();
    await waitFor(() => r.svc.ackOf(ev.seq));
    assert.equal(r.svc.ackOf(ev.seq).status, "inserted");
    assert.equal(r.lom.sent[0].ops[0][1], real);
    assert.ok(ev0);
  } finally { await r.done(); }
});

// ------------------------------------------------------------------ UI hook
test("U02/U03 a throwing or never-settling UI hook never blocks inserts", async () => {
  const r = await rig();
  try {
    r.brain.registerUi({ onEvent() { throw new Error("boom"); }, onInserted: () => new Promise(() => {}),
      onStatus: async () => { throw new Error("async boom"); } });
    const evs = [r.addCapture(), r.addCapture()];
    r.brain.start();
    await waitFor(() => evs.every((e) => r.svc.ackOf(e.seq)));
    assert.ok(r.log.filter(([l, m]) => l === "ERROR" && /UI hook threw/.test(m)).length >= 1);
  } finally { await r.done(); }
});

test("U01/U04/U05 registerUi: replaces the previous set, unregister works, status replayed on register", async () => {
  const r = await rig();
  try {
    const a = [], b = [];
    r.brain.start();
    await waitFor(() => r.brain.state().status === "ok");
    r.brain.registerUi({ onInserted: (x) => a.push(x) });
    const off = r.brain.registerUi({ onInserted: (x) => b.push(x), onStatus: (s) => b.push(s) });
    assert.deepEqual(b[0], { status: "ok", detail: null });
    const e1 = r.addCapture();
    await waitFor(() => r.svc.ackOf(e1.seq));
    await waitFor(() => b.length === 2);
    assert.equal(a.length, 0);
    off();
    const e2 = r.addCapture();
    await waitFor(() => r.svc.ackOf(e2.seq));
    assert.equal(b.length, 2);
  } finally { await r.done(); }
});

// ------------------------------------------------------------------ bridge + instance id
test("bridge: missing id/mode or '..' path is never sent to lom.js", async () => {
  const sent = [];
  const br = createLomBridge((j) => sent.push(j));
  for (const req of [{ mode: "insert", ops: [["readback", {}]] }, { id: "a", ops: [["readback", {}]] },
    { id: "b", mode: "insert", ops: [["find_clip_by_path", "/a/../b.wav"]] }]) {
    const res = await br.exec(req, 100);
    assert.equal(res.status, "failed");
    assert.ok(res.not_sent);
  }
  assert.equal(sent.length, 0);
});

test("V08/A11 instance id persisted; corrupt file -> new id, no crash", () => {
  const dir = tmpLib();
  const f = path.join(dir, "sub", "device-id");
  const a = loadInstanceId(f);
  assert.match(a, /^[0-9a-f-]{36}$/);
  assert.equal(loadInstanceId(f), a);
  fs.writeFileSync(f, "garbage");
  const b = loadInstanceId(f);
  assert.notEqual(b, a);
  assert.equal(loadInstanceId(f), b);
});

test("G01 across a mixed run, Live saw only whitelisted calls; nothing touched tempo, transport or old tracks", async () => {
  const r = await rig();
  try {
    const before = r.fake.snapshot(r.fake.tracks.slice(2).map((t) => t.id));
    const evs = [r.addCapture(), r.addCapture({ level: "yellow" }), r.addCapture({ level: "red" }), r.addCapture({ eventOpts: { stale: true } })];
    r.brain.start();
    await waitFor(() => evs.every((e) => r.svc.ackOf(e.seq)));
    const names = new Set(r.fake.calls.map((c) => c.name));
    for (const n of names) assert.ok(["create_audio_track", "create_audio_clip", "name", "warping", "color", "add_warp_marker", "remove_warp_marker",
      "looping", "loop_start", "loop_end", "start_marker", "end_marker"].includes(n), n);   // M1 region: own new clip only
    const oldIds = r.fake.tracks.slice(0, 2).map((t) => t.id);
    assert.equal(r.fake.snapshot(r.fake.tracks.filter((t) => !oldIds.includes(t.id)).map((t) => t.id)), before);
    assert.equal(r.fake.tempo, 120);
  } finally { await r.done(); }
});
