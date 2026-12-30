// relay.mjs (contracts/relay-v1.md) end to end: phone-side WebCrypto encryption -> fake relay (HTTP + WebSocket,
// port 47906) -> the real device (server, ingest, lom.js on FakeLive, port 47907) -> ack. Never real Live, no sound.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { startFakeRelay } from "./fake_relay.mjs";
import { encryptDrop, newKey, CHUNK } from "./phone_crypto.mjs";
import { startFakeDevice } from "../fake_device.mjs";
import { relayRefusalText } from "../../src/node/relay.mjs";
import { createRelay, decryptMeta, decryptChunk, unb64u, pairUrl, showCode, normCode, ackResult, extOf, RelayCryptoError } from "../../src/node/relay.mjs";
import { phoneText, createPanel } from "../../src/node/ui.mjs";
import { tone } from "../../src/node/wavio.mjs";

const RELAY_PORT = 47906, DEVICE_PORT = 47907;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 5000, what = "condition") {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}
const wav = (s = 2) => tone({ seconds: s, dbfs: -20, padSilenceS: 0.1 });

async function rig({ fake = {}, relayOpts = {}, answerPings = true } = {}) {
  const relay = await startFakeRelay({ port: RELAY_PORT, answerPings });
  const cloudDir = fs.mkdtempSync(path.join(os.tmpdir(), "crate-cloud-"));
  const statuses = [], paired = [], logs = [];
  let d;
  try {
    d = await startFakeDevice({
      port: DEVICE_PORT, fake: { songTime: 64, ...fake }, log: (l, m) => logs.push(`${l} ${m}`),
      relay: { relayUrl: relay.url, cloudDir, onRelay: (s) => statuses.push(s.relay), onPhonePaired: (n) => paired.push(n),
        relayOpts: { backoffMinMs: 50, backoffMaxMs: 300, pingMs: 200, macName: "Studio Mac", ...relayOpts } },
    });
  } catch (e) { await relay.close(); throw e; }
  const r = d.dev.relay;
  await r.ensureMac();
  const mac = relay.mac();
  await until(() => relay.connected(mac) && r.status().connected, 5000, "socket");
  const cloud = () => JSON.parse(fs.readFileSync(path.join(cloudDir, "cloud.json"), "utf8"));
  return {
    relay, d, r, mac, cloudDir, cloud, statuses, paired, logs,
    async close() { await d.stop(); await relay.close(); },
  };
}

// raw HTTP so Host/Origin/Sec-Fetch-Site are exactly what a browser (or an attacker) sends
function raw({ method = "GET", p = "/pair", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: DEVICE_PORT, method, path: p, headers: { Host: `127.0.0.1:${DEVICE_PORT}`, ...headers } }, (res) => {
      let b = ""; res.setEncoding("utf8"); res.on("data", (c) => (b += c)); res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: b }));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}
const SELF = `http://127.0.0.1:${DEVICE_PORT}`;
const form = (o) => ({ headers: { Origin: SELF, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(o).toString() });
const tokenOf = (html) => /name="token" value="([^"]+)"/.exec(html)?.[1];

// ---------- crypto interop (no network) ----------

test("crypto interop: WebCrypto (phone) encrypts 2.5 MiB, relay.mjs decrypts meta and every chunk", async () => {
  const k = newKey();
  const audio = Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(65536)));
  const big = Buffer.concat(Array.from({ length: 40 }, () => audio)).subarray(0, Math.floor(2.5 * CHUNK));
  const e = await encryptDrop(k, big, { title: "Idea #4 ✓", mime: "audio/mp4" });
  assert.equal(e.chunks.length, 3);
  assert.equal(e.chunks[0].length, CHUNK + 16);
  const key = unb64u(k, 32);
  const meta = decryptMeta(key, e.drop_id, e.meta);
  assert.equal(meta.title, "Idea #4 ✓"); assert.equal(meta.mime, "audio/mp4"); assert.equal(meta.n, 3); assert.equal(meta.bytes, big.length);
  const prefix = unb64u(meta.nonce_prefix, 8);
  const out = Buffer.concat(e.chunks.map((c, i) => decryptChunk(key, e.drop_id, prefix, i, 3, c)));
  assert.ok(out.equals(big));
});

test("crypto: a tampered chunk, swapped chunks, a wrong drop id or key, a tampered meta -> BAD_AUDIO", async () => {
  const k = newKey();
  const e = await encryptDrop(k, Buffer.alloc(CHUNK + 10, 7));
  const key = unb64u(k, 32);
  const meta = decryptMeta(key, e.drop_id, e.meta);
  const prefix = unb64u(meta.nonce_prefix, 8);
  const bad = (fn) => assert.throws(fn, (x) => x instanceof RelayCryptoError && x.code === "BAD_AUDIO");
  const t = Buffer.from(e.chunks[0]); t[100] ^= 1;
  bad(() => decryptChunk(key, e.drop_id, prefix, 0, 2, t));
  bad(() => decryptChunk(key, e.drop_id, prefix, 0, 2, e.chunks[1]));           // order (iv + aad bind i)
  bad(() => decryptChunk(key, e.drop_id, prefix, 1, 3, e.chunks[1]));           // n is in the aad
  bad(() => decryptChunk(key, "0190a1b2-c3d4-7e5f-8a9b-000000000001", prefix, 0, 2, e.chunks[0]));
  bad(() => decryptChunk(unb64u(newKey(), 32), e.drop_id, prefix, 0, 2, e.chunks[0]));
  const m = Buffer.from(e.meta, "base64url"); m[20] ^= 1;
  bad(() => decryptMeta(key, e.drop_id, m.toString("base64url")));
  bad(() => decryptMeta(key, e.drop_id, "not base64url!"));
});

test("helpers: pair URL fragment, code display, ack mapping, mime -> extension", () => {
  assert.equal(pairUrl("https://r.example.dev/", "k7q-4mz", "KEY_-x", "Jo’s Mac"), "https://r.example.dev/p#c=K7Q4MZ&k=KEY_-x&m=Jo%E2%80%99s%20Mac");
  assert.equal(showCode("K7Q4MZ"), "K7Q-4MZ"); assert.equal(normCode("k7q-4mz"), "K7Q4MZ");
  assert.deepEqual(ackResult({ state: "placed", track_number: 7, track_name: "Idea", bar: 33, file_path: "/x" }), { status: "placed", track_number: 7, bar: 33 });
  // ruling 8: WARP_STUCK is placed with a note, final, never retryable
  assert.deepEqual(ackResult({ id: "x", code: "WARP_STUCK", message: "m", track_number: 3, track_name: "Idea", bar: 5 }),
    { status: "placed", track_number: 3, bar: 5, code: "WARP_STUCK", message: "Placed, but Live warped it. Turn Warp off on the clip." });
  assert.equal(ackResult({ code: "WARP_STUCK", track_number: 3, bar: 5 }, { redelivery: true }).status, "duplicate");
  assert.equal(ackResult({ state: "placed", track_number: 7 }, { redelivery: true }).status, "duplicate");
  assert.deepEqual(ackResult({ state: "waiting" }), { status: "waiting" });
  assert.deepEqual(ackResult({ id: "x", code: "SILENT", message: "That was silent", fix: "…" }), { status: "failed", code: "SILENT", message: "That was silent", retryable: false });
  for (const c of ["LIVE_BUSY", "LIVE_ERROR", "CLIP_CREATE_FAILED", "DISK", "TRACKS_CHANGED", "RECORDING_TOO_LONG"]) assert.equal(ackResult({ code: c }).retryable, true, c);
  for (const c of ["SILENT", "TOO_LONG", "BAD_AUDIO", "TOO_LARGE"]) assert.equal(ackResult({ code: c }).retryable, false, c);
  assert.equal(extOf("audio/mp4;codecs=mp4a.40.2"), "m4a"); assert.equal(extOf("audio/wav"), "wav"); assert.equal(extOf("audio/webm;codecs=opus"), "webm");
});

test("Phone row copy for every relay state, and the paired toast", () => {
  assert.equal(phoneText(null), "Phone: not set up");
  assert.equal(phoneText({ relay: "not_set_up" }), "Phone: not set up");
  assert.equal(phoneText({ relay: "unpaired" }), "Phone: tap Pair a phone");
  assert.equal(phoneText({ relay: "connected", phones: 2 }), "Phone: connected · 2 phones");
  assert.equal(phoneText({ relay: "connected", phones: 1 }), "Phone: connected · 1 phone");
  assert.equal(phoneText({ relay: "offline" }), "Phone: offline (retrying)");
  assert.equal(phoneText({ relay: "limited" }), "Phone: the relay is busy. Try Pair a phone later");
  assert.equal(phoneText({ relay: "paused" }), "Phone: the shared relay is paused. Try later");
  const out = [], timers = []; let t = 0;
  const p = createPanel((w, x) => out.push([w, x]), { now: () => t, setTimer: (fn, ms) => timers.push([fn, ms]) });
  p.onRelay({ relay: "connected", phones: 1 });
  p.onPhonePaired("Jo's iPhone");
  assert.deepEqual(out.filter(([w]) => w === "phone").map(([, x]) => x).slice(-2), ["Phone: connected · 1 phone", "Phone: Jo's iPhone paired ✓"]);
  t = 5000; timers.at(-1)[0]();
  assert.equal(out.filter(([w]) => w === "phone").at(-1)[1], "Phone: connected · 1 phone");
});

// ---------- the device against the fake relay ----------

test("first pairing registers the Mac: cloud.json 0600 with a 32-byte k_e2e; no relay_url -> not set up", async () => {
  const x = await rig();
  try {
    const c = x.cloud();
    assert.equal(fs.statSync(path.join(x.cloudDir, "cloud.json")).mode & 0o777, 0o600);
    assert.equal(c.relay_url, x.relay.url); assert.equal(c.mac_id, x.mac); assert.equal(c.mac_name, "Studio Mac");
    assert.equal(unb64u(c.k_e2e).length, 32);
    assert.deepEqual(x.relay.hello.map((h) => typeof h.device_version), ["string"]);
    assert.equal(x.r.status().relay, "unpaired", "connected, no phones yet");
    assert.equal(x.d.dev.status().phone.relay, "unpaired");
    assert.equal(x.d.dev.status().phone.enabled, true);
  } finally { await x.close(); }
  const d = await startFakeDevice({ port: DEVICE_PORT });
  try {
    assert.equal(d.dev.status().phone.relay, "not_set_up");
    const page = await raw();
    assert.equal(page.status, 200);
    assert.match(page.body, /Phone: not set up/);
    assert.match(page.body, /make setup RELAY_URL=/);
  } finally { await d.stop(); }
});

test("drop -> decrypt -> ingest (source phone, playhead) -> ack placed; redelivery -> duplicate, no second track", async () => {
  const x = await rig({ fake: { songTime: 64 } });
  try {
    const e = await encryptDrop(x.cloud().k_e2e, wav(2), { title: "Hum idea" });
    const tracks0 = x.d.fake.tracks.length;
    x.relay.addDrop(x.mac, e);
    const a = await x.relay.waitAck((m) => m.drop_id === e.drop_id);
    assert.equal(a.result.status, "placed", JSON.stringify(a));
    assert.equal(a.result.bar, 17); assert.equal(a.result.track_number, tracks0 + 1);
    assert.equal(x.d.fake.tracks.length, tracks0 + 1);
    const leftovers = fs.readdirSync(path.join(x.d.root, "incoming")).filter((f) => f.startsWith(e.drop_id));
    assert.deepEqual(leftovers, [], "no .part or temp file left");
    x.relay.redeliver(e.drop_id);
    const b = await x.relay.waitAck((m) => m.drop_id === e.drop_id && m !== a);
    assert.deepEqual(b.result, { ...a.result, status: "duplicate" });
    assert.equal(x.d.fake.tracks.length, tracks0 + 1, "no second insert");
    assert.equal(x.relay.log.filter((l) => l.includes(`/drops/${e.drop_id}/chunks/`)).length, 1, "a redelivery does not refetch");
  } finally { await x.close(); }
});

test("a tampered chunk through the full path -> ack failed BAD_AUDIO, nothing inserted", async () => {
  const x = await rig();
  try {
    const e = await encryptDrop(x.cloud().k_e2e, wav(1));
    e.chunks[0][5] ^= 0x80;
    const n0 = x.d.fake.tracks.length;
    x.relay.addDrop(x.mac, e);
    const a = await x.relay.waitAck((m) => m.drop_id === e.drop_id);
    assert.deepEqual(a.result, { status: "failed", code: "BAD_AUDIO", message: "Couldn't read that audio.", retryable: false });
    assert.equal(x.d.fake.tracks.length, n0);
  } finally { await x.close(); }
});

test("offline -> reconnect with backoff; a drop sent meanwhile is delivered on welcome", async () => {
  const x = await rig();
  try {
    x.relay.dropSockets();
    await until(() => x.r.status().relay === "offline", 3000, "offline");
    const e = await encryptDrop(x.cloud().k_e2e, wav(1));
    x.relay.addDrop(x.mac, e);           // stored: the Mac is offline
    const a = await x.relay.waitAck((m) => m.drop_id === e.drop_id, 5000);
    assert.equal(a.result.status, "placed");
    assert.ok(x.statuses.includes("offline"));
    assert.equal(x.r.status().connected, true);
    assert.ok(x.relay.hello.length >= 2, "said hello again");
  } finally { await x.close(); }
});

test("no pong for 2.5 pings -> the device drops the socket and reconnects", async () => {
  const x = await rig({ answerPings: false });
  try {
    const n = x.relay.hello.length;
    await until(() => x.relay.hello.length > n, 4000, "reconnect after silent pings");
    assert.ok(x.logs.some((l) => /no pong/.test(l)));
  } finally { await x.close(); }
});

test("ALREADY_CONNECTED: a second device for the same Mac is refused (4009) and shows in_use; the first stays", async () => {
  const x = await rig();
  const statuses = [];
  const second = createRelay({ relayUrl: x.relay.url, dir: x.cloudDir, ingest: x.d.dev.ingest, incomingDir: path.join(x.d.root, "incoming2"),
    backoffMinMs: 50, backoffMaxMs: 5000, onStatus: (s) => statuses.push(s.relay) });
  try {
    second.start();
    await until(() => statuses.includes("in_use"), 3000, "in_use");
    assert.equal(x.r.status().connected, true);
    assert.equal(x.relay.connected(x.mac), true);
    assert.equal(phoneText(second.status()), "Phone: linked to another Crate Capture (retrying)");
  } finally { second.stop(); await x.close(); }
});

test("stale drop (> 10 min) -> ack waiting; Drop in -> ack placed; a redelivery while held -> waiting", async () => {
  const x = await rig();
  try {
    const e = await encryptDrop(x.cloud().k_e2e, wav(1), { created_at: new Date(Date.now() - 11 * 60 * 1000).toISOString() });
    const n0 = x.d.fake.tracks.length;
    x.relay.addDrop(x.mac, e);
    const w = await x.relay.waitAck((m) => m.drop_id === e.drop_id);
    assert.equal(w.result.status, "waiting");
    assert.equal(x.d.fake.tracks.length, n0);
    assert.equal(x.d.dev.status().phone.waiting, 1);
    x.relay.redeliver(e.drop_id);
    await x.relay.waitAck((m) => m.drop_id === e.drop_id && m !== w && m.result.status === "waiting");
    await x.d.dev.ingest.dropIn(e.drop_id);
    const p = await x.relay.waitAck((m) => m.drop_id === e.drop_id && m.result.status === "placed");
    assert.equal(p.result.track_number, n0 + 1);
    assert.equal(x.relay.drops.get(e.drop_id).state, "placed");
  } finally { await x.close(); }
});

test("phone_paired toast, phones count, Revoke from the /pair page (Origin + token) -> phone gone", async () => {
  const x = await rig();
  try {
    x.relay.addPhone(x.mac, "Jo's iPhone");
    await until(() => x.r.status().relay === "connected" && x.r.status().phones === 1, 3000, "1 phone");
    assert.deepEqual(x.paired, ["Jo's iPhone"]);
    const page = await raw({ headers: { "Sec-Fetch-Site": "none" } });
    assert.equal(page.status, 200, page.body);
    assert.match(page.headers["content-security-policy"], /frame-ancestors 'none'/);
    // not no-referrer: with it Chrome sends "Origin: null" on the page's own form POST and Revoke got 403 (found in a real browser)
    assert.equal(page.headers["referrer-policy"], "same-origin");
    assert.match(page.body, /<svg [^>]*aria-label="QR code"/);
    assert.match(page.body, /class="code" id="code">[2-9A-Z]{3}-[2-9A-Z]{3}</);
    assert.match(page.body, /Jo&#39;s iPhone/);
    assert.ok(!page.body.includes(x.cloud().k_e2e), "the key is only inside the QR");
    const pid = /name="phone_id" value="([^"]+)"/.exec(page.body)[1];
    const r = await raw({ method: "POST", p: "/pair/revoke", ...form({ token: tokenOf(page.body), phone_id: pid }) });
    assert.equal(r.status, 303); assert.equal(r.headers.location, "/pair");
    assert.equal(x.relay.macs.get(x.mac).phones.size, 0);
    await until(() => x.r.status().relay === "unpaired", 3000, "unpaired after revoke");
  } finally { await x.close(); }
});

test("/pair refuses cross-site: bad Host, foreign Origin, Sec-Fetch-Site cross-site, POST without Origin/token, reused token", async () => {
  const x = await rig();
  try {
    x.relay.addPhone(x.mac);
    await until(() => x.r.status().phones === 1, 3000, "phone");
    assert.equal((await raw({ headers: { Host: "evil.example:47907" } })).status, 403, "DNS rebinding");
    assert.equal((await raw({ headers: { Host: "localhost:47907" } })).status, 403);
    assert.equal((await raw({ headers: { Origin: "https://evil.example" } })).status, 403);
    assert.equal((await raw({ headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
    assert.equal((await raw({ method: "PUT" })).status, 405);
    const page = await raw();
    const tok = tokenOf(page.body), pid = /name="phone_id" value="([^"]+)"/.exec(page.body)[1];
    const body = new URLSearchParams({ token: tok, phone_id: pid }).toString();
    const ct = { "Content-Type": "application/x-www-form-urlencoded" };
    assert.equal((await raw({ method: "POST", p: "/pair/revoke", headers: ct, body })).status, 403, "no Origin");
    assert.equal((await raw({ method: "POST", p: "/pair/revoke", headers: { ...ct, Origin: "https://evil.example" }, body })).status, 403);
    assert.equal((await raw({ method: "POST", p: "/pair/revoke", headers: { ...ct, Origin: "null" }, body })).status, 403);
    assert.equal((await raw({ method: "POST", p: "/pair/revoke", headers: { ...ct, Origin: SELF, "Sec-Fetch-Site": "cross-site" }, body })).status, 403);
    assert.equal((await raw({ method: "POST", p: "/pair/revoke", ...form({ phone_id: pid }) })).status, 403, "no token");
    assert.equal((await raw({ method: "POST", p: "/pair/revoke", ...form({ token: "forged", phone_id: pid }) })).status, 403, "forged token");
    assert.equal((await raw({ method: "POST", p: "/pair/revoke", headers: { Origin: SELF, "Content-Type": "text/plain" }, body })).status, 415);
    assert.equal(x.relay.macs.get(x.mac).phones.size, 1, "nothing revoked so far");
    assert.equal((await raw({ method: "POST", p: "/pair/revoke", ...form({ token: tok, phone_id: pid }) })).status, 303);
    assert.equal((await raw({ method: "POST", p: "/pair/revoke", ...form({ token: tok, phone_id: pid }) })).status, 403, "a token works once");
    // the drop API keeps its own rules: a page Origin is still refused there
    const st = await raw({ p: "/v2/status", headers: { Origin: SELF } });
    assert.equal(st.status, 403);
  } finally { await x.close(); }
});

test("Reset cloud link: DELETE /v1/macs/{id}, a new mac and a new k_e2e, phones gone, socket reconnects", async () => {
  const x = await rig();
  try {
    x.relay.addPhone(x.mac);
    await until(() => x.r.status().phones === 1, 3000, "phone");
    const before = x.cloud();
    const page = await raw();
    const r = await raw({ method: "POST", p: "/pair/reset", ...form({ token: tokenOf(page.body) }) });
    assert.equal(r.status, 303);
    assert.ok(x.relay.log.includes(`DELETE /v1/macs/${before.mac_id}`));
    assert.ok(!x.relay.macs.has(before.mac_id));
    const after = x.cloud();
    assert.notEqual(after.mac_id, before.mac_id); assert.notEqual(after.k_e2e, before.k_e2e); assert.notEqual(after.mac_secret, before.mac_secret);
    assert.equal(fs.statSync(path.join(x.cloudDir, "cloud.json")).mode & 0o777, 0o600);
    await until(() => x.relay.connected(after.mac_id), 3000, "new socket");
    assert.equal(x.r.status().relay, "unpaired");
    // an old phone's key no longer opens drops for this Mac
    const e = await encryptDrop(before.k_e2e, wav(1));
    x.relay.addDrop(after.mac_id, e);
    assert.equal((await x.relay.waitAck((m) => m.drop_id === e.drop_id)).result.code, "BAD_AUDIO");
  } finally { await x.close(); }
});

test("Drop in while the socket is down: the final ack is held and sent after the next welcome", async () => {
  const x = await rig({ relayOpts: { backoffMinMs: 800, backoffMaxMs: 1000 } });
  try {
    const e = await encryptDrop(x.cloud().k_e2e, wav(1), { created_at: Date.now() - 20 * 60 * 1000 });
    x.relay.addDrop(x.mac, e);
    await x.relay.waitAck((m) => m.drop_id === e.drop_id && m.result.status === "waiting");
    x.relay.dropSockets();
    await until(() => x.r.status().relay === "offline", 2000, "offline");
    await x.d.dev.ingest.dropIn(e.drop_id);
    assert.ok(x.logs.some((l) => /held until the socket is back/.test(l)));
    const p = await x.relay.waitAck((m) => m.drop_id === e.drop_id && m.result.status === "placed", 5000);
    assert.equal(typeof p.result.track_number, "number");
  } finally { await x.close(); }
});

test("a long emoji Mac name is shortened so the pairing QR still fits (version <= 10)", async () => {
  const x = await rig({ relayOpts: { macName: "🎛️".repeat(40) } });
  try {
    const pr = await x.r.pairing();
    assert.ok(Buffer.byteLength(pr.url) <= 213, `${Buffer.byteLength(pr.url)} bytes`);
    assert.match(pr.url, new RegExp(`#c=${pr.code}&k=${x.cloud().k_e2e}&m=%F0`));
    const page = await raw();
    assert.equal(page.status, 200);
    assert.match(page.body, /aria-label="QR code"/);
  } finally { await x.close(); }
});

test("#156: after a device restart the relay re-sends a waiting drop; the new device re-holds it, Drop in places it", async () => {
  const x = await rig();
  let d2 = null;
  try {
    const e = await encryptDrop(x.cloud().k_e2e, wav(1), { created_at: new Date(Date.now() - 15 * 60 * 1000).toISOString() });
    x.relay.addDrop(x.mac, e);
    await x.relay.waitAck((m) => m.drop_id === e.drop_id && m.result.status === "waiting");
    const root = x.d.root;
    await x.d.stop();                                    // Live closes: the held drop was only in memory
    const acks0 = x.relay.acks.length;
    d2 = await startFakeDevice({ port: DEVICE_PORT, root, fake: { songTime: 64 },
      relay: { relayUrl: x.relay.url, cloudDir: x.cloudDir, relayOpts: { backoffMinMs: 50, backoffMaxMs: 300, pingMs: 200 } } });
    const again = await x.relay.waitAck((m) => m.drop_id === e.drop_id && x.relay.acks.indexOf(m) >= acks0);
    assert.equal(again.result.status, "waiting", "still stale by created_at: held again, not placed");
    assert.deepEqual(d2.dev.ingest.waiting().map((w) => w.id), [e.drop_id]);
    const before = d2.fake.tracks.length;
    await d2.dev.ingest.dropIn(e.drop_id);
    const p = await x.relay.waitAck((m) => m.drop_id === e.drop_id && m.result.status === "placed");
    assert.equal(p.result.bar, 17);
    assert.equal(d2.fake.tracks.length, before + 1, "placed only after Drop in");
    assert.equal(x.relay.drops.get(e.drop_id).state, "placed");
  } finally { await d2?.stop(); await x.relay.close(); }
});

test("#170: concurrent first pairings register one Mac; the socket uses the cloud.json identity", async () => {
  const relay = await startFakeRelay({ port: RELAY_PORT });
  const cloudDir = fs.mkdtempSync(path.join(os.tmpdir(), "crate-cloud-"));
  const d = await startFakeDevice({ port: DEVICE_PORT,
    relay: { relayUrl: relay.url, cloudDir, relayOpts: { backoffMinMs: 50, backoffMaxMs: 300, pingMs: 200 } } });
  try {
    const r = d.dev.relay;
    const [a, b, c] = await Promise.all([r.pairing(), r.pairing(), raw().then(() => r.pairing())]);
    assert.equal(relay.log.filter((l) => l === "POST /v1/macs").length, 1, "one registration");
    assert.equal(relay.macs.size, 1);
    const cloud = JSON.parse(fs.readFileSync(path.join(cloudDir, "cloud.json"), "utf8"));
    await until(() => relay.connected(cloud.mac_id), 3000, "socket on the cloud.json mac");
    assert.equal(a.code, b.code); assert.equal(b.code, c.code, "reloads reuse the live code");
    assert.match(a.url, new RegExp(`&k=${cloud.k_e2e}&`));
  } finally { await d.stop(); await relay.close(); }
});

test("#170: cloud.json replaced on disk (another process) -> the next connect follows the file, never the stale secret", async () => {
  const x = await rig();
  try {
    const other = await (await fetch(`${x.relay.url}/v1/macs`, { method: "POST", body: JSON.stringify({ name: "Other" }) })).json();
    const c = x.cloud();
    fs.writeFileSync(path.join(x.cloudDir, "cloud.json"), JSON.stringify({ ...c, mac_id: other.mac_id, mac_secret: other.mac_secret }), { mode: 0o600 });
    x.relay.dropSockets();
    await until(() => x.relay.connected(other.mac_id), 3000, "socket on the new identity");
    assert.equal(x.r.status().mac_id, other.mac_id);
  } finally { await x.close(); }
});

test("#172: no ack field carries the decrypted title (placed, duplicate, failed, waiting)", async () => {
  const x = await rig();
  try {
    const title = "Secret Hook Idea ✓";
    const placed = await encryptDrop(x.cloud().k_e2e, wav(1), { title });
    const stale = await encryptDrop(x.cloud().k_e2e, wav(1), { title, created_at: new Date(Date.now() - 30 * 60 * 1000).toISOString() });
    const silent = await encryptDrop(x.cloud().k_e2e, tone({ seconds: 1, dbfs: -120 }), { title });
    for (const e of [placed, stale, silent]) x.relay.addDrop(x.mac, e);
    for (const e of [placed, stale, silent]) await x.relay.waitAck((m) => m.drop_id === e.drop_id);
    x.relay.redeliver(placed.drop_id);
    await x.relay.waitAck((m) => m.drop_id === placed.drop_id && m.result.status === "duplicate");
    const all = JSON.stringify(x.relay.acks);
    assert.ok(!all.includes("Secret") && !all.includes("Hook"), all);
    for (const a of x.relay.acks) assert.equal(a.result.track_name, undefined);
    assert.deepEqual(x.relay.acks.map((a) => a.result.status).sort(), ["duplicate", "failed", "placed", "waiting"]);
  } finally { await x.close(); }
});

test("#171: WARP_STUCK through the full path acks placed + note, final; a Retry redelivery acks duplicate, no second insert", async () => {
  const x = await rig({ fake: { warpingNever: true } });
  try {
    const e = await encryptDrop(x.cloud().k_e2e, wav(1));
    const n0 = x.d.fake.tracks.length;
    x.relay.addDrop(x.mac, e);
    const a = await x.relay.waitAck((m) => m.drop_id === e.drop_id);
    assert.equal(a.result.status, "placed"); assert.equal(a.result.code, "WARP_STUCK");
    assert.equal(a.result.retryable, undefined);
    assert.equal(typeof a.result.track_number, "number");
    x.relay.redeliver(e.drop_id);
    const b = await x.relay.waitAck((m) => m.drop_id === e.drop_id && m !== a);
    assert.equal(b.result.status, "duplicate"); assert.equal(b.result.track_number, a.result.track_number);
    assert.equal(x.d.fake.tracks.length, n0 + 1);
  } finally { await x.close(); }
});

test("/pair: a reload keeps the live code; New code (POST, token) makes another", async () => {
  const x = await rig();
  try {
    const code = (h) => /id="code">([^<]+)</.exec(h)[1];
    const p1 = await raw(), p2 = await raw();
    assert.equal(code(p1.body), code(p2.body));
    const r = await raw({ method: "POST", p: "/pair/new", ...form({ token: tokenOf(p2.body) }) });
    assert.equal(r.status, 303);
    assert.notEqual(code((await raw()).body), code(p1.body));
    assert.equal((await raw({ method: "POST", p: "/pair/new", ...form({ token: "forged" }) })).status, 403);
  } finally { await x.close(); }
});

test("#173: two phones back to back: the open page gets a fresh code after each pairing and shows who paired", async () => {
  const x = await rig();
  try {
    const code = (h) => /id="code">([^<]+)</.exec(h)[1].replace("-", "");
    const gen = (h) => Number(/data-gen="(\d+)"/.exec(h)[1]);
    const state = async () => JSON.parse((await raw({ p: "/pair/state", headers: { "Sec-Fetch-Site": "same-origin" } })).body);
    const p1 = await raw();
    assert.match(p1.headers["content-security-policy"], /connect-src 'self'/);
    assert.equal((await state()).gen, gen(p1.body));
    assert.ok(x.relay.claim(code(p1.body), "Jo's iPhone").ok);
    // the open page's poll sees gen change, reloads, and gets a new code (the old one is spent)
    await until(async () => (await state()).gen !== gen(p1.body), 3000, "gen change");
    const p2 = await raw();
    assert.notEqual(code(p2.body), code(p1.body));
    assert.match(p2.body, /Jo&#39;s iPhone paired ✓/);
    assert.equal(x.relay.claim(code(p1.body), "Again").ok, false, "a used code stays dead");
    assert.ok(x.relay.claim(code(p2.body), "Studio iPad").ok);
    await until(async () => (await state()).gen !== gen(p2.body), 3000, "gen change 2");
    const p3 = await raw();
    assert.match(p3.body, /Studio iPad paired ✓/);
    assert.deepEqual((await state()).paired, ["Jo's iPhone", "Studio iPad"]);
    await until(() => x.r.status().phones === 2, 3000, "2 phones");
    assert.equal(x.r.status().relay, "connected");
    assert.equal((await raw({ p: "/pair/state", headers: { Origin: "https://evil.example" } })).status, 403);
  } finally { await x.close(); }
});

test("hardening: a refused signup (429 / 503) shows on the Phone row and /pair, and is not retried until retry_after", async () => {
  const relay = await startFakeRelay({ port: RELAY_PORT });
  const cloudDir = fs.mkdtempSync(path.join(os.tmpdir(), "crate-cloud-"));
  const statuses = [];
  const d = await startFakeDevice({
    port: DEVICE_PORT, fake: { songTime: 64 }, log: () => {},
    relay: { relayUrl: relay.url, cloudDir, onRelay: (s) => statuses.push(s.relay), relayOpts: { backoffMinMs: 50, backoffMaxMs: 300, pingMs: 200, macName: "Studio Mac" } },
  });
  const r = d.dev.relay;
  const signups = () => relay.log.filter((l) => l === "POST /v1/macs").length;
  try {
    relay.ctl.refuseSignup = { status: 503, code: "RELAY_PAUSED", retry_after: 3600 };
    const page = await raw();
    assert.equal(page.status, 503);
    assert.match(page.body, /The shared relay is paused/);
    assert.match(page.body, /in about 60 minutes/);
    assert.equal(r.status().relay, "paused");
    assert.ok(r.status().retry_at > Date.now() + 3500e3);
    assert.equal(d.dev.status().phone.relay, "paused");
    // reloads answer from memory: no second POST, no crash loop
    for (let k = 0; k < 5; k++) assert.equal((await raw()).status, 503);
    await assert.rejects(r.ensureMac(), { code: "RELAY_PAUSED" });
    assert.equal(signups(), 1);
    assert.equal(fs.existsSync(path.join(cloudDir, "cloud.json")), false);
    assert.equal(statuses.at(-1), "paused");
  } finally { await d.stop(); }
  // a restarted device with a short 429: blocked, then asked again after retry_after, and registered
  relay.ctl.refuseSignup = { status: 429, code: "RATE_LIMITED", retry_after: 1 };
  const d2 = await startFakeDevice({
    port: DEVICE_PORT, fake: { songTime: 64 }, log: () => {},
    relay: { relayUrl: relay.url, cloudDir, onRelay: (s) => statuses.push(s.relay), relayOpts: { backoffMinMs: 50, backoffMaxMs: 300, pingMs: 200, macName: "Studio Mac" } },
  });
  try {
    const r2 = d2.dev.relay;
    const before = signups();
    await assert.rejects(r2.ensureMac(), { code: "RATE_LIMITED", status: 429 });
    assert.equal(r2.status().relay, "limited");
    assert.match((await raw()).body, /The shared relay is busy/);
    assert.equal(signups(), before + 1);
    relay.ctl.refuseSignup = null;
    await until(() => r2.status().relay === "unpaired", 3000, "block to lapse");
    await r2.ensureMac();
    assert.equal(signups(), before + 2);
    await until(() => r2.status().connected, 5000, "socket");
  } finally { await d2.stop(); await relay.close(); }
});

test("hardening: refusal copy is plain words", () => {
  assert.equal(relayRefusalText({ code: "RELAY_PAUSED", retryAfter: 120 }), "The shared relay is paused by the person who runs it. Try again in about 2 minutes.");
  assert.equal(relayRefusalText({ code: "RATE_LIMITED", retryAfter: 7200 }), "The shared relay is busy: too many new Macs right now. Try again in about 2 hours.");
  assert.equal(relayRefusalText({ code: "RATE_LIMITED" }), "The shared relay is busy: too many new Macs right now. Try again in about 60 minutes.");
  assert.equal(relayRefusalText({ code: "UNAUTHORIZED" }), null);
});
