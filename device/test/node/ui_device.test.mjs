// B4: the panel mirrors the §4 states; the frozen .amxd and device/lom.js match their sources; createDevice
// status poll. The patcher check covers the Max wiring (exec/ui/drop_in handlers and outlets).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { activityText, statusText, createPanel, WIDGETS } from "../../src/node/ui.mjs";
import { createDevice } from "../../src/node/device.mjs";
import { errorBody, ERRORS } from "../../src/node/errors.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const DEVICE = path.resolve(here, "../..");

test("activity copy for every drop state (§4) and every error code", () => {
  assert.equal(activityText({ state: "saving" }), "Receiving audio…");
  assert.equal(activityText({ state: "placing" }), "Placing in Live…");
  assert.equal(activityText({ state: "waiting_for_recording" }), "Live is recording — it drops in when you stop");
  assert.equal(activityText({ state: "done", title: "Tab", body: { state: "placed", track_number: 7, bar: 33, arranger_visible: true } }), "On track 7 at bar 33 · Tab");
  assert.match(activityText({ state: "done", body: { state: "placed", track_number: 7, bar: 33, arranger_visible: false } }), /press Tab to see it/);
  assert.equal(activityText({ state: "done", body: { state: "duplicate", track_number: 4 } }), "Already in Live on track 4");
  for (const code of Object.keys(ERRORS)) {
    const t = activityText({ state: "done", body: errorBody("x", code).body });
    assert.ok(t.length > 10 && !/undefined/.test(t), `${code}: ${t}`);
  }
});

test("status line: starting, port in use, waiting for Live, ready with tempo and bar, recording", () => {
  assert.equal(statusText({}), "Starting…");
  assert.equal(statusText({ portError: "Port 47823 busy: another Crate Capture or app. Run make doctor." }), "Port 47823 busy: another Crate Capture or app. Run make doctor.");
  assert.match(statusText({ listening: 47823 }), /waiting for Live/);
  assert.equal(statusText({ listening: 47823, song: { tempo: 120, song_beats: 128, sig: [4, 4] } }), "Live is listening · 120 BPM · bar 33");
  assert.match(statusText({ listening: 1, song: { tempo: 120, song_beats: 0, sig: [4, 4], record_mode: 1, playing: true } }), /recording$/);
});

test("panel: Phone row says not set up (no relay_url); sends only changes; placed is held 4 s then cleared", () => {
  const out = [], timers = [];
  let t = 0;
  const p = createPanel((w, x) => out.push([w, x]), { now: () => t, setTimer: (fn, ms) => timers.push([fn, ms]) });
  p.render();
  assert.deepEqual(out.map((o) => o[0]).sort(), [...WIDGETS].sort());
  assert.ok(out.some(([w, x]) => w === "phone" && x === "Phone: not set up"));
  const n = out.length;
  p.render();
  assert.equal(out.length, n, "no resend of unchanged text");
  p.onState({ state: "done", body: { state: "placed", track_number: 3, bar: 1 } });
  assert.equal(p.state().activity, "On track 3 at bar 1");
  t = 4000; timers[0][0]();
  assert.equal(p.state().activity, "");
  p.onWaiting(2);
  assert.ok(out.some(([w, x]) => w === "waiting" && /2 clips waiting/.test(x)));
});

test("frozen device: CrateCapture.amxd and device/lom.js are what the builder makes", () => {
  const out = execFileSync("python3", [path.join(DEVICE, "tools/device_patcher.py"), "check"], { encoding: "utf8" });
  assert.match(out, /device patcher OK/);
  const gen = execFileSync("python3", ["-c", `import sys; sys.path.insert(0, ${JSON.stringify(path.join(DEVICE, "tools"))}); import device_patcher as d, amxd; sys.stdout.buffer.write(amxd.amxd_bytes(d.patcher()))`]);
  assert.ok(gen.equals(fs.readFileSync(path.join(DEVICE, "CrateCapture.amxd"))), "run: python3 device/tools/device_patcher.py build");
  assert.equal(fs.readFileSync(path.join(DEVICE, "lom.js"), "utf8"), fs.readFileSync(path.join(DEVICE, "src/live/lom.js"), "utf8"), "device/lom.js is stale: rebuild");
});

test("createDevice: status poll fills live; Live silent for 5 s -> live null", async () => {
  let answer = true, t = 0;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dev-"));
  let dev = null;
  dev = createDevice({ root, port: 0, statusPollMs: 0, allowedOrigins: [],
    lomSend: (json) => { const r = JSON.parse(json); if (answer) setImmediate(() => dev.onLomResult({ id: r.id, status: "ok", song: { tempo: 90, sig: [3, 4], playing: true, song_beats: 9 } })); } });
  await dev.start();
  try {
    await dev.poll();
    const s = dev.status();
    assert.deepEqual(s.live, { tempo: 90, sig: [3, 4], playing: true, song_beats: 9, playhead_bar: 4 });
    assert.equal(s.api, 2);
    answer = false;
    const realNow = Date.now;
    Date.now = () => realNow() + 10000;
    try { await dev.poll(); } finally { Date.now = realNow; }
    assert.equal(dev.status().live, null);
  } finally { await dev.stop(); }
  void t;
});
