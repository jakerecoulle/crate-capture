// #203: Mac Capture's path into POST /v2/drops (no Origin + X-Crate-Helper-Token), contracts/drop-v2.md.
// Ephemeral ports (never 47823). The token is generated per test run, never a literal.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { startFakeDevice } from "../fake_device.mjs";
import { checkRequest } from "../../src/node/server.mjs";
import { ensureHelperToken, tokenMatches, HELPER_TOKEN_FILE } from "../../src/node/helper_token.mjs";
import { tone } from "../../src/node/wavio.mjs";

const EXT = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
const ID = (n) => `0190a1b2-c3d4-7e5f-8a9b-${String(n).padStart(12, "0")}`;
const WAV = tone({ seconds: 1, dbfs: -20 });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "crate-helper-token-"));

function req(port, { method = "GET", path: p = "/v2/status", headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port, method, path: p, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => { const t = Buffer.concat(chunks).toString(); resolve({ status: res.statusCode, headers: res.headers, body: t ? JSON.parse(t) : null }); });
    });
    r.on("error", reject);
    if (body) r.end(body); else r.end();
  });
}
const macPost = (port, n, token, extra = {}) => req(port, { method: "POST", path: "/v2/drops", body: WAV,
  headers: { "Content-Type": "audio/wav", "X-Drop-Id": ID(n), "X-Drop-Name": encodeURIComponent("Spotify"), "X-Drop-Source": "mac",
    ...(token === undefined ? {} : { "X-Crate-Helper-Token": token }), ...extra } });

const devs = [];
after(async () => { for (const d of devs) await d.stop(); });

test("ensureHelperToken: creates 64 hex chars at 0600, then returns the same one", () => {
  const dir = tmp();
  const t = ensureHelperToken(dir);
  assert.match(t, /^[0-9a-f]{64}$/);
  const st = fs.statSync(path.join(dir, HELPER_TOKEN_FILE));
  assert.equal(st.mode & 0o777, 0o600);
  assert.equal(ensureHelperToken(dir), t);
});

test("ensureHelperToken: tightens wider permissions, replaces a damaged file, refuses a symlink", () => {
  const dir = tmp(), f = path.join(dir, HELPER_TOKEN_FILE);
  const t = ensureHelperToken(dir);
  fs.chmodSync(f, 0o644);
  assert.equal(ensureHelperToken(dir), t);
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  fs.writeFileSync(f, "not a token");
  const t2 = ensureHelperToken(dir);
  assert.notEqual(t2, t);
  assert.match(t2, /^[0-9a-f]{64}$/);
  fs.rmSync(f);
  fs.symlinkSync(path.join(dir, "elsewhere"), f);
  assert.throws(() => ensureHelperToken(dir), /not a regular file/);
});

test("tokenMatches: exact, trimmed; wrong, short, missing and non-string refused", () => {
  const t = crypto.randomBytes(32).toString("hex");
  assert.equal(tokenMatches(t, t), true);
  assert.equal(tokenMatches(` ${t}\n`, t), true);
  assert.equal(tokenMatches(t.slice(0, -1) + (t.endsWith("0") ? "1" : "0"), t), false);
  assert.equal(tokenMatches(t.slice(0, 10), t), false);
  assert.equal(tokenMatches(undefined, t), false);
  assert.equal(tokenMatches(t, null), false);
});

test("checkRequest: helper path needs no Origin, this install's token, and the Host check still applies", () => {
  const helperToken = crypto.randomBytes(32).toString("hex");
  const o = { port: 1, helperToken };
  assert.deepEqual(checkRequest({ method: "POST", host: "127.0.0.1:1", helperToken }, o), { ok: true, helper: true });
  assert.equal(checkRequest({ method: "POST", host: "localhost:1", helperToken }, o).ok, false, "DNS rebinding Host");
  assert.equal(checkRequest({ method: "POST", host: "127.0.0.1:1", helperToken, origin: EXT }, o).ok, false, "token + extension Origin");
  assert.equal(checkRequest({ method: "POST", host: "127.0.0.1:1", helperToken, origin: "https://evil.example" }, o).ok, false);
  assert.equal(checkRequest({ method: "POST", host: "127.0.0.1:1", helperToken: "x" }, o).ok, false, "wrong token");
  assert.equal(checkRequest({ method: "POST", host: "127.0.0.1:1", helperToken: "" }, o).ok, false, "empty token");
  assert.equal(checkRequest({ method: "POST", host: "127.0.0.1:1", helperToken }, { port: 1 }).ok, false, "device without a token");
  assert.equal(checkRequest({ method: "POST", host: "127.0.0.1:1" }, o).ok, false, "no Origin, no token");
});

test("POST /v2/drops from Mac Capture: placed with the right token; refused without, with a wrong one, or with an Origin", async () => {
  const dir = tmp();
  const token = ensureHelperToken(dir);
  const d = await startFakeDevice({ port: 0, helperToken: token, fake: { songTime: 32 } });
  devs.push(d);

  const none = await macPost(d.port, 1);
  assert.equal(none.status, 403); assert.equal(none.body.code, "FORBIDDEN");
  const wrong = await macPost(d.port, 2, crypto.randomBytes(32).toString("hex"));
  assert.equal(wrong.status, 403); assert.equal(wrong.body.code, "FORBIDDEN");
  const withOrigin = await macPost(d.port, 3, token, { Origin: EXT });
  assert.equal(withOrigin.status, 403);
  const web = await macPost(d.port, 4, token, { Origin: "https://evil.example" });
  assert.equal(web.status, 403);
  assert.equal(d.fake.tracks.length, 2, "nothing inserted");

  const ok = await macPost(d.port, 5, token);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.state, "placed");
  assert.equal(ok.headers["access-control-allow-origin"], undefined, "no CORS header for the helper");
  assert.match(ok.body.file_path, /Spotify\.wav$/);
  const again = await macPost(d.port, 5, token);
  assert.deepEqual(again.body, ok.body, "same X-Drop-Id -> same body, no second clip");
  assert.equal(d.fake.tracks.length, 3);
  const g = await req(d.port, { path: `/v2/drops/${ID(5)}`, headers: { "X-Crate-Helper-Token": token } });
  assert.deepEqual(g.body, ok.body, "GET with the token works too");
});

test("Mac Capture may only send X-Drop-Source: mac; the extension may not send mac", async () => {
  const token = ensureHelperToken(tmp());
  const d = await startFakeDevice({ port: 0, helperToken: token });
  devs.push(d);
  assert.equal((await macPost(d.port, 6, token, { "X-Drop-Source": "chrome" })).body.code, "BAD_REQUEST");
  const extMac = await req(d.port, { method: "POST", path: "/v2/drops", body: WAV,
    headers: { Origin: EXT, "X-Drop-Id": ID(7), "X-Drop-Source": "mac" } });
  assert.equal(extMac.body.code, "BAD_REQUEST");
  assert.equal(d.fake.tracks.length, 2);
});

test("a device started without a helper token refuses the helper path", async () => {
  const d = await startFakeDevice({ port: 0 });
  devs.push(d);
  const r = await macPost(d.port, 8, crypto.randomBytes(32).toString("hex"));
  assert.equal(r.status, 403);
});
