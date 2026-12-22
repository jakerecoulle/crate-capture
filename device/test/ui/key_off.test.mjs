// M1 (features.key = false): the panel shows no key values, reasons or key buttons, Confirm confirms the
// BPM only, and Apply names are BPM only. A result without the flag (older service) still shows key.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { keyOn, reasonLines, reviewBody, planApply } from "../../src/node/ui.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const EX = path.resolve(here, "../../../contracts/examples/valid");
const load = (f) => JSON.parse(fs.readFileSync(path.join(EX, f), "utf8"));
const SEL = { clip_id: 7, file_path: "/m/a.wav", name: "a", warp_markers: [] };

function keyOff(r) {
  const out = structuredClone(r);
  out.key = { ...out.key, enabled: false, level: "yellow", reasons: ["LOW_MARGIN"] };
  return out;
}

test("keyOn: true unless the service says enabled=false", () => {
  assert.equal(keyOn(load("result.green-all.json")), true);
  assert.equal(keyOn(keyOff(load("result.green-all.json"))), false);
  assert.equal(keyOn(null), true);
});

test("key off: no key reason lines", () => {
  const r = keyOff(load("result.t3-yellow-octave.json"));
  assert.ok(reasonLines(r).every((l) => !l.startsWith("key")));
});

test("key off: Confirm posts the BPM only; key presses are refused", () => {
  const r = keyOff(load("result.t3-yellow-octave.json"));
  const b = reviewBody({ dim: "both", action: "confirm" }, { capture_id: "c", source: "needs_review", review_id: "r", result: r });
  assert.ok(b.ok);
  assert.equal(b.body.bpm_verdict, "correct");
  assert.equal(b.body.key_verdict, "skip");
  const k = reviewBody({ dim: "key", action: "confirm" }, { capture_id: "c", source: "needs_review", review_id: "r", result: r });
  assert.equal(k.ok, false);
});

test("key off: Apply x2 gives a BPM-only name, never a key part", () => {
  const r = keyOff(load("result.t3-yellow-octave.json"));
  r.display.clip_name = r.display.clip_name.split(" · ")[0];   // what the service names it with key off
  const p = planApply({ result: r, analyzed: SEL, id: "a1", override: { bpm: "half" } });
  assert.ok(p.ok, JSON.stringify(p));
  assert.ok(!p.name.includes("·") && !/key|maj|min/.test(p.name), p.name);
  assert.ok(p.name.includes("?"));
  const k = planApply({ result: r, analyzed: SEL, id: "a2", override: { key: "C major" } });
  assert.equal(k.ok, false);
});

test("M1 octave crop: Apply x2 / /2 name and grid agree (base = region.octave.low)", () => {
  const fx = JSON.parse(fs.readFileSync(path.resolve(here, "../lom/m1_events.json"), "utf8")).click_90.payload;
  const r = keyOff(load("result.t3-yellow-octave.json"));
  r.warp = structuredClone(fx.warp);            // markers at 90 (the lower octave)
  r.bpm = { ...r.bpm, warp_bpm: 180, value: 180 };   // the upper reading was the fused value
  r.display.clip_name = "90 BPM (or 180)";
  for (const [ov, want] of [["double", 180], ["half", 45]]) {
    const p = planApply({ result: r, analyzed: SEL, id: ov, override: { bpm: ov } });
    assert.ok(p.ok, JSON.stringify(p));
    assert.ok(p.name.startsWith(`${want} BPM`), p.name);
    const mk = p.request.ops.filter((o) => o[0] === "add_warp_marker");
    const a = mk[0], b = mk[mk.length - 1];
    const eff = 60 * (b[2] - a[2]) / (b[3] - a[3]);
    assert.ok(Math.abs(eff / want - 1) < 1e-4, `${ov}: grid ${eff} vs name ${want}`);
  }
});
