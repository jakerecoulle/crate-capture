// make setup RELAY_URL=… and the doctor's phone relay check (#154). Temp homes only; port 47908.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { checkRelay } from "../doctor.mjs";
import { normalizeRelayUrl, writeRelayUrl } from "../relay_url.mjs";
import { supportDir, REPO } from "../lib.mjs";

const home = () => fs.mkdtempSync(path.join(os.tmpdir(), "crate-relay-home-"));

test("relay URL: https host only, or http on localhost; paths, queries and credentials refused", () => {
  assert.equal(normalizeRelayUrl("https://crate-drop.ncllc.workers.dev/"), "https://crate-drop.ncllc.workers.dev");
  assert.equal(normalizeRelayUrl(" https://crate-drop.ncllc.workers.dev "), "https://crate-drop.ncllc.workers.dev");
  assert.equal(normalizeRelayUrl("http://127.0.0.1:8787"), "http://127.0.0.1:8787");
  for (const bad of ["http://crate-drop.ncllc.workers.dev", "https://x.dev/p", "https://x.dev/?a=1", "https://u:p@x.dev", "ftp://x.dev", "x.dev", ""])
    assert.equal(normalizeRelayUrl(bad), null, bad);
});

test("writeRelayUrl keeps the other keys; none removes it", () => {
  const dir = supportDir(home());
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ allowed_origins: ["chrome-extension://" + "a".repeat(32)] }));
  writeRelayUrl("https://r.example.dev", dir);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8")), { allowed_origins: ["chrome-extension://" + "a".repeat(32)], relay_url: "https://r.example.dev" });
  writeRelayUrl(null, dir);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8")).relay_url, undefined);
});

test("the script: a bad URL fails with the example; a good one is written under HOME", () => {
  const h = home();
  const run = (arg) => execFileSync(process.execPath, [path.join(REPO, "scripts/setup/relay_url.mjs"), arg], { env: { ...process.env, HOME: h }, encoding: "utf8", stdio: "pipe" });
  assert.throws(() => run("not a url"), (e) => /make setup RELAY_URL=https:\/\/crate-drop\.ncllc\.workers\.dev/.test(e.stderr));
  assert.match(run("https://r.example.dev"), /relay_url https:\/\/r\.example\.dev written/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(supportDir(h), "config.json"), "utf8")).relay_url, "https://r.example.dev");
});

test("doctor: no relay_url -> checks the Crate Capture relay; off -> SKIP; device and setup agree on the default", async () => {
  const { DEFAULT_RELAY_URL: dev } = await import("../../../device/src/node/device.mjs");
  const { DEFAULT_RELAY_URL: lib } = await import("../lib.mjs");
  assert.equal(lib, dev);
  const h = home(), dir = supportDir(h), asked = [];
  const fetchImpl = async (u) => { asked.push(u); return { ok: true }; };
  const c = await checkRelay({ home: h, fetchImpl });
  assert.equal(c.status, "PASS"); assert.match(c.detail, /\(default\) answers; not paired yet/);
  assert.deepEqual(asked, [`${dev}/`]);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ relay_url: "off" }));
  assert.equal((await checkRelay({ home: h, fetchImpl })).status, "SKIP");
  assert.equal(asked.length, 1, "off never calls the relay");
});

test("the script: off writes \"off\"; none removes relay_url", () => {
  const h = home();
  const run = (arg) => execFileSync(process.execPath, [path.join(REPO, "scripts/setup/relay_url.mjs"), arg], { env: { ...process.env, HOME: h }, encoding: "utf8", stdio: "pipe" });
  assert.match(run("off"), /phone is off/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(supportDir(h), "config.json"), "utf8")).relay_url, "off");
  assert.match(run("none"), /Crate Capture relay/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(supportDir(h), "config.json"), "utf8")).relay_url, undefined);
});

test("doctor: off -> SKIP; bad url -> CONFIG_BAD; cloud.json mode/relay checks; reachable -> PASS; offline -> RELAY_OFFLINE", async () => {
  const h = home(), dir = supportDir(h);
  fs.mkdirSync(dir, { recursive: true });
  const cfg = (o) => fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify(o));
  cfg({ relay_url: "off" });
  assert.equal((await checkRelay({ home: h })).status, "SKIP");
  cfg({ relay_url: "ftp://nope" });
  assert.equal((await checkRelay({ home: h })).code, "CONFIG_BAD");
  const server = http.createServer((_q, s) => s.end("ok"));
  await new Promise((r) => server.listen(47908, "127.0.0.1", r));
  try {
    const url = "http://127.0.0.1:47908";
    cfg({ relay_url: url });
    let c = await checkRelay({ home: h });
    assert.equal(c.status, "PASS"); assert.match(c.detail, /not paired yet/);
    const cloud = path.join(dir, "cloud.json");
    const secret = "s" + Math.random().toString(36).slice(2);
    fs.writeFileSync(cloud, JSON.stringify({ relay_url: url, mac_id: "m", mac_secret: secret, k_e2e: "k", mac_name: "Studio Mac" }), { mode: 0o644 });
    fs.chmodSync(cloud, 0o644);
    assert.equal((await checkRelay({ home: h })).code, "CLOUD_MODE");
    fs.chmodSync(cloud, 0o600);
    c = await checkRelay({ home: h });
    assert.equal(c.status, "PASS"); assert.match(c.detail, /registered \(Studio Mac\)/);
    assert.ok(!JSON.stringify(c).includes(secret), "never prints the secret");
    cfg({ relay_url: "https://other.example.dev" });
    assert.equal((await checkRelay({ home: h })).code, "CLOUD_OTHER_RELAY");
    fs.rmSync(cloud);
    assert.equal((await checkRelay({ home: h, timeoutMs: 1000 })).code, "RELAY_OFFLINE");
  } finally { await new Promise((r) => server.close(r)); }
});
