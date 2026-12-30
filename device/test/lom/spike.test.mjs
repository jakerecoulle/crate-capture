// Spike harness (#123) on FakeLive: the whole S1/S3/S5/S2 flow runs, the report is complete, nothing outside
// our own tracks changes, nothing plays on a non-empty set, and the patcher check passes.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { FakeLive, loadLom } from "./fake_lom.mjs";
import { reportMarkdown, writeReport, writeFixtures } from "../../src/node/spike_node.mjs";
import { parseWav, peakAbs } from "../../src/node/wavio.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const SPIKE = fs.readFileSync(path.resolve(here, "../../src/live/spike.js"), "utf8");
const FIX = { tone3s: "/t/tone3s.wav", tone3min: "/t/tone3min.wav", toneUnicode: "/t/Café ü.wav" };

function drive(fake, { undoSteps = 2 } = {}) {
  const prompts = [], msgs = [];
  const h = loadLom(fake, { src: SPIKE });
  const orig = h.ctx.outlet;
  h.ctx.outlet = (n, addr, v) => {
    if (n === 1) {
      prompts.push(v);
      if (/press Cmd\+Z ONCE/.test(v)) {
        // simulate the user: each Cmd+Z undoes one thing, the last one removes our track
        const t = fake.tracks[fake.tracks.length - 1];
        for (let i = 1; i <= undoSteps; i++) {
          fake.schedule(() => {
            if (i === undoSteps) fake.tracks = fake.tracks.filter((x) => x !== t);
            else if (i === 1) t.arr = [];
          }, i * 1000);
        }
      }
    } else msgs.push([addr, v]);
    return orig(n, addr, v);
  };
  h.send("fixtures", JSON.stringify(FIX));
  h.send("run");
  for (let guard = 0; guard < 50; guard++) {
    const p = prompts[prompts.length - 1] ?? "";
    if (/^DONE/.test(p)) break;
    if (/bar 17/.test(p)) fake.songTime = 64;
    if (/Yes or No/.test(p)) h.send("answer", 1);
    else if (/Continue/.test(p)) h.send("cont");
    else break;
  }
  const done = msgs.filter(([a]) => a === "done").map(([, v]) => JSON.parse(v)).pop();
  return { prompts, msgs, done };
}

const files = { [FIX.tone3s]: { lengthSec: 3 }, [FIX.tone3min]: { lengthSec: 180, sampleRate: 48000 }, [FIX.toneUnicode]: { lengthSec: 3 } };

test("spike: full run on an empty set, all verdicts computed, report written", () => {
  const fake = new FakeLive({ files, existingTracks: 2 });
  const before = fake.snapshot();
  const { done, prompts } = drive(fake);
  assert.ok(done, "final report sent: " + prompts.slice(-3).join(" | "));
  assert.equal(done.env.empty_set, true);
  assert.equal(done.summary.S1, "PASS");
  assert.equal(done.summary.S1_id_nonzero, "PASS");
  assert.deepEqual(done.summary.S1_auto_warped, [1, 1, 1, 1]);   // the fake auto-warps; Live decides in the real run
  assert.equal(done.summary.S1_others_unchanged, "PASS");
  assert.equal(done.summary.S5a, "PASS");
  assert.equal(done.summary.S5b, "PASS");
  assert.equal(done.summary.S2_steps, 2);
  assert.equal(done.S1.length, 4);
  assert.equal(done.S7.path_equal, true);
  assert.equal(typeof done.S6.snapshot_ms, "number");

  assert.equal(done.manual.s3_live_came_to_front, "yes");
  // the two pre-existing tracks are untouched; every playing step ran with our tracks muted at volume 0
  assert.deepEqual(JSON.parse(fake.snapshot()).slice(0, 2), JSON.parse(before).slice(0, 2));
  for (const t of fake.tracks.slice(2)) if (t.arr.length) assert.equal(t.mute, 1);
  assert.equal(fake.metronome, 1, "metronome restored");
  assert.equal(fake.playing, false);
  // every mutation hit our own tracks, their clips/mixer, or the song transport/metronome/view
  const pre = fake.tracks.slice(0, 2);
  const foreign = new Set(pre.flatMap((t) => [t.id, t.volume.id, ...t.arr.map((c) => c.id), ...t.slots.map((s) => s.id)]));
  for (const c of fake.calls) assert.ok(!foreign.has(c.id), `foreign mutation ${JSON.stringify(c)}`);
  const md = reportMarkdown(done);
  assert.match(md, /S1 clip lands at pos.*\*\*PASS\*\*/);
  assert.match(md, /S2 visible undo steps per plain insert \| 2/);
  assert.match(md, /S6 snapshot \/ path scan/);
  assert.match(md, /S7 Live's file_path/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spike-"));
  writeReport(dir, JSON.stringify(done));
  assert.ok(fs.existsSync(path.join(dir, "spike-report.md")) && fs.existsSync(path.join(dir, "spike-report.json")));
});

test("spike: a set with clips never plays (no sound), playing steps are skipped", () => {
  const fake = new FakeLive({ files, existingTracks: 2, existingClips: 1 });
  const { done } = drive(fake);
  assert.equal(done.env.empty_set, false);
  assert.ok(!fake.calls.some((c) => c.name === "start_playing"), "start_playing was called on a non-empty set");
  assert.ok(done.skipped.some((s) => /S1c/.test(s)) && done.skipped.some((s) => /S1d/.test(s)));
  assert.equal(done.summary.S5b, "not run");
});

test("spike: no Track.create_audio_clip (old Live) -> S1 FAIL, loud, run still completes", () => {
  const fake = new FakeLive({ files, arrangementApi: false });
  const { done } = drive(fake);
  assert.equal(done.summary.S1, "FAIL");
  assert.equal(done.env.track_has_create_audio_clip, false);
  assert.ok(done.S1.every((r) => r.error));
});

test("spike: Live keeps warping on -> S1 FAIL; returned id 0 -> id verdict FAIL but the diff still finds the clip", () => {
  const fake = new FakeLive({ files, warpingNever: true, returnsClipId: false });
  const { done } = drive(fake);
  assert.equal(done.summary.S1, "FAIL");
  assert.equal(done.summary.S1_id_nonzero, "FAIL");
  assert.ok(done.S1.every((r) => r.clip_id > 0 && r.final.warping === 1));
});

test("spike: begin_undo_step present -> S2b runs too", () => {
  const fake = new FakeLive({ files, undoApi: true });
  const { done } = drive(fake);
  assert.equal(done.env.song_has_begin_undo_step, true);
  assert.equal(done.S2.length, 2);
  assert.equal(done.summary.S2b_steps, 2);
});

test("spike fixtures: -40 dBFS tones, 3 s @ 44.1 k and 180 s @ 48 k", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spikefx-"));
  const fx = writeFixtures(dir);
  const a = fs.readFileSync(fx.tone3s), ia = parseWav(a);
  assert.equal(ia.sampleRate, 44100); assert.equal(ia.frames, 3 * 44100);
  const peak = Math.max(...peakAbs(a, ia, 0, 2000));
  assert.ok(Math.abs(20 * Math.log10(peak) + 40) < 0.1, `peak ${20 * Math.log10(peak)} dBFS`);
  const ib = parseWav(fs.readFileSync(fx.tone3min));
  assert.equal(ib.sampleRate, 48000); assert.equal(ib.frames, 180 * 48000);
});

test("spike_patcher check passes", () => {
  const out = execFileSync("python3", [path.resolve(here, "../../tools/spike_patcher.py"), "check"], { encoding: "utf8" });
  assert.match(out, /spike patcher OK/);
});
