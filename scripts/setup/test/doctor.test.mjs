// make doctor / make setup helpers (#127). Ports 47893-47911 only; temp dirs only; never Ableton's folders.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { startFakeDevice } from "../../../device/test/fake_device.mjs";
import {
  checkApps, checkDevice, checkDeviceFiles, checkExtensionBuild, checkExtensionId, checkNode, checkV1Service, format, runDoctor,
} from "../doctor.mjs";
import { EXT_ID_RE, REPO, nextSteps, nodeOk, unpackedId } from "../lib.mjs";

const made = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "crate-doctor-")); made.push(d); return d; };
test.after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

function fakeBuild(manifest = {}) {
  const dir = tmp();
  const m = { manifest_version: 3, name: "crate-capture", version: "0.0.1", host_permissions: ["http://127.0.0.1/*"],
    background: { service_worker: "background.js" }, ...manifest };
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(m));
  fs.writeFileSync(path.join(dir, "background.js"), "");
  return dir;
}

/** First port in 47893-47911 that `start(port)` binds. */
async function onTestPort(start) {
  for (let p = 47893; p <= 47911; p++) {
    try { return await start(p); } catch (e) { if (e.code !== "EADDRINUSE" && e.code !== "PORT_IN_USE") throw e; }
  }
  throw new Error("no free port in 47893-47911");
}
const listen = (server) => (port) => new Promise((ok, ko) => {
  server.once("error", ko);
  server.listen(port, "127.0.0.1", () => { server.off("error", ko); ok(port); });
});
const close = (server) => new Promise((ok) => server.close(ok));

test("node version: 22.12 and newer pass, older fail with NODE_OLD", () => {
  assert.equal(nodeOk("22.12.0"), true);
  assert.equal(nodeOk("24.0.1"), true);
  assert.equal(nodeOk("22.11.9"), false);
  assert.equal(nodeOk("20.19.0"), false);
  assert.equal(checkNode("18.0.0").code, "NODE_OLD");
  assert.equal(checkNode("22.12.0").status, "PASS");
});

test("unpacked id: 32 letters a-p, from the real path (same rule Chrome uses)", () => {
  const dir = fakeBuild();
  const id = unpackedId(dir);
  assert.match(id, EXT_ID_RE);
  const link = path.join(tmp(), "link");
  fs.symlinkSync(dir, link);
  assert.equal(unpackedId(link), id);
});

test("extension build: missing, broken, keyed and good", () => {
  assert.equal(checkExtensionBuild(path.join(tmp(), "nope")).code, "EXT_NOT_BUILT");
  const broken = tmp(); fs.writeFileSync(path.join(broken, "manifest.json"), "{");
  assert.equal(checkExtensionBuild(broken).code, "EXT_NOT_BUILT");
  assert.match(checkExtensionBuild(fakeBuild({ key: "x" })).detail, /manifest has a key/);
  assert.match(checkExtensionBuild(fakeBuild({ host_permissions: [] })).detail, /host_permissions/);
  const noSw = fakeBuild(); fs.rmSync(path.join(noSw, "background.js"));
  assert.match(checkExtensionBuild(noSw).detail, /service worker/);
  assert.equal(checkExtensionBuild(fakeBuild()).status, "PASS");
});

test("device files: the committed device passes; a stale lom.js copy fails", () => {
  assert.equal(checkDeviceFiles(REPO).status, "PASS");
  const r = tmp();
  fs.cpSync(path.join(REPO, "device"), path.join(r, "device"), { recursive: true, filter: (s) => !s.includes("node_modules") });
  fs.appendFileSync(path.join(r, "device", "lom.js"), "\n// stale\n");
  assert.equal(checkDeviceFiles(r).code, "DEVICE_FILES");
  fs.rmSync(path.join(r, "device", "CrateCapture.amxd"));
  assert.match(checkDeviceFiles(r).detail, /CrateCapture\.amxd/);
});

test("extension id: format, Chrome's id from another folder, config.json allow-list", () => {
  const dir = fakeBuild(), id = unpackedId(dir), home = tmp();
  assert.equal(checkExtensionId({ extDir: dir, home }).status, "PASS");
  assert.equal(checkExtensionId({ extDir: dir, home, given: id }).status, "PASS");
  assert.equal(checkExtensionId({ extDir: dir, home, given: "abc" }).code, "EXT_ID_FORMAT");
  assert.equal(checkExtensionId({ extDir: dir, home, given: "z".repeat(32) }).code, "EXT_ID_FORMAT");
  assert.equal(checkExtensionId({ extDir: dir, home, given: "a".repeat(32) }).code, "EXT_ID_OTHER_FOLDER");
  assert.equal(checkExtensionId({ extDir: path.join(home, "none"), home }).status, "SKIP");

  const cfgDir = path.join(home, "Library", "Application Support", "CrateCapture");
  fs.mkdirSync(cfgDir, { recursive: true });
  const cfg = (o) => fs.writeFileSync(path.join(cfgDir, "config.json"), typeof o === "string" ? o : JSON.stringify(o));
  cfg({ allowed_origins: [`chrome-extension://${"b".repeat(32)}`] });
  assert.equal(checkExtensionId({ extDir: dir, home }).code, "FORBIDDEN");
  cfg({ allowed_origins: [`chrome-extension://${id}`] });
  assert.equal(checkExtensionId({ extDir: dir, home }).status, "PASS");
  cfg({ allowed_origins: ["https://evil.example"] });
  assert.equal(checkExtensionId({ extDir: dir, home }).code, "CONFIG_BAD");
  cfg("{nope");
  assert.equal(checkExtensionId({ extDir: dir, home }).code, "CONFIG_BAD");
  cfg({ allowed_origins: [] });
  assert.equal(checkExtensionId({ extDir: dir, home }).status, "PASS");
});

test("device port: the real device code (FakeLive) passes with tempo and bar", async () => {
  const d = await onTestPort((port) => startFakeDevice({ port }));
  try {
    const c = await checkDevice({ port: d.port });
    assert.equal(c.status, "PASS", c.detail);
    assert.match(c.detail, /^device 2\.\d+\.\d+, Live at [\d.]+ BPM, bar \d+/);
  } finally { await d.stop(); }
});

test("device port: nothing listening is OFFLINE", async () => {
  const s = http.createServer();
  const port = await onTestPort(listen(s));
  await close(s);   // the port is free again: nothing answers
  const c = await checkDevice({ port, timeoutMs: 1000 });
  assert.equal(c.status, "FAIL");
  assert.equal(c.code, "OFFLINE");
});

test("device port: another program on the port (the v1 service answered 404) is API_MISMATCH", async () => {
  const s = http.createServer((_q, r) => { r.writeHead(404, { "Content-Type": "application/json" }); r.end('{"detail":"Not Found"}'); });
  const port = await onTestPort(listen(s));
  try {
    const c = await checkDevice({ port });
    assert.equal(c.code, "API_MISMATCH");
    assert.match(c.fix, new RegExp(`lsof -nP -iTCP:${port}`));
  } finally { await close(s); }
});

test("device port: device up but Live silent (live: null) is a WARN, not a FAIL", async () => {
  const s = http.createServer((_q, r) => { r.writeHead(200, { "Content-Type": "application/json" }); r.end(JSON.stringify({ api: 2, device_version: "2.0.0", live: null })); });
  const port = await onTestPort(listen(s));
  try {
    const c = await checkDevice({ port });
    assert.equal(c.status, "WARN");
    assert.equal(c.code, "LIVE_BUSY");
  } finally { await close(s); }
});

test("v1 service: warns while its launch agent plist is installed", () => {
  const home = tmp();
  assert.equal(checkV1Service({ home, platform: "darwin" }).status, "PASS");
  fs.mkdirSync(path.join(home, "Library", "LaunchAgents"), { recursive: true });
  fs.writeFileSync(path.join(home, "Library", "LaunchAgents", "com.cratecapture.service.plist"), "");
  const c = checkV1Service({ home, platform: "darwin" });
  assert.equal(c.code, "V1_SERVICE");
  assert.match(c.fix, /launchctl bootout gui\/\$\(id -u\)\/com\.cratecapture\.service/);
  assert.equal(checkV1Service({ home, platform: "linux" }).status, "SKIP");
});

test("apps: Chrome and Live 12 Suite found, a non-Suite Live warns NO_M4L", () => {
  const apps = tmp();
  assert.deepEqual(checkApps({ apps, platform: "darwin" }).map((c) => c.code), ["NO_CHROME", "NO_LIVE"]);
  fs.mkdirSync(path.join(apps, "Google Chrome.app"));
  fs.mkdirSync(path.join(apps, "Ableton Live 12 Standard.app"));
  assert.deepEqual(checkApps({ apps, platform: "darwin" }).map((c) => c.code ?? c.status), ["PASS", "NO_M4L"]);
  fs.mkdirSync(path.join(apps, "Ableton Live 12 Suite.app"));
  assert.deepEqual(checkApps({ apps, platform: "darwin" }).map((c) => c.status), ["PASS", "PASS"]);
  assert.deepEqual(checkApps({ apps, platform: "linux" }).map((c) => c.status), ["SKIP", "SKIP"]);
});

test("runDoctor: ok only without FAIL; format names the code and the fix", async () => {
  const extDir = fakeBuild(), home = tmp();
  const fetchImpl = async () => ({ ok: true });   // no network: the default relay check is stubbed
  const off = await runDoctor({ extDir, home, skipLive: true, fetchImpl });
  assert.equal(off.ok, true, format(off));
  assert.match(format(off), /DOCTOR OK$/);
  const bad = await runDoctor({ extDir: path.join(home, "none"), home, skipLive: true, fetchImpl });
  assert.equal(bad.ok, false);
  assert.match(format(bad), /\[EXT_NOT_BUILT\]\n {6}fix: make setup/);
  assert.match(format(bad), /DOCTOR FAILED/);
});

test("nextSteps: names the load-unpacked folder, the expected id and the .amxd to drag", () => {
  const extDir = fakeBuild();
  const t = nextSteps(extDir, "/x/device/CrateCapture.amxd");
  assert.ok(t.includes(extDir));
  assert.ok(t.includes(`Expected extension id: ${unpackedId(extDir)}`));
  assert.ok(t.includes("/x/device/CrateCapture.amxd"));
  assert.match(t, /make doctor/);
});
