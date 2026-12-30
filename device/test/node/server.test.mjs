// server.mjs over real HTTP, through test/fake_device.mjs (real server + ingest + lom.js on FakeLive).
// Ephemeral ports (never 47823; no clash with the extension e2e on 47893+). Contract: contracts/drop-v2.md.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startFakeDevice } from "../fake_device.mjs";
import { createDropServer, checkRequest, PortInUseError } from "../../src/node/server.mjs";
import { tone } from "../../src/node/wavio.mjs";

const EXT = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
const ID = (n) => `0190a1b2-c3d4-7e5f-8a9b-${String(n).padStart(12, "0")}`;
const WAV = tone({ seconds: 1, dbfs: -20 });

function req(port, { method = "GET", path: p = "/v2/status", headers = {}, body = null, host } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port, method, path: p,
      headers: { Host: host ?? `127.0.0.1:${port}`, ...headers } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const t = Buffer.concat(chunks).toString();
        resolve({ status: res.statusCode, headers: res.headers, body: t ? JSON.parse(t) : null });
      });
    });
    r.on("error", reject);
    if (body) r.end(body); else r.end();
  });
}
const post = (port, n, extra = {}, body = WAV) => req(port, { method: "POST", path: "/v2/drops", body,
  headers: { Origin: EXT, "Content-Type": "audio/wav", "X-Drop-Id": ID(n), "X-Drop-Name": encodeURIComponent("Tab · Title/1"), "X-Drop-Source": "chrome", ...extra } });

const devs = [];
// Always an ephemeral port: the extension's e2e may hold 47893+ at the same time on a dev machine.
async function dev(_label, opts = {}) { const d = await startFakeDevice({ port: 0, ...opts }); devs.push(d); return d; }
after(async () => { for (const d of devs) await d.stop(); });

test("GET /v2/status: api 2, live block with song_beats and playhead_bar, phone row", async () => {
  const d = await dev(47893, { fake: { songTime: 64, tempo: 124 } });
  const r = await req(d.port);
  assert.equal(r.status, 200);
  assert.equal(r.body.api, 2);
  assert.equal(r.body.live.tempo, 124);
  assert.deepEqual(r.body.live.sig, [4, 4]);
  assert.equal(r.body.live.song_beats, 64);
  assert.equal(r.body.live.playhead_bar, 17);
  assert.equal(r.body.live.playing, false);
  assert.equal(r.body.busy, false);
  assert.deepEqual(r.body.phone, { enabled: false, folder: null, watching: false, waiting: 0, relay: "not_set_up", phones: null });
});

test("POST /v2/drops: placed, CORS header, file named from X-Drop-Name; retry returns the same body", async () => {
  const d = await dev(47894, { fake: { songTime: 32 } });
  const r = await post(d.port, 1);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.headers["access-control-allow-origin"], EXT);
  assert.equal(r.body.state, "placed");
  assert.equal(r.body.bar, 9);
  assert.equal(r.body.track_number, 3);
  assert.match(r.body.file_path, /Tab · Title-1\.wav$/);
  const again = await post(d.port, 1);
  assert.deepEqual(again.body, r.body);
  assert.equal(d.fake.tracks.length, 3);
  const g = await req(d.port, { path: `/v2/drops/${ID(1)}` });
  assert.deepEqual(g.body, r.body);
  assert.equal(fs.readdirSync(path.join(d.root, "incoming")).length, 0, "no leftover .part files");
});

test("X-Drop-At while playing -> the Record-time beat", async () => {
  const d = await dev(47895, { fake: { playing: true, songTime: 200 } });
  const r = await post(d.port, 2, { "X-Drop-At": "48.5" });
  assert.equal(r.body.beat_time, 48.5);
  assert.equal(r.body.bar, 13);
});

test("Host and Origin checks (leader ruling)", async () => {
  const d = await dev(47896);
  assert.equal((await req(d.port, { host: "localhost:47896" })).status, 403, "DNS-rebinding Host");
  assert.equal((await req(d.port, { host: "evil.example:47896" })).status, 403);
  assert.equal((await req(d.port, { headers: { Origin: "https://evil.example" } })).status, 403, "web page GET");
  assert.equal((await req(d.port, { headers: { Origin: "http://127.0.0.1:47896" } })).status, 403);
  assert.equal((await req(d.port)).status, 200, "GET without Origin is fine (local tools)");
  assert.equal((await req(d.port, { headers: { Origin: EXT } })).status, 200);
  const noOrigin = await req(d.port, { method: "POST", path: "/v2/drops", body: WAV, headers: { "X-Drop-Id": ID(3) } });
  assert.equal(noOrigin.status, 403); assert.equal(noOrigin.body.code, "FORBIDDEN");
  const webPost = await post(d.port, 4, { Origin: "https://evil.example" });
  assert.equal(webPost.status, 403);
  assert.equal(d.fake.tracks.length, 2, "nothing inserted");
  const pre = await req(d.port, { method: "OPTIONS", path: "/v2/drops", headers: { Origin: EXT } });
  assert.equal(pre.status, 204);
  assert.match(pre.headers["access-control-allow-headers"], /X-Drop-At/);
  assert.deepEqual(checkRequest({ method: "GET", host: "127.0.0.1:1", origin: EXT }, { port: 1, allowedOrigins: ["chrome-extension://" + "b".repeat(32)] }).ok, false, "allow-list");
});

test("bad requests: id, source, X-Drop-At, empty body; unknown id 404; unknown path 404", async () => {
  const d = await dev(47897);
  assert.equal((await post(d.port, 5, { "X-Drop-Id": "nope" })).body.code, "BAD_REQUEST");
  assert.equal((await post(d.port, 5, { "X-Drop-Source": "fax" })).body.code, "BAD_REQUEST");
  assert.equal((await post(d.port, 5, { "X-Drop-At": "soon" })).body.code, "BAD_REQUEST");
  const empty = await post(d.port, 5, {}, null);
  assert.equal(empty.status, 415);
  const g = await req(d.port, { path: `/v2/drops/${ID(99)}` });
  assert.equal(g.status, 404); assert.equal(g.body.code, "NOT_FOUND"); assert.equal(g.body.id, ID(99));
  assert.equal((await req(d.port, { path: "/v1/anything" })).status, 404);
});

test("SILENT over HTTP: 422 with message and fix, no track", async () => {
  const d = await dev(47898);
  const r = await post(d.port, 6, {}, tone({ seconds: 1, dbfs: -80 }));
  assert.equal(r.status, 422);
  assert.deepEqual(Object.keys(r.body).sort(), ["code", "fix", "id", "message"]);
  assert.equal(d.fake.tracks.length, 2);
});

test("in flight: GET -> 202 placing; Live not answering -> 503 LIVE_BUSY; retry after Live is back -> placed", async () => {
  const d = await dev(47899, { ingestOpts: { execTimeoutMs: 300 } });
  d.setHang(true);
  const p = post(d.port, 7);
  await new Promise((r) => setTimeout(r, 100));
  const g = await req(d.port, { path: `/v2/drops/${ID(7)}` });
  assert.equal(g.status, 202); assert.deepEqual(g.body, { id: ID(7), state: "placing" });
  const st = await req(d.port);
  assert.equal(st.body.busy, true);
  const r = await p;
  assert.equal(r.status, 503); assert.equal(r.body.code, "LIVE_BUSY");
  d.setHang(false);
  const ok = await post(d.port, 7);
  assert.equal(ok.body.state, "placed");
});

test("recording: GET shows waiting_for_recording until Live stops recording", async () => {
  const d = await dev(0, { fake: { playing: true, recordMode: 1 } });
  const p = post(d.port, 8);
  await new Promise((r) => setTimeout(r, 300));
  const g = await req(d.port, { path: `/v2/drops/${ID(8)}` });
  assert.deepEqual(g.body, { id: ID(8), state: "waiting_for_recording" });
  d.fake.recordMode = 0;
  const r = await p;
  assert.equal(r.body.state, "placed");
});

test("200 MB cap: Content-Length over the cap -> 413 before reading; a streamed body over the cap -> 413", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cap-"));
  let called = 0;
  const s = createDropServer({ ingest: { ingest: async () => { called++; return { http: 200, body: {} }; }, get: () => null },
    getStatus: () => ({}), port: 0, maxBytes: 1000, incomingDir: dir });
  await s.listen();
  try {
    const big = await post(s.port, 9, {}, Buffer.alloc(5000));
    assert.equal(big.status, 413); assert.equal(big.body.code, "TOO_LARGE");
    const chunked = await new Promise((resolve, reject) => {
      const r = http.request({ host: "127.0.0.1", port: s.port, method: "POST", path: "/v2/drops",
        headers: { Host: `127.0.0.1:${s.port}`, Origin: EXT, "X-Drop-Id": ID(9), "Transfer-Encoding": "chunked" } }, (res) => {
        let t = ""; res.on("data", (c) => (t += c)); res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(t) }));
      });
      r.on("error", reject);
      for (let i = 0; i < 5; i++) r.write(Buffer.alloc(400));
      r.end();
    });
    assert.equal(chunked.status, 413);
    assert.equal(called, 0);
    assert.equal(fs.readdirSync(dir).length, 0);
  } finally { await s.close(); }
});

test("port in use -> PortInUseError with the device message", async () => {
  const d = await dev(0);
  const s = createDropServer({ ingest: {}, getStatus: () => ({}), port: d.port, incomingDir: os.tmpdir() });
  await assert.rejects(s.listen(), (e) => e instanceof PortInUseError && e.code === "PORT_IN_USE" && /^Port \d+ busy: another Crate Capture or app\. Run make doctor\.$/.test(e.message));
});

test("OPTIONS without an Origin: refused, no Access-Control-Allow-Origin header; stale .part files removed at start", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "parts-"));
  fs.mkdirSync(path.join(root, "incoming"));
  fs.writeFileSync(path.join(root, "incoming", "old.1.part"), "x");
  const d = await dev(0, { root });
  assert.deepEqual(fs.readdirSync(path.join(root, "incoming")), []);
  const pre = await req(d.port, { method: "OPTIONS", path: "/v2/drops" });
  assert.equal(pre.status, 403, "a preflight always carries an Origin; none -> refused");
  assert.equal(pre.headers["access-control-allow-origin"], undefined, "never 'null'");
});
