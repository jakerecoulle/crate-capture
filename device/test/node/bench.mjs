// F8 bench: node device/test/node/bench.mjs
// Real HTTP FakeService + real lom.js on FakeLom + the brain with PRODUCTION timings
// (25 s long-poll, 15 s op timeout, backoff 1/2/5/10 s) unless a scenario says otherwise.
import crypto from "node:crypto";
import { rig, waitFor, newTracks, fakeLomBridge, insertPayload } from "./harness.mjs";
import { FakeService } from "./fake_service.mjs";
import { DEFAULTS, createBrain } from "../../src/node/main.mjs";
import { createClient } from "../../src/node/client.mjs";

const PROD = { ...DEFAULTS };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
const fmt = (x) => (typeof x === "number" ? x.toFixed(1) : x);
const out = [];
const row = (name, obj) => { out.push({ name, ...obj }); console.log(name.padEnd(44), JSON.stringify(obj)); };
const ackLatency = (svc, ev, t0) => svc.ackOf(ev.seq).at - t0;

// 1. backlog: 50 captures queued while Node was down, mixed levels
{
  const r = await rig({ config: PROD });
  const levels = ["green", "yellow", "red"];
  const evs = Array.from({ length: 50 }, (_, i) => r.addCapture({ level: levels[i % 3] }));
  const t0 = Date.now();
  r.brain.start();
  await waitFor(() => evs.every((e) => r.svc.ackOf(e.seq)), 30000);
  const st = evs.map((e) => r.svc.ackOf(e.seq).status);
  row("1 backlog 50 (R9 queue while down)", { ms_total: Date.now() - t0, per_event_ms: fmt((Date.now() - t0) / 50),
    inserted: st.filter((s) => s === "inserted").length, tracks: newTracks(r.fake).length, polls: r.brain.state().counters.polls });
  await r.done();
}

// 2. live arrivals: append while the device is parked in a 25 s long-poll; append -> ack latency
{
  const r = await rig({ config: PROD });
  r.brain.start();
  await waitFor(() => r.brain.state().status === "ok");
  const lat = [];
  for (let i = 0; i < 30; i++) {
    await sleep(20 + Math.random() * 40);
    const t0 = Date.now();
    const ev = r.addCapture({ level: i % 2 ? "yellow" : "green" });
    await waitFor(() => r.svc.ackOf(ev.seq), 20000);
    lat.push(ackLatency(r.svc, ev, t0));
  }
  row("2 append->ack latency, 30 arrivals (ms)", { p50: pct(lat, 0.5), p95: pct(lat, 0.95), max: Math.max(...lat),
    tracks: newTracks(r.fake).length, poll_errors: r.brain.state().counters.poll_errors });
  await r.done();
}

// 3. stale batch
{
  const r = await rig({ config: PROD });
  const evs = Array.from({ length: 20 }, () => r.addCapture({ eventOpts: { stale: true } }));
  const t0 = Date.now();
  r.brain.start();
  await waitFor(() => evs.every((e) => r.svc.ackOf(e.seq)));
  row("3 stale x20 -> inboxed", { ms: Date.now() - t0, inboxed: evs.filter((e) => r.svc.ackOf(e.seq).status === "inboxed").length,
    lom_requests: r.lom.sent.length, live_calls: r.fake.calls.length });
  await r.done();
}

// 4. service restart mid-poll (kill -9 style), production backoff
{
  const r = await rig({ config: PROD });
  r.brain.start();
  await waitFor(() => r.brain.state().status === "ok");
  await sleep(200);
  const port = r.svc.port;
  const tKill = Date.now();
  await r.svc.close();
  const ev = r.addCapture();               // persisted while down
  await sleep(3000);                        // service down 3 s
  const tUp = Date.now();
  await r.svc.listen(port);
  await waitFor(() => r.svc.ackOf(ev.seq), 20000);
  row("4 restart mid-poll, 3 s down", { status_while_down: "service down", recover_after_up_ms: r.svc.ackOf(ev.seq).at - tUp,
    poll_errors: r.brain.state().counters.poll_errors, down_ms: tUp - tKill, ack: r.svc.ackOf(ev.seq).status, tracks: newTracks(r.fake).length });
  await r.done();
}

// 5. 10 minutes down, simulated by backoff count: worst first-poll delay after the service returns is the cap (10 s)
row("5 backoff schedule (s)", { schedule: PROD.backoffMs.map((x) => x / 1000), cap_s: PROD.backoffMs.at(-1) / 1000 });

// 6. T15 crash before ack, 10 captures
{
  const svc = await new FakeService().listen();
  const instance = crypto.randomUUID();
  const r1 = await rig({ svc, instance, config: PROD });
  const evs = Array.from({ length: 10 }, () => r1.addCapture());
  svc.fault((e) => e.path.endsWith("/ack"), "drop", 1);
  svc.fault((e) => e.path.endsWith("/ack"), { stallMs: 60000 }, 1000);
  r1.brain.start();
  await waitFor(() => r1.lom.sent.length >= 1 && svc.log.filter((e) => e.path.endsWith("/ack")).length >= 2, 20000);
  await r1.brain.stop();
  svc.faults = [];
  const lom2 = fakeLomBridge(r1.fake);
  const b2 = createBrain({ client: createClient({ baseUrl: svc.baseUrl }), lom: lom2, instance, config: PROD, log: () => {} });
  const t0 = Date.now();
  b2.start();
  await waitFor(() => evs.every((e) => svc.ackOf(e.seq)), 20000);
  const st = evs.map((e) => svc.ackOf(e.seq).status);
  row("6 T15 crash before ack, 10 queued", { ms: Date.now() - t0, duplicate: st.filter((s) => s === "duplicate").length,
    inserted: st.filter((s) => s === "inserted").length, tracks: newTracks(r1.fake).length });
  await b2.stop(); await svc.close();
}

// 7. DRIFT_SEVERE 300 markers through the whole loop
{
  const r = await rig({ config: PROD });
  const len = 150.5;
  const ms = Array.from({ length: 300 }, (_, j) => ({ beat_time: j, sample_time: 0.5 * j }));
  ms.push({ beat_time: 301, sample_time: len });
  const ev = r.addCapture({ level: "red", clip_len_s: len, clip_name: "120 BPM? · C maj !", reasons: ["DRIFT_SEVERE"],
    warp: { mode: "markers", clip_mode: "region", markers: ms } });
  const t0 = Date.now();
  r.brain.start();
  await waitFor(() => r.svc.ackOf(ev.seq), 20000);
  const a = r.svc.ackOf(ev.seq);
  row("7 DRIFT_SEVERE 301 markers", { ms: a.at - t0, ack: a.status, markers_read: a.readback.warp_markers.length });
  await r.done();
}

// 8. two Live instances, 20 captures: sticky vs latest-wins lease (F6 decision input)
for (const leaseMode of ["sticky", "latest"]) {
  const svc = await new FakeService({ leaseMode }).listen();
  const a = await rig({ svc, config: { ...PROD, observerCheckMs: 1000 } });
  const b = await rig({ svc, config: { ...PROD, observerCheckMs: 1000 } });
  a.brain.start(); b.brain.start();
  await sleep(100);
  const evs = [];
  for (let i = 0; i < 20; i++) {
    const e = (i % 2 ? a : b).addCapture();
    a.fake.files[e.payload.clip_path] = b.fake.files[e.payload.clip_path] = { lengthSec: 16.75 };
    evs.push(e);
    await sleep(30);
  }
  await waitFor(() => evs.every((e) => svc.ackOf(e.seq)), 30000);
  await sleep(500);
  const ta = newTracks(a.fake).length, tb = newTracks(b.fake).length;
  row(`8 two instances, lease=${leaseMode}`, { tracks_a: ta, tracks_b: tb, total: ta + tb, captures: 20,
    acks_409: svc.log.filter((e) => e.path.endsWith("/ack") && e.status === 409).length });
  await a.brain.stop(); await b.brain.stop(); await svc.close();
}

// 9. transcript of a short session (request log)
{
  const r = await rig({ config: { ...PROD, pollTimeoutS: 1 } });
  r.brain.start();
  await waitFor(() => r.brain.state().status === "ok");
  const t0 = r.svc.log[0].t;
  const g = r.addCapture();
  const s = r.addCapture({ level: "yellow", eventOpts: { stale: true } });
  const bad = r.addCapture({ level: "yellow", clip_name: "120 BPM · C maj" });
  await waitFor(() => [g, s, bad].every((e) => r.svc.ackOf(e.seq)));
  const again = r.svc.redeliver(g.capture_id);
  await waitFor(() => r.svc.ackOf(again.seq));
  await r.brain.stop();
  console.log("\n9 transcript (t ms, request, status, ack body summary)");
  for (const e of r.svc.log) {
    const q = e.path === "/v1/events" ? `?role=${e.query.role}&after=${e.query.after}` : "";
    const b = e.body ? ` ${e.body.status}${e.body.error ? " " + e.body.error.code : ""}${e.body.readback ? " readback(" + e.body.readback.checks.length + " checks)" : ""}` : "";
    console.log(`  ${String(e.t - t0).padStart(5)}  ${e.method} ${e.path}${q} -> ${e.status}${b}`);
  }
  await r.svc.close();
}
console.log("\nJSON", JSON.stringify(out));
process.exit(0);
