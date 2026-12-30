// "Update available" (#193) against a fake GitHub release API on 127.0.0.1:47902 (test ports only).
// Covers newer / same / older / network error / disabled, pre-releases, the cache, /v2/status and the panel.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createUpdateChecker, isNewer, parseVersion, pageOf, RELEASES_PAGE } from "../../src/node/update.mjs";
import { createDevice, DEVICE_VERSION, readConfig } from "../../src/node/device.mjs";
import { createPanel, statusText, updateText } from "../../src/node/ui.mjs";

const PORT = 47902;
const API = `http://127.0.0.1:${PORT}/repos/x/releases/latest`;
const REL = (tag) => `https://github.com/jakerecoulle/crate-capture/releases/tag/${tag}`;
const fake = { status: 200, body: {}, hits: 0, hang: false, headers: [] };
let server;

before(async () => {
  server = http.createServer((req, res) => {
    fake.hits++;
    fake.headers.push(req.headers);
    if (fake.hang) return; // never answers: the 5 s (here shorter) timeout must fire
    res.writeHead(fake.status, { "Content-Type": "application/json" });
    res.end(typeof fake.body === "string" ? fake.body : JSON.stringify(fake.body));
  });
  await new Promise((r) => server.listen(PORT, "127.0.0.1", r));
});
after(() => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }));

const release = (tag, extra = {}) => { fake.status = 200; fake.hang = false; fake.body = { tag_name: tag, html_url: REL(tag), draft: false, prerelease: false, ...extra }; };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "crate-update-"));
const checker = (o = {}) => createUpdateChecker({ currentVersion: "2.2.1", url: API, timeoutMs: 300, ...o });

test("versions compare by number, not text; pre-releases never count as updates", () => {
  assert.deepEqual(parseVersion("v2.10.0"), { core: [2, 10, 0], pre: "" });
  assert.equal(parseVersion("latest"), null);
  assert.equal(isNewer("2.10.0", "2.9.9"), true, "10 > 9 numerically");
  assert.equal(isNewer("v3.0.0", "2.2.1"), true);
  assert.equal(isNewer("2.2.1", "2.2.1"), false);
  assert.equal(isNewer("2.2.0", "2.2.1"), false);
  assert.equal(isNewer("2.3.0-rc.1", "2.2.1"), false, "a pre-release is ignored");
  assert.equal(isNewer("2.3.0", "2.3.0-rc.1"), true, "the release after its own rc");
  assert.equal(isNewer("junk", "2.2.1"), false);
  assert.equal(pageOf("https://evil.example/x"), RELEASES_PAGE);
  assert.equal(pageOf(REL("v2.3.0")), REL("v2.3.0"));
});

test("newer release -> {latest, url}; onChange fires once; anonymous request with a generic User-Agent", async () => {
  release("v2.3.0");
  fake.headers = [];
  const seen = [];
  const u = checker({ onChange: (s) => seen.push(s) });
  assert.deepEqual(await u.check(), { latest: "2.3.0", url: REL("v2.3.0") });
  assert.deepEqual(u.status(), { latest: "2.3.0", url: REL("v2.3.0") });
  assert.deepEqual(seen, [{ latest: "2.3.0", url: REL("v2.3.0") }]);
  await u.check();
  assert.equal(seen.length, 1, "no change, no second onChange");
  const h = fake.headers.at(-1);
  assert.equal(h.authorization, undefined);
  assert.equal(h["user-agent"], "crate-capture-device");
});

test("same or older release -> null", async () => {
  for (const tag of ["v2.2.1", "2.2.1", "v2.2.0", "v1.9.9"]) {
    release(tag);
    assert.equal(await checker().check(), null, tag);
  }
});

test("pre-release or draft answers are ignored", async () => {
  release("v2.4.0-beta.1");
  assert.equal(await checker().check(), null);
  release("v2.4.0", { prerelease: true });
  assert.equal(await checker().check(), null);
  release("v2.4.0", { draft: true });
  assert.equal(await checker().check(), null);
});

test("network errors are silent: refused, 403 rate limit, 500, bad JSON, timeout; the last answer stays", async () => {
  const refused = createUpdateChecker({ currentVersion: "2.2.1", url: `http://127.0.0.1:${PORT + 1}/none`, timeoutMs: 300 });
  assert.equal(await refused.check(), null, "connection refused");
  release("v2.3.0");
  const u = checker();
  assert.deepEqual(await u.check(), { latest: "2.3.0", url: REL("v2.3.0") });
  for (const [status, body] of [[403, { message: "API rate limit exceeded" }], [500, {}], [200, "{ not json"], [200, { tag_name: 42 }]]) {
    fake.status = status; fake.body = body;
    assert.deepEqual(await u.check(), { latest: "2.3.0", url: REL("v2.3.0") }, `HTTP ${status}`);
  }
  fake.hang = true;
  const t0 = Date.now();
  assert.deepEqual(await u.check(), { latest: "2.3.0", url: REL("v2.3.0") }, "timeout");
  assert.ok(Date.now() - t0 < 2000, "the timeout fired");
  fake.hang = false;
  const noFetch = createUpdateChecker({ currentVersion: "2.2.1", url: API, fetchFn: undefined });
  assert.equal(await noFetch.check(), null, "an old Node without fetch");
});

test("disabled (update_check:false) -> never calls the API, status null", async () => {
  release("v9.0.0");
  const before = fake.hits;
  const u = checker({ enabled: false, cacheFile: path.join(tmp(), "update.json") });
  u.start();
  assert.equal(await u.check(), null);
  u.stop();
  assert.equal(fake.hits, before);
});

test("config.json update_check: false turns it off; anything else leaves it on", () => {
  const d = (c) => { const x = tmp(); if (c !== undefined) fs.writeFileSync(path.join(x, "config.json"), JSON.stringify(c)); return x; };
  assert.equal(readConfig(d()).update_check, true);
  assert.equal(readConfig(d({})).update_check, true);
  assert.equal(readConfig(d({ update_check: false })).update_check, false);
  assert.equal(readConfig(d({ update_check: "no" })).update_check, true);
});

test("cache: start() checks and writes update.json; a fresh cache skips the network; a day later it checks again", async () => {
  release("v2.3.0");
  const cacheFile = path.join(tmp(), "sub", "update.json");
  let t = 1_000_000;
  const onChange = [];
  const u1 = checker({ cacheFile, now: () => t, onChange: (s) => onChange.push(s) });
  const hits0 = fake.hits;
  u1.start();
  await new Promise((r) => setTimeout(r, 200));
  u1.stop();
  assert.equal(fake.hits, hits0 + 1, "checked at startup");
  assert.deepEqual(JSON.parse(fs.readFileSync(cacheFile, "utf8")), { latest: "2.3.0", url: REL("v2.3.0"), checked_at: t });

  const u2 = checker({ cacheFile, now: () => t + 60_000, onChange: (s) => onChange.push(s) });
  u2.start();
  await new Promise((r) => setTimeout(r, 100));
  u2.stop();
  assert.equal(fake.hits, hits0 + 1, "cache less than 24 h old: no request");
  assert.deepEqual(u2.status(), { latest: "2.3.0", url: REL("v2.3.0") }, "served from the cache");

  release("v2.4.0");
  const u3 = checker({ cacheFile, now: () => t + 24 * 3600_000 + 1 });
  u3.start();
  await new Promise((r) => setTimeout(r, 200));
  u3.stop();
  assert.equal(fake.hits, hits0 + 2, "cache a day old: checks again");
  assert.equal(u3.status().latest, "2.4.0");

  const u4 = createUpdateChecker({ currentVersion: "2.4.0", url: API, cacheFile, now: () => t });
  u4.start(); u4.stop();
  assert.equal(u4.status(), null, "after updating, the cached release is no longer newer");
});

test("repeats every everyMs", async () => {
  release("v2.2.1");
  const h0 = fake.hits;
  const u = checker({ everyMs: 60 });
  u.start();
  await new Promise((r) => setTimeout(r, 400));
  u.stop();
  assert.ok(fake.hits - h0 >= 3, `checked ${fake.hits - h0} times`);
});

test("/v2/status carries update: {latest, url} | null; off by default in createDevice", async () => {
  const root = tmp();
  const off = createDevice({ root, port: 0, statusPollMs: 0, allowedOrigins: [], lomSend: () => {} });
  assert.equal(off.status().update, null);

  release("v99.0.0");
  const seen = [];
  const dev = createDevice({ root, port: 0, statusPollMs: 0, allowedOrigins: [], lomSend: () => {},
    updateOpts: { enabled: true, url: API, timeoutMs: 300, cacheFile: path.join(root, "update.json") }, onUpdate: (u) => seen.push(u) });
  const port = await dev.start();
  try {
    await dev.updater.check();
    const body = await new Promise((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: "/v2/status" }, (res) => {
        let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => resolve(JSON.parse(b)));
      }).on("error", reject);
    });
    assert.equal(body.device_version, DEVICE_VERSION);
    assert.deepEqual(body.update, { latest: "99.0.0", url: REL("v99.0.0") });
    assert.deepEqual(seen.at(-1), { latest: "99.0.0", url: REL("v99.0.0") });
  } finally { await dev.stop(); }
});

test("panel status line shows Update available: v<x>", () => {
  assert.equal(updateText(null), "");
  assert.equal(updateText({ latest: "2.3.0" }), "Update available: v2.3.0");
  assert.equal(statusText({ listening: 47823, song: { tempo: 120, song_beats: 128, sig: [4, 4] }, update: { latest: "2.3.0" } }),
    "Live is listening · 120 BPM · bar 33 · Update available: v2.3.0");
  assert.equal(statusText({ listening: 47823, song: { tempo: 120, song_beats: 128, sig: [4, 4] }, update: null }), "Live is listening · 120 BPM · bar 33");
  const out = [];
  const p = createPanel((w, x) => out.push([w, x]));
  p.onListening(47823);
  p.onUpdate({ latest: "2.3.0", url: RELEASES_PAGE });
  assert.match(out.filter(([w]) => w === "status").at(-1)[1], /Update available: v2\.3\.0$/);
  p.onUpdate(null);
  assert.doesNotMatch(out.filter(([w]) => w === "status").at(-1)[1], /Update/);
});
