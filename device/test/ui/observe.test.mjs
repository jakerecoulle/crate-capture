// observe.js (v8, ES5) loaded in a vm like Max does: selection payloads and the Node supervisor (T70).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { FakeLive } from "../lom/fake_lom.mjs";

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src/live/observe.js");

function load(fake) {
  const out = [];
  const tasks = [];
  let observer = null;
  const Base = fake.liveAPIClass();
  class LiveAPI extends Base {
    constructor(a, b) {
      super(typeof a === "function" ? b : a);
      if (typeof a === "function") { observer = { cb: a, api: this }; }
    }
  }
  class Task { constructor(fn, self) { this.fn = fn; this.self = self; } schedule() { tasks.push(this); } }
  const ctx = { LiveAPI, Task, post: () => {}, outlet: (_n, ...a) => out.push(a), messagename: "" };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(SRC, "utf8"), ctx, { filename: "observe.js" });
  const flush = () => { while (tasks.length) { const t = tasks.shift(); t.fn.call(t.self); } };
  const sel = () => out.filter((m) => m[0] === "selection").map((m) => JSON.parse(m[1]));
  return { ctx, out, flush, sel, fire: () => observer.cb(["detail_clip", "id", 1]), observer: () => observer };
}

test("selection: none, MIDI, audio (file, markers, warp markers), unsaved; reported from a Task, not the callback", () => {
  const fake = new FakeLive({ files: { "/a/loop.wav": { lengthSec: 8 } } });
  const o = load(fake);
  o.ctx.loadready();
  assert.equal(o.observer().api.property, "detail_clip");
  assert.equal(o.sel().length, 0, "deferred");
  o.flush();
  assert.deepEqual(o.sel().at(-1), { kind: "none" });
  const midi = fake.putMidiClip(fake.tracks[0], 1);
  fake.selected = midi;
  o.fire(); o.fire(); o.flush();
  assert.equal(o.sel().length, 2, "two callbacks in one tick -> one report");
  assert.equal(o.sel().at(-1).kind, "midi");
  const clip = fake.putClip(fake.tracks[0], 0, "/a/loop.wav", { start_marker: 1, end_marker: 7, looping: 0, sample_length: 352800 });
  fake.selected = clip;
  o.fire(); o.flush();
  const s = o.sel().at(-1);
  assert.equal(s.kind, "audio"); assert.equal(s.clip_id, clip.id); assert.equal(s.file_path, "/a/loop.wav");
  assert.equal(s.start_marker, 1); assert.equal(s.end_marker, 7); assert.equal(s.sample_rate, 44100);
  assert.equal(s.warp_markers.length, 3, "two markers + Live's tail");
  clip.file_path = "";
  o.fire(); o.flush();
  assert.equal(o.sel().at(-1).file_path, null);
  assert.ok(!fake.calls.length, "observe.js never changes Live");
});

test("T70 supervisor: backoff restarts, at most 5 per 5 min, then click-to-restart; running resets", () => {
  const fake = new FakeLive();
  const o = load(fake);
  let t = 0;
  const sup = new o.ctx.Supervisor(() => t);
  const starts = [];
  const cycle = () => { sup.onStopped(); for (let i = 0; i < 400; i++) { t += 100; if (sup.tick()) { starts.push(t); return true; } } return false; };
  for (let i = 0; i < 5; i++) assert.ok(cycle(), `restart ${i + 1}`);
  const gaps = starts.map((s, i) => (i ? s - starts[i - 1] : s));
  assert.equal(gaps[0], 1000);
  assert.ok(gaps[4] >= 10000, JSON.stringify(gaps));
  assert.equal(cycle(), false, "6th crash inside 5 min: no automatic restart");
  assert.match(sup.state, /click to restart/);
  assert.equal(sup.click(), true);
  assert.ok(cycle(), "after a click the budget is fresh");
  sup.onRunning();
  assert.equal(sup.state, "running");
  t += o.ctx.WINDOW_MS;
  assert.ok(cycle(), "old restarts fall out of the window");
});

test("supervisor messages: node_running 0 schedules a start; tick sends 'script start'", () => {
  const fake = new FakeLive();
  const o = load(fake);
  o.ctx.node_running(1);
  o.ctx.node_running(0);
  assert.match(o.out.filter((m) => m[0] === "sup_state").at(-1)[1], /restarting \(1\/5\)/);
  o.ctx.restart_click();
  assert.deepEqual(o.out.filter((m) => m[0] === "node_cmd").at(-1), ["node_cmd", "script", "start"]);
});
