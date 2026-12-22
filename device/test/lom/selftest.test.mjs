// Self-test end to end in FakeLom, with the real fixtures manifest.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FakeLive, loadLom, fixtureFiles } from "./fake_lom.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const DEVICE = path.resolve(here, "../..");
const MANIFEST = JSON.parse(fs.readFileSync(path.join(DEVICE, "fixtures/manifest.json"), "utf8"));
const DIR = "/Users/x/crate-capture/device";

function lines(fake) { return fake.fsFiles[`${DIR}/selftest-results.log`] ?? []; }

for (const engine of ["v8", "js"]) {
  test(`selftest (${engine}): first run inserts 3 fixtures ALL PASS, second run duplicate ALL PASS`, () => {
    const fake = new FakeLive({ engine, files: fixtureFiles(MANIFEST, DIR), existingTracks: 41 });   // the user's template
    const lom = loadLom(fake, { patcherPath: DIR });
    lom.send("selftest_with", JSON.stringify(MANIFEST));
    let log = lines(fake);
    const done1 = log.find((l) => l.includes("SELFTEST DONE"));
    assert.match(done1, /fail=0 ALL PASS/, log.filter((l) => l.includes("FAIL")).join("\n"));
    assert.equal(fake.tracks.length, 44);
    assert.ok(log.some((l) => /PASS m6 three levels -> three distinct color_index :: 19,59,14/.test(l)));
    assert.ok(log.some((l) => /RECORD green color_index=19 /.test(l)));
    assert.ok(log.some((l) => /effective BPM within 0.1% of 120 :: 120\.0000/.test(l)));
    assert.deepEqual(lom.results.map((r) => r.status), ["inserted", "inserted", "inserted"]);

    lom.send("selftest_with", JSON.stringify(MANIFEST));
    log = lines(fake);
    const dones = log.filter((l) => l.includes("SELFTEST DONE"));
    assert.equal(dones.length, 2);
    assert.match(dones[1], /fail=0 ALL PASS/);
    assert.equal(fake.tracks.length, 44, "no new track on the second run");
    assert.deepEqual(lom.results.slice(3).map((r) => r.status), ["duplicate", "duplicate", "duplicate"]);
  });
}

test("selftest button path reads fixtures/manifest.json from the device folder (Dict)", () => {
  const fake = new FakeLive({ files: fixtureFiles(MANIFEST, DEVICE) });
  const lom = loadLom(fake, { patcherPath: DEVICE });   // Live gives the folder
  lom.send("selftest");
  const log = fake.fsFiles[`${DEVICE}/selftest-results.log`];
  assert.match(log.at(-1), /SELFTEST DONE pass=\d+ fail=0 ALL PASS/);
});

test("U41 palette collision: yellow and red snap to one index -> FAIL COLOR_INDEX_COLLISION", () => {
  const palette = [[19, 0x3dc300], [14, 0xffa000], [20, 0x878787]];
  const fake = new FakeLive({ files: fixtureFiles(MANIFEST, DIR), palette });
  const lom = loadLom(fake, { patcherPath: DIR });
  lom.send("selftest_with", JSON.stringify(MANIFEST));
  const log = lines(fake);
  assert.ok(log.some((l) => /FAIL m6 .*COLOR_INDEX_COLLISION/.test(l)), log.join("\n"));
  assert.match(log.at(-1), /SOME FAILED/);
});

test("missing fixtures: loud FAIL rows, tracks flagged '? capture failed'", () => {
  const fake = new FakeLive({ files: {} });
  const lom = loadLom(fake, { patcherPath: DIR });
  lom.send("selftest_with", JSON.stringify(MANIFEST));
  const log = lines(fake);
  assert.ok(log.some((l) => /FAIL .*CLIP_CREATE_FAILED/.test(l)));
  assert.match(log.at(-1), /SOME FAILED/);
});

test("unreadable manifest -> FAIL + DONE line (driver never hangs)", () => {
  const fake = new FakeLive();
  const lom = loadLom(fake, { patcherPath: DIR });
  lom.send("selftest_with", "{broken");
  assert.match(lines(fake).at(-1), /SELFTEST DONE pass=0 fail=1/);
});

test("manifest op lists match the F8 golden shape and spec 4.5 markers", () => {
  const [g, y, r] = MANIFEST.fixtures;
  // last marker at the file end, extrapolated at the measured tempo (Live's tail plays nothing audible)
  assert.deepEqual(g.markers, [[0, 0.25], [33, 16.75]]);
  assert.deepEqual(y.markers[0], [0, 0.5]);
  assert.ok(Math.abs(y.markers[1][0] - (21.64517 - 0.5) * 93 / 60) < 1e-3);
  assert.ok(Math.abs(y.markers[1][1] - y.duration_s) < 1e-5);
  assert.equal(r.markers.length, 33);
  assert.ok(Math.abs(r.markers.at(-1)[0] - r.duration_s / 0.6) < 1e-6 && Math.abs(r.markers.at(-1)[1] - r.duration_s) < 1e-5);
  assert.deepEqual([g.level, y.level, r.level], ["green", "yellow", "red"]);
  assert.match(y.clip_name, /\?/);
  assert.match(r.clip_name, / !$/);
  for (const f of MANIFEST.fixtures) {
    const names = f.request.ops.map((o) => o[0]);
    assert.deepEqual(names.slice(0, 7), ["find_clip_by_path", "create_audio_track", "set_track_name", "create_audio_clip",
      "set_track_color", "set_warping", "remove_existing_warp_markers"]);
    assert.deepEqual(names.slice(-3), ["set_clip_color", "set_clip_name", "readback"]);
  }
});
