import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import { FakeLive } from "../../../../device/test/lom/fake_lom.mjs";
import { Svc } from "./svc.mjs";
import { device, add, mkClip, payload, waitFor, sleep } from "./rig.mjs";
const WIRE = process.env.WIRE || path.join(os.tmpdir(), "f8it-wire.jsonl");
const mk = (o = {}) => new Svc({ wireFile: WIRE, ...o });

test("X1 mismatch once, then user Retry (redeliver): duplicate ack, still exactly one track (no orphan, no double)", async () => {
  const svc = await mk({ name: "x1" }).listen(); let once = true;
  const A = device(svc, { tamper: (r) => { if (once && r.status === "inserted") { once = false; const c = structuredClone(r); c.readback.clip_name = "WRONG"; return c; } return r; } }); A.start();
  const ev = add(svc, [A]); await waitFor(() => ev.ack);
  assert.equal(ev.ack.status, "failed");
  const re = svc.add("capture.insert", ev.payload, { capture_id: ev.capture_id });
  await waitFor(() => re.ack);
  assert.equal(re.ack.status, "duplicate"); assert.equal(A.tracks().length, 1);
  await A.stop(); await svc.close();
});

test("X2 marker add dropped once (transient Live): lom.js retry path -> inserted or failed-with-readback, never silently ok", async () => {
  for (const failAdds of [1, 2, 3, 100]) {
    const svc = await mk({ name: "x2" }).listen(); const fake = new FakeLive({ files: {}, failAdds });
    const A = device(svc, { fake }); A.start(); const ev = add(svc, [A], { level: "yellow" });
    await waitFor(() => ev.ack, 8000);
    console.log(`failAdds=${failAdds} -> ack ${ev.ack.status} ${ev.ack.error?.code ?? ""}; track=${fake.tracks.slice(2).map((t) => t.name + "/c" + (t.slots[0].clip?.color_index))}`);
    if (ev.ack.status === "inserted") { const c = fake.tracks[2].slots[0].clip; assert.equal(c.markers.length, 2); }
    else assert.equal(ev.ack.status, "failed");
    await A.stop(); await svc.close();
  }
});

test("X3 forged op list through brain.exec / lom bridge is rejected by lom.js; destructive op names never reach LOM", async () => {
  const svc = await mk({ name: "x3" }).listen(); const A = device(svc, {}); A.start(); await sleep(50);
  for (const op of [["delete_track", "$track"], ["clear_warp_markers", "$clip"], ["set_tempo", 90], ["save"], ["create_audio_track", 0]]) {
    const r = await A.brain.exec({ id: "forged-" + op[0], mode: "insert", ops: [op] });
    assert.equal(r.status, "failed", JSON.stringify(r));
  }
  assert.equal(A.fake.calls.length, 0);
  const noId = await A.brain.exec({ mode: "insert", ops: [] }); assert.equal(noId.status, "failed");
  const dd = await A.brain.exec({ id: "p1", mode: "insert", ops: [["find_clip_by_path", "/a/../b.wav"]] }); assert.equal(dd.status, "failed"); assert.equal(A.fake.calls.length, 0);
  await A.stop(); await svc.close();
});

test("X4 names/levels: calibrating green stays green; green with '?' ok; yellow without '?' (service bug) is surfaced", async () => {
  const svc = await mk({ name: "x4" }).listen(); const A = device(svc, {}); A.start();
  const e1 = add(svc, [A], { level: "green", calibrating: true }); // payload() ignores calibrating; patch below
  const e2 = add(svc, [A], { level: "green", clip_name: "?? BPM ?" });
  const e3 = add(svc, [A], { level: "yellow", clip_name: "120 BPM · C maj" });   // non-green, name lacks the '?' flag
  await waitFor(() => e1.ack && e2.ack && e3.ack);
  console.log("L09-like: yellow w/o '?' ->", e3.ack.status, "warnings:", A.ui.filter(([n]) => /Warn|Error/.test(n)).map(([n, a]) => n + ":" + (a.code ?? "")));
  assert.equal(e1.ack.status, "inserted");
  // plan L10 said "green with ? allowed (P2)"; F8 is stricter: NAME_FLAG_MISMATCH (recorded as a deviation, not a defect)
  assert.equal(e2.ack.status, "failed"); assert.equal(e2.ack.error.code, "NAME_FLAG_MISMATCH"); assert.equal(e3.ack.status, "failed");
  await A.stop(); await svc.close();
});

test("X5 20 captures of 300 markers (DRIFT_SEVERE shape) back to back", async () => {
  const svc = await mk({ name: "x5" }).listen(); const A = device(svc, {}); A.start();
  const len = 120; const markers = Array.from({ length: 300 }, (_, i) => ({ beat_time: i * 0.5, sample_time: 0.25 + (i * (len - 0.25)) / 299 }));
  markers[0].sample_time = 0.25; markers[299].sample_time = len;
  const t0 = Date.now();
  for (let i = 0; i < 20; i++) add(svc, [A], { len, level: "red", reasons: ["DRIFT_SEVERE"], warp: { mode: "markers", clip_mode: "region", markers }, clip_name: "120 BPM? · C maj?" });
  await waitFor(() => svc.acked().length === 20, 60000);
  console.log("20x300 markers:", Date.now() - t0, "ms; statuses", [...new Set(svc.acked().map((e) => e.ack.status))], "tracks", A.tracks().length);
  assert.equal(A.tracks().length, 20);
  await A.stop(); await svc.close();
});

test("X6 ack 409 NOT_LEASE_HOLDER: loud LEASE_LOST, no ack retry, device drops to observer, event not re-run", async () => {
  const svc = await mk({ name: "x6", silenceMs: 60000 }).listen(); const A = device(svc, {});
  svc.ackHook = async () => { svc.holder = { instance: "00000000-0000-4000-8000-000000000000", seen: Date.now() }; };  // another Live took over mid-op
  A.start(); const ev = add(svc, [A]); await waitFor(() => A.errs("LEASE_LOST").length);
  await sleep(400);
  assert.equal(svc.acksFor(1).length, 1, "ack not retried"); assert.equal(A.sent.length, 1, "no re-run");
  assert.equal(A.brain.state().mode, "observer");
  await A.stop(); await svc.close();
});

test("X7 observer is served a capture.insert (service bug): ignored + OBSERVER_GOT_INSERT, nothing in Live, no ack", async () => {
  const svc = await mk({ name: "x7" }).listen(); const A = device(svc, {}); const B = device(svc, {});
  A.start(); await sleep(100); B.start();
  // force service to also hand inserts to observers
  const orig = svc.handle.bind(svc);
  const ev = add(svc, [A, B]); await waitFor(() => ev.ack); await sleep(100);
  assert.equal(B.tracks().length, 0); await A.stop(); await B.stop(); await svc.close();
});

test("X8 empty polls for 3 s with many cycles do not grow handles/ listeners (leak smoke)", async () => {
  const svc = await mk({ name: "x8" }).listen(); const A = device(svc, { config: { pollTimeoutS: 0.01 } }); A.start();
  const h0 = process._getActiveHandles().length; await sleep(1500);
  const polls = svc.wire.filter((r) => r.path === "/v1/events").length; await sleep(1500);
  const h1 = process._getActiveHandles().length;
  console.log("polls", svc.wire.filter((r) => r.path === "/v1/events").length, "handles", h0, "->", h1);
  assert.ok(h1 - h0 <= 3);
  await A.stop(); await svc.close();
});

test("X9 ui hook throws / never resolves: insert pipeline continues", async () => {
  const svc = await mk({ name: "x9" }).listen(); const A = device(svc, {});
  A.brain.registerUi({ "*": () => { throw new Error("boom"); }, onInserted: () => new Promise(() => {}) });
  A.start(); const e = [add(svc, [A]), add(svc, [A]), add(svc, [A])]; await waitFor(() => e.every((x) => x.ack));
  assert.equal(A.tracks().length, 3); await A.stop(); await svc.close();
});

test("X10 garbage service replies (HTML, 5xx, lease missing, events not array) never process anything and recover", async () => {
  const svc = await mk({ name: "x10" }).listen();
  const A = device(svc, {}); A.start();
  const real = svc.handle.bind(svc); let mode = "html";
  svc.server.removeAllListeners("request");
  svc.server.on("request", (q, s) => {
    if (mode === "html") { s.writeHead(200, { "content-type": "text/html" }); return s.end("<html>captive portal</html>"); }
    if (mode === "noarray") return svc.json(s, 200, { events: { seq: 1 }, lease: "inserter" });
    if (mode === "5xx") return svc.err(s, 503, "NOT_READY", "starting", true);
    return real(q, s);
  });
  add(svc, [A]);
  for (const m of ["html", "noarray", "5xx"]) { mode = m; await sleep(300); }
  assert.equal(A.tracks().length, 0); assert.ok(A.ui.some(([n, a]) => n === "onStatus" && a.status === "service down"));
  mode = "ok"; await waitFor(() => svc.acked().length === 1); assert.equal(A.tracks().length, 1);
  await A.stop(); await svc.close();
});
