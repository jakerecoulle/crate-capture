import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { FakeLive, loadLom } from "../../../../device/test/lom/fake_lom.mjs";
import { createBrain, createLomBridge } from "../../../../device/src/node/main.mjs";
import { createClient } from "../../../../device/src/node/client.mjs";

export const FAST = { pollTimeoutS: 1, opTimeoutMs: 1500, backoffMs: [20, 40, 80, 120], observerCheckMs: 100,
  ackTimeoutMs: 1000, rejectBackoffMs: [100, 800], hungResetMs: 60000, pingEveryMs: 200 };
export const LEVEL_RGB = { green: 0x3dc300, yellow: 0xffe600, red: 0xff3636 };
export const NAMES = { green: "120 BPM · C maj", yellow: "120 BPM? (60) · C maj / A min?", red: "?? BPM · ?? key !" };
export const REASONS = { green: [], yellow: ["EST_OCTAVE"], red: ["ANALYZER_UNAVAILABLE"] };
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function waitFor(pred, ms = 8000, what = "condition") {
  const t0 = Date.now();
  while (!pred()) { if (Date.now() - t0 > ms) throw new Error("timed out: " + what); await sleep(5); }
}
export const LIB = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "f8it-lib-")));

export function payload({ clip_path, len = 16.75, level = "green", warp, track_name = "Artist – Title", clip_name, reasons } = {}) {
  return { clip_path, clip_len_s: len, track_name, clip_name: clip_name ?? NAMES[level], level, color_rgb: LEVEL_RGB[level],
    calibrating: false, audit: false, reasons: reasons ?? REASONS[level],
    warp: warp ?? (level === "red" ? { mode: "none" } : { mode: "markers", clip_mode: "region", markers: [{ beat_time: 0, sample_time: 0.25 }, { beat_time: (len - 0.25) / 0.5, sample_time: len }] }),
    result_ref: "analysis-1.json" };
}
export function mkClip(fakes, { len = 16.75, name = "clip.wav", dir = null } = {}) {
  const id = crypto.randomUUID();
  const p = path.join(dir ?? LIB, id, name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, Buffer.alloc(64, 1));
  for (const f of [].concat(fakes)) f.files[p] = { lengthSec: len };
  return p;
}

// One device: its own Live set (FakeLive running the real lom.js), bridge, brain.
// tamper(result) may rewrite what lom.js answered, to model a Live/lom mismatch that lom.js itself did not catch.
export function device(svc, { fake, hang = false, config = {}, instance = crypto.randomUUID(), tamper = null, name = "dev" } = {}) {
  fake = fake ?? new FakeLive({ files: {} });
  const lom = loadLom(fake);
  const sent = [], held = [], late = [];
  let bridge;
  const cfg = { hang, tamper };
  const run = (json) => {
    const n = lom.results.length; lom.send("exec", json);
    for (let r of lom.results.slice(n)) { if (cfg.tamper) r = cfg.tamper(r) ?? r; setImmediate(() => bridge.onResult(JSON.stringify(r))); }
  };
  bridge = createLomBridge((json) => { sent.push(JSON.parse(json)); if (process.env.WIRE) fs.appendFileSync(process.env.WIRE, JSON.stringify({ svc: "lom:" + name, kind: "lom_exec", req: JSON.parse(json) }) + "\n"); if (cfg.hang) held.push(json); else run(json); }, { log: (l, m) => logs.push([l, m]), ping: () => {} });
  const logs = [], ui = [];
  const brain = createBrain({ client: createClient({ baseUrl: svc.base }), lom: bridge, instance, label: name,
    config: { ...FAST, ...config }, log: (l, m) => logs.push([l, m]) });
  const names = ["onStatus", "onEvent", "onInserted", "onInboxed", "onInsertFailed", "onReviewChanged", "onAck", "onAckRejected", "onError", "onWarning", "onLateResult"];
  brain.registerUi(Object.fromEntries(names.map((n) => [n, (a) => ui.push([n, a, Date.now()])])));
  return { name, fake, lom, bridge, sent, held, logs, ui, brain, instance, cfg,
    release() { while (held.length) run(held.shift()); },
    runHeld() { return held.length; },
    tracks() { return fake.tracks.slice(2); },
    errs(code) { return ui.filter(([n, a]) => n === "onError" && (!code || a.code === code)); },
    start() { brain.start(); return this; }, stop() { return brain.stop(); } };
}
export function add(svc, devs, opts = {}) {
  const p = mkClip(devs.map((d) => d.fake), { len: opts.len ?? 16.75 });
  const ev = svc.add("capture.insert", payload({ clip_path: p, ...opts }), opts.ev ?? {});
  return ev;
}
