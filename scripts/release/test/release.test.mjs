// Release zip (#180): version, file list, zip layout, and the zero-setup run of the zip's device on a test port.
// Uses a stand-in extension build, so it needs no npm install. Port 47904 only.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { REPO, buildRelease, chromeVersion, deviceFiles, resolveVersion } from "../build.mjs";
import { checkZip } from "../check_zip.mjs";
import { DEVICE_VERSION } from "../../../device/src/node/device.mjs";

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

function fakeExtension() {
  const d = tmp("crate-fake-ext-");
  fs.writeFileSync(path.join(d, "manifest.json"), JSON.stringify({ manifest_version: 3, name: "crate-capture", version: "0.0.1", background: { service_worker: "background.js" } }));
  fs.writeFileSync(path.join(d, "background.js"), "// stand-in\n");
  fs.writeFileSync(path.join(d, ".DS_Store"), "");
  return d;
}

test("version: --version, RELEASE_VERSION, a v* tag, else the VERSION file; v prefix stripped; junk refused", () => {
  const file = fs.readFileSync(path.join(REPO, "VERSION"), "utf8").trim();
  assert.equal(resolveVersion({ env: {} }), file);
  assert.equal(resolveVersion({ arg: "v3.0.1", env: {} }), "3.0.1");
  assert.equal(resolveVersion({ env: { RELEASE_VERSION: "2.2.0-rc.1" } }), "2.2.0-rc.1");
  assert.equal(resolveVersion({ env: { GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: "v2.3.4" } }), "2.3.4");
  assert.equal(resolveVersion({ env: { GITHUB_REF_TYPE: "branch", GITHUB_REF_NAME: "main" } }), file);
  for (const bad of ["2.1", "latest", "v2.1.0;rm", "2.1.0 beta"]) assert.throws(() => resolveVersion({ arg: bad, env: {} }), /not x\.y\.z/, bad);
  assert.equal(chromeVersion("2.1.0-rc.1"), "2.1.0");
});

test("the VERSION file and the device's DEVICE_VERSION agree (bump both)", () => {
  assert.equal(fs.readFileSync(path.join(REPO, "VERSION"), "utf8").trim(), DEVICE_VERSION);
});

test("device files: the .amxd, lom.js and node_main.mjs's import graph only (no tests, spikes or tools)", () => {
  const f = deviceFiles();
  for (const want of ["CrateCapture.amxd", "lom.js", "node_main.mjs", "src/node/device.mjs", "src/node/ui.mjs", "src/node/relay.mjs"]) assert.ok(f.includes(want), want);
  assert.ok(!f.some((x) => /test|spike|tools|observe|build\//.test(x)), f.join(", "));
});

test("zip: one 'Crate Capture' folder, versioned manifest + device, Start Here; the device runs from it on a test port", async () => {
  const out = tmp("crate-release-");
  const r = buildRelease({ version: "9.8.7-rc.1", out, extDir: fakeExtension() });
  assert.equal(path.basename(r.zip), "CrateCapture-9.8.7-rc.1.zip");
  assert.match(fs.readFileSync(r.sha256File, "utf8"), /^[0-9a-f]{64} {2}CrateCapture-9\.8\.7-rc\.1\.zip\n$/);
  assert.ok(r.files.every((f) => f.startsWith("Crate Capture/")));
  assert.ok(!r.files.some((f) => f.endsWith(".DS_Store")));
  assert.ok(fs.readdirSync(out).every((f) => !f.startsWith(".stage-")), "staging dir removed");
  const c = await checkZip(r.zip, { port: 47904, nodes: [process.execPath] });
  assert.equal(c.runs[0].status.device_version, "9.8.7-rc.1");
  assert.equal(c.runs[0].drop.state, "placed");
});

test("Start Here.html: offline (no external CSS, fonts or scripts), 3 steps, the releases link", () => {
  const h = fs.readFileSync(path.join(REPO, "scripts/release/start-here.html"), "utf8");
  assert.ok(!/<link[^>]+href="https?:|<script|@import/.test(h), "loads nothing from the network");
  assert.equal((h.match(/class="n">\d</g) ?? []).length, 3);
  assert.ok(h.includes("https://github.com/jakerecoulle/crate-capture/releases/latest"));
  assert.ok(h.includes("{{VERSION}}"));
  assert.match(h, /Add Folder…/);
  assert.match(h, /Save Current Set as Default/);
});
