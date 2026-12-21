// Test rig for F8: FakeService (real HTTP) + FakeLom running the real lom.js + the brain.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { FakeLive, loadLom } from "../lom/fake_lom.mjs";
import { FakeService } from "./fake_service.mjs";
import { createBrain, createLomBridge } from "../../src/node/main.mjs";
import { createClient } from "../../src/node/client.mjs";
import { LEVEL_RGB } from "../../src/node/plan.mjs";

export const FAST = { pollTimeoutS: 1, opTimeoutMs: 2000, backoffMs: [20, 40, 80, 120], observerCheckMs: 100, ackTimeoutMs: 1000 };
export const NAMES = { green: "120 BPM · C maj", yellow: "120 BPM? (60) · C maj / A min?", red: "?? BPM · ?? key !" };
export const REASONS = { green: [], yellow: ["EST_OCTAVE"], red: ["ANALYZER_UNAVAILABLE"] };

export function tmpLib() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "f8-lib-")));
}

// markers for a 120 BPM click: beat 0 at 0.25 s, last marker at the file end (followup n1)
export function markers120(len, lead = 0.25) {
  return [{ beat_time: 0, sample_time: lead }, { beat_time: (len - lead) / 0.5, sample_time: len }];
}

export function insertPayload({ clip_path, clip_len_s = 16.75, level = "green", warp, track_name = "Artist – Title", clip_name, reasons } = {}) {
  return {
    clip_path, clip_len_s, track_name, clip_name: clip_name ?? NAMES[level], level, color_rgb: LEVEL_RGB[level],
    calibrating: true, audit: false, reasons: reasons ?? REASONS[level],
    warp: warp ?? (level === "red" ? { mode: "none" } : { mode: "markers", clip_mode: "region", markers: markers120(clip_len_s) }),
    result_ref: "analysis-1.json",
  };
}

// A lom.js instance driven like Max does: exec -> /lom/result on the next tick.
export function fakeLomBridge(fake, { hang = false } = {}) {
  const lom = loadLom(fake);
  const held = [];
  const sent = [];
  let bridge;
  const run = (json) => {
    const n = lom.results.length;
    lom.send("exec", json);
    for (const r of lom.results.slice(n)) setImmediate(() => bridge.onResult(JSON.stringify(r)));
  };
  bridge = createLomBridge((json) => { sent.push(JSON.parse(json)); if (hang) held.push(json); else run(json); });
  bridge.lom = lom; bridge.sent = sent;
  bridge.release = () => { while (held.length) run(held.shift()); };
  bridge.setHang = (h) => { hang = h; };
  return bridge;
}

export async function rig({ leaseMode = "sticky", config = {}, fakeOpts = {}, hang = false, instance, svc, libraryRoot = null, logs } = {}) {
  const dir = tmpLib();
  svc = svc ?? await new FakeService({ leaseMode, libraryRoot }).listen();
  const fake = new FakeLive({ files: {}, ...fakeOpts });
  const lom = fakeLomBridge(fake, { hang });
  const client = createClient({ baseUrl: svc.baseUrl });
  const log = [];
  const brain = createBrain({ client, lom, instance: instance ?? crypto.randomUUID(), config: { ...FAST, ...config },
    log: (lvl, msg) => { log.push([lvl, msg]); logs?.push([lvl, msg]); } });
  const uiCalls = [];
  const names = ["onStatus", "onEvent", "onInserted", "onInboxed", "onInsertFailed", "onReviewChanged", "onAck",
    "onAckRejected", "onError", "onWarning", "onLateResult"];
  brain.registerUi(Object.fromEntries(names.map((n) => [n, (a) => uiCalls.push([n, a])])));
  // create a capture: a real (non-empty) file on disk + the file in FakeLive + an insert event
  function addCapture(opts = {}) {
    const capture_id = opts.capture_id ?? crypto.randomUUID();
    const clip_len_s = opts.clip_len_s ?? 16.75;
    const clip_path = opts.clip_path ?? path.join(dir, capture_id, "clip.wav");
    if (!opts.noFile) {
      fs.mkdirSync(path.dirname(clip_path), { recursive: true });
      fs.writeFileSync(clip_path, Buffer.alloc(44, 1));
    }
    fake.files[clip_path] = { lengthSec: clip_len_s };
    const payload = { ...insertPayload({ clip_path, clip_len_s, ...opts }), ...(opts.payloadPatch ?? {}) };
    return svc.append("capture.insert", capture_id, payload, opts.eventOpts ?? {});
  }
  return { svc, fake, lom, brain, client, dir, log, uiCalls, addCapture,
    async done() { await brain.stop(); await svc.close(); } };
}

export async function waitFor(pred, ms = 5000, what = "condition") {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

export const newTracks = (fake, base = 2) => fake.tracks.slice(base);
export const opNames = (fake) => fake.calls.map((c) => c.name);
