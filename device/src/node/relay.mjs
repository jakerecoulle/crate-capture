// The device's link to the phone relay (contracts/relay-v1.md, relay.md §2–3). Node built-ins only: fetch,
// WebSocket (Node 22) and node:crypto.
//
//   createRelay({relayUrl, dir, ingest, incomingDir, ...}) -> {
//     start(), stop(), status(), pairing(), phones(), revoke(phone_id), reset(), onIngestState(e) }
//
// cloud.json (dir/cloud.json, mode 0600): {relay_url, mac_id, mac_secret, k_e2e, mac_name}. It is made on the
// first pairing (POST /v1/macs); it is only valid for the relay_url it was made with.
// Socket: hello -> welcome -> drops. "ping" every 30 s; reconnect with backoff up to 60 s; a second device for
// the same Mac gets ALREADY_CONNECTED (4009) and retries at the slow rate.
// A drop: meta and every chunk are AES-256-GCM checked (contract "Encryption") while they are written to a .part,
// then the file goes through ingest(source "phone") and the result is acked. Network failures send no ack: the
// relay redelivers. A drop already final in the ledger acks "duplicate" with the same track and bar.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { errorBody, FINAL_ERRORS } from "./errors.mjs";

export const CHUNK = 1024 * 1024;
export const MAX_DROP_BYTES = 100 * 1024 * 1024;
export const PAIR_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const B64U = /^[A-Za-z0-9_-]+$/;
const DROP_ID = /^[0-9A-Za-z][0-9A-Za-z-]{7,63}$/;
const MAX_PAIR_URL = 213;
const PHONE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export class RelayCryptoError extends Error {
  constructor(message) { super(message); this.code = "BAD_AUDIO"; }
}
export class RelayHttpError extends Error {
  constructor(status, code, message, retryAfter = null) {
    super(`relay HTTP ${status}${code ? ` ${code}` : ""}${message ? `: ${message}` : ""}`);
    this.status = status; this.code = code; this.retryAfter = retryAfter;
  }
}

// Hardening (contracts/relay-v1.md): a shared relay may refuse a new Mac for a while (429 RATE_LIMITED, 503
// RELAY_PAUSED). The device then waits retry_after (default 1 h, at most 1 day) before asking again.
export const SIGNUP_WAIT_DEFAULT_S = 3600;
export const SIGNUP_WAIT_MAX_S = 86400;
/** Plain words for a relay refusal, for the /pair page. */
export function relayRefusalText(e) {
  const mins = Math.max(1, Math.ceil((e?.retryAfter ?? SIGNUP_WAIT_DEFAULT_S) / 60));
  const later = mins >= 90 ? `in about ${Math.round(mins / 60)} hours` : `in about ${mins} minute${mins === 1 ? "" : "s"}`;
  if (e?.code === "RELAY_PAUSED") return `The shared relay is paused by the person who runs it. Try again ${later}.`;
  if (e?.code === "RATE_LIMITED" || e?.code === "DAILY_LIMIT") return `The shared relay is busy: too many new Macs right now. Try again ${later}.`;
  return null;
}

export const b64u = (b) => Buffer.from(b).toString("base64url");
export function unb64u(s, len) {
  if (typeof s !== "string" || !B64U.test(s)) throw new RelayCryptoError("not base64url");
  const b = Buffer.from(s, "base64url");
  if (len !== undefined && b.length !== len) throw new RelayCryptoError(`expected ${len} bytes, got ${b.length}`);
  return b;
}

function gcmOpen(key, iv, aad, sealed) {
  if (sealed.length < 16) throw new RelayCryptoError("ciphertext shorter than the tag");
  const d = crypto.createDecipheriv("aes-256-gcm", key, iv);
  d.setAAD(Buffer.from(aad, "utf8"));
  d.setAuthTag(sealed.subarray(sealed.length - 16));
  try { return Buffer.concat([d.update(sealed.subarray(0, sealed.length - 16)), d.final()]); }
  catch { throw new RelayCryptoError(`authentication failed (${aad})`); }
}

/** X-Meta = base64url(iv12 ‖ ciphertext ‖ tag), aad "<drop_id>:meta" -> {title, mime, created_at, bytes, n, nonce_prefix}. */
export function decryptMeta(key, dropId, xMeta) {
  const raw = unb64u(xMeta);
  if (raw.length < 12 + 16 + 2) throw new RelayCryptoError("meta too short");
  const pt = gcmOpen(key, raw.subarray(0, 12), `${dropId}:meta`, raw.subarray(12));
  let m;
  try { m = JSON.parse(pt.toString("utf8")); } catch { throw new RelayCryptoError("meta is not JSON"); }
  if (!m || !Number.isInteger(m.n) || m.n < 1 || !Number.isInteger(m.bytes) || m.bytes < 1) throw new RelayCryptoError("meta n/bytes missing");
  unb64u(m.nonce_prefix, 8);
  return m;
}

export function chunkIv(prefix, i) {
  const iv = Buffer.alloc(12);
  prefix.copy(iv, 0, 0, 8);
  iv.writeUInt32BE(i, 8);
  return iv;
}

/** Chunk i of n: iv = nonce_prefix ‖ uint32_be(i), aad "<drop_id>:<i>:<n>", body = ciphertext ‖ tag. */
export function decryptChunk(key, dropId, prefix, i, n, body) {
  if (body.length > CHUNK + 16) throw new RelayCryptoError(`chunk ${i} is too big`);
  const pt = gcmOpen(key, chunkIv(prefix, i), `${dropId}:${i}:${n}`, body);
  if (i < n - 1 ? pt.length !== CHUNK : pt.length < 1 || pt.length > CHUNK) throw new RelayCryptoError(`chunk ${i} has ${pt.length} bytes`);
  return pt;
}

/** "K7Q4MZ" / "k7q-4mz" -> "K7Q4MZ" (as sent and put in the QR); display adds the dash. */
export const normCode = (c) => String(c ?? "").toUpperCase().replace(/[^0-9A-Z]/g, "");
export const showCode = (c) => { const s = normCode(c); return s.length === 6 ? `${s.slice(0, 3)}-${s.slice(3)}` : s; };

export function pairUrl(relayUrl, code, k, macName) {
  return `${String(relayUrl).replace(/\/+$/, "")}/p#c=${normCode(code)}&k=${k}&m=${encodeURIComponent(macName)}`;
}

/** The Mac's name as Finder shows it ("Studio Mac"), at most 40 characters. */
export function defaultMacName() {
  let n = "";
  if (process.platform === "darwin") {
    try { n = execFileSync("/usr/sbin/scutil", ["--get", "ComputerName"], { encoding: "utf8", timeout: 2000 }).trim(); } catch { /* fall back */ }
  }
  if (!n) n = os.hostname().replace(/\.local$/i, "").replace(/-/g, " ").trim();
  return Array.from(n || "My Mac").slice(0, 40).join("");
}

const MIME_EXT = [[/wav|wave/, "wav"], [/mp4|m4a|aac/, "m4a"], [/caf/, "caf"], [/webm/, "webm"], [/mpeg|mp3/, "mp3"], [/aiff/, "aiff"], [/ogg/, "ogg"]];
export const extOf = (mime) => (MIME_EXT.find(([re]) => re.test(String(mime ?? "").toLowerCase())) ?? [null, "bin"])[1];

function toMs(v) {
  if (Number.isFinite(v)) return v;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

// Leader ruling 1 (contracts/relay-v1.md): a retryable failure keeps the audio on the relay for a phone Retry.
// WARP_STUCK is not a failure (ruling 8): the clip is in Live.
export const RETRYABLE = new Set(["LIVE_BUSY", "LIVE_ERROR", "CLIP_CREATE_FAILED", "DISK", "TRACKS_CHANGED", "RECORDING_TOO_LONG"]);
export const WARP_STUCK_MESSAGE = "Placed, but Live warped it. Turn Warp off on the clip.";

/** ingest body -> ack result (contract: placed | duplicate | waiting | failed with retryable). Ruling 9: no names,
 *  only track_number and bar (the track name is the drop's title). */
export function ackResult(body, { redelivery = false } = {}) {
  const where = (b) => ({ track_number: b.track_number, bar: b.bar });
  if (body?.state === "placed" || body?.state === "duplicate") {
    return { status: redelivery ? "duplicate" : body.state, ...where(body) };
  }
  if (body?.code === "WARP_STUCK") {
    return { status: redelivery ? "duplicate" : "placed", ...where(body), code: "WARP_STUCK", message: WARP_STUCK_MESSAGE };
  }
  if (body?.state === "waiting") return { status: "waiting" };
  const code = body?.code ?? "LIVE_ERROR";
  return { status: "failed", code, message: body?.message ?? "Live refused the insert", retryable: RETRYABLE.has(code) };
}

export function readCloud(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, "cloud.json"), "utf8")); } catch { return null; }
}
export function writeCloud(dir, c) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const p = path.join(dir, "cloud.json"), tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(c, null, 1) + "\n", { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, p);
}

export function createRelay({
  relayUrl, dir, ingest, incomingDir, log = () => {}, deviceVersion = "2", macName = defaultMacName(),
  fetchImpl = globalThis.fetch, WebSocketImpl = globalThis.WebSocket, pingMs = 30000, backoffMinMs = 1000,
  backoffMaxMs = 60000, httpTimeoutMs = 15000, chunkRetries = 3, onStatus = () => {}, onPaired = () => {}, random = Math.random,
}) {
  const base = relayUrl ? String(relayUrl).replace(/\/+$/, "") : null;
  let cloud = null;
  const loadCloud = () => {
    const c = readCloud(dir);
    cloud = c && c.relay_url === base && c.mac_id && c.mac_secret && c.k_e2e ? c : null;
  };
  if (base) loadCloud();
  const st = { connected: false, conflict: false, phones: null, lastError: null, blocked: null };  // blocked: {code, status, until, message}
  let blockedTimer = null;
  let ws = null, stopped = true, attempt = 0, retryTimer = null, pingTimer = null, lastSeen = 0, lastStatus = "";
  const processing = new Map();
  const waitingIds = new Set();
  const unsent = new Map();   // drop_id -> ack result made while the socket was down; sent after the next welcome

  function status() {
    const blocked = !cloud && st.blocked && st.blocked.until > Date.now() ? st.blocked : null;
    const relay = !base ? "not_set_up"
      : !WebSocketImpl ? "unsupported"
      : blocked ? (blocked.code === "RELAY_PAUSED" ? "paused" : "limited")
      : !cloud ? "unpaired"
      : st.conflict ? "in_use"
      : !st.connected ? "offline"
      : st.phones === 0 ? "unpaired" : "connected";
    return { relay, phones: st.phones, connected: st.connected, registered: !!cloud, relay_url: base, mac_id: cloud?.mac_id ?? null,
      ...(blocked ? { retry_at: blocked.until } : {}) };
  }
  const emit = () => { const s = status(); const k = JSON.stringify(s); if (k !== lastStatus) { lastStatus = k; onStatus(s); } };

  async function api(method, p, { body, auth = true, raw = false } = {}) {
    if (!base) throw new RelayHttpError(0, "NOT_SET_UP", "no relay_url");
    const headers = {};
    if (auth) headers.Authorization = `Bearer ${cloud?.mac_secret}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetchImpl(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(httpTimeoutMs) });
    if (res.status === 204) return null;
    const isJson = /json/.test(res.headers.get("content-type") ?? "");
    if (!res.ok) {
      const e = isJson ? await res.json().catch(() => ({})) : {};
      const ra = Number(e.retry_after ?? res.headers.get("retry-after"));
      throw new RelayHttpError(res.status, e.code, e.message, Number.isFinite(ra) && ra > 0 ? ra : null);
    }
    return raw || !isJson ? Buffer.from(await res.arrayBuffer()) : res.json();
  }

  // Single flight (#170): two /pair loads at once must not register two Macs.
  let registering = null;
  function ensureMac() {
    if (cloud) return Promise.resolve(cloud);
    if (!base) return Promise.reject(new RelayHttpError(0, "NOT_SET_UP", "no relay_url"));
    const b = st.blocked;
    if (b && b.until > Date.now()) {
      // Refused a moment ago: answer from memory, don't ask the relay again until retry_after has passed.
      return Promise.reject(new RelayHttpError(b.status, b.code, b.message, Math.ceil((b.until - Date.now()) / 1000)));
    }
    registering ??= register().finally(() => { registering = null; });
    return registering;
  }
  function block(e) {
    const secs = Math.min(SIGNUP_WAIT_MAX_S, e.retryAfter ?? SIGNUP_WAIT_DEFAULT_S);
    st.blocked = { code: e.code, status: e.status, message: e.message, until: Date.now() + secs * 1000 };
    log("WARN", `relay: the relay refused a new Mac (${e.code}); asking again in ${secs} s`);
    clearTimeout(blockedTimer);
    blockedTimer = setTimeout(() => { blockedTimer = null; emit(); }, secs * 1000 + 50);   // the Phone row goes back to "tap Pair"
    blockedTimer.unref?.();
    emit();
  }
  async function register() {
    let r;
    try { r = await api("POST", "/v1/macs", { body: { name: macName }, auth: false }); }
    catch (e) {
      if (e instanceof RelayHttpError && (e.status === 429 || e.status === 503)) block(e);
      throw e;
    }
    st.blocked = null;
    if (!r?.mac_id || !r?.mac_secret) throw new RelayHttpError(500, "BAD_RESPONSE", "POST /v1/macs gave no mac_id/mac_secret");
    cloud = { relay_url: base, mac_id: r.mac_id, mac_secret: r.mac_secret, k_e2e: b64u(crypto.randomBytes(32)), mac_name: macName };
    writeCloud(dir, cloud);
    log("INFO", `relay: registered this Mac (${cloud.mac_id})`);
    st.phones = 0;
    emit();
    if (!stopped) connect();
    return cloud;
  }

  // ---- socket ----
  function scheduleReconnect() {
    if (stopped || !cloud || retryTimer) return;
    // a 4009 uses the same backoff, so a crashed device's stale socket is retaken soon (review C1)
    const d = Math.min(backoffMaxMs, backoffMinMs * 2 ** attempt) * (0.8 + 0.4 * random());
    attempt++;
    retryTimer = setTimeout(() => { retryTimer = null; connect(); }, Math.min(backoffMaxMs, d));
    retryTimer.unref?.();
  }
  function closed(sock, why) {
    if (sock !== ws) return;
    ws = null;
    clearInterval(pingTimer); pingTimer = null;
    if (st.connected) log("WARN", `relay: socket closed (${why})`);
    st.connected = false;
    emit();
    scheduleReconnect();
  }
  function connect() {
    if (stopped || !cloud || ws || !WebSocketImpl) return;
    // Only ever the identity cloud.json holds (#170): if the file changed under us, follow the file.
    const disk = readCloud(dir);
    if (!disk || disk.mac_id !== cloud.mac_id || disk.mac_secret !== cloud.mac_secret) {
      log("WARN", "relay: cloud.json differs from memory; using cloud.json");
      loadCloud();
      emit();
      if (!cloud) return;
    }
    const url = `${base.replace(/^http/, "ws")}/v1/macs/${encodeURIComponent(cloud.mac_id)}/socket`;
    let sock;
    try { sock = new WebSocketImpl(url, { headers: { Authorization: `Bearer ${cloud.mac_secret}` } }); }
    catch (e) { log("WARN", `relay: connect failed: ${e.message}`); return scheduleReconnect(); }
    ws = sock;
    sock.onopen = () => {
      lastSeen = Date.now();
      send({ t: "hello", device_version: deviceVersion });
      pingTimer = setInterval(() => {
        if (Date.now() - lastSeen > pingMs * 2.5) { try { sock.close(4000, "no pong"); } catch { /* gone */ } return closed(sock, "no pong"); }
        try { sock.send("ping"); } catch { /* close follows */ }
      }, pingMs);
      pingTimer.unref?.();
    };
    sock.onmessage = (ev) => {
      lastSeen = Date.now();
      const text = typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString("utf8");
      if (text === "pong") return;
      let m;
      try { m = JSON.parse(text); } catch { return log("WARN", `relay: bad frame ${text.slice(0, 80)}`); }
      onMessage(m);
    };
    sock.onerror = () => { /* close follows */ };
    sock.onclose = (ev) => {
      if (ev?.code === 4009) st.conflict = true;
      closed(sock, `code ${ev?.code ?? "?"}`);
    };
  }
  function send(obj) {
    if (!ws || ws.readyState !== 1) return false;
    try { ws.send(JSON.stringify(obj)); return true; } catch { return false; }
  }
  function onMessage(m) {
    switch (m?.t) {
      case "welcome":
        attempt = 0; st.conflict = false; st.connected = true; st.lastError = null;
        log("INFO", `relay: connected as ${m.mac_name ?? cloud?.mac_name}`);
        emit();
        for (const [id, result] of [...unsent]) { unsent.delete(id); ack(id, result); }
        phones().catch((e) => log("WARN", `relay: phones: ${e.message}`));
        return;
      case "error":
        if (m.code === "ALREADY_CONNECTED") { st.conflict = true; log("WARN", "relay: another Crate Capture holds the link (ALREADY_CONNECTED)"); emit(); }
        else log("WARN", `relay: error ${m.code} ${m.message ?? ""}`);
        return;
      case "drop": return onDrop(m);
      case "phone_paired":
        log("INFO", `relay: phone paired (${String(m.phone_id ?? "?").slice(0, 32)})`);
        st.phones = (st.phones ?? 0) + 1;
        // the code is single use (#173): the next /pair view needs a new one; open pages see gen change and redraw
        lastPairing = null; pairGen++;
        recentPaired.push({ name: String(m.phone_name ?? "Phone"), at: Date.now() });
        while (recentPaired.length > 10) recentPaired.shift();
        emit();
        onPaired(String(m.phone_name ?? "Phone"));
        phones().catch(() => {});
        return;
      default: log("DEBUG", `relay: ignored ${m?.t}`);
    }
  }
  function ack(id, result) {
    if (!send({ t: "ack", drop_id: id, result })) {
      // A held (waiting) drop is not redelivered, so its final ack must not be lost; others are kept too (cheap).
      unsent.set(id, result);
      if (unsent.size > 500) unsent.delete(unsent.keys().next().value);
      log("WARN", `relay: ack ${id} ${result.status} held until the socket is back`);
    } else log("INFO", `relay: ack ${id} ${result.status}${result.code ? ` ${result.code}` : ""}`);
  }

  // ---- drops ----
  function onDrop(m) {
    const id = m.drop_id;
    if (typeof id !== "string" || !DROP_ID.test(id)) return log("WARN", `relay: drop with a bad id ${String(id).slice(0, 80)}`);
    if (processing.has(id)) return;
    const prior = ingest.get(id);
    if (prior) {
      const b = prior.body;
      if (b.state === "placed" || b.state === "duplicate") return ack(id, ackResult(b, { redelivery: true }));
      if (b.state === "waiting") { waitingIds.add(id); return ack(id, { status: "waiting" }); }
      if (prior.http === 202) return;                       // in flight from elsewhere
      if (b.code && FINAL_ERRORS.has(b.code)) return ack(id, ackResult(b, { redelivery: true }));
    }
    const p = processDrop(m).catch((e) => log("ERROR", `relay: drop ${id}: ${e?.stack ?? e}`)).finally(() => processing.delete(id));
    processing.set(id, p);
  }

  async function getChunk(id, i) {
    for (let k = 0; ; k++) {
      try { return await api("GET", `/v1/drops/${encodeURIComponent(id)}/chunks/${i}`, { raw: true }); }
      catch (e) {
        if (e instanceof RelayHttpError && (e.status === 404 || e.status === 401 || e.status === 410)) throw e;
        if (k >= chunkRetries) throw e;
        await new Promise((r) => setTimeout(r, 300 * 2 ** k));
      }
    }
  }

  async function processDrop(m) {
    const id = m.drop_id;
    const fail = (code, message) => ack(id, { status: "failed", code, message: message ?? errorBody(id, code).body.message, retryable: RETRYABLE.has(code) });
    const key = unb64u(cloud.k_e2e, 32);
    let meta;
    try { meta = decryptMeta(key, id, m.meta); }
    catch (e) { log("WARN", `relay: drop ${id}: ${e.message}`); return fail("BAD_AUDIO"); }
    const n = meta.n;
    if ((m.n !== undefined && m.n !== n) || n !== Math.ceil(meta.bytes / CHUNK)) { log("WARN", `relay: drop ${id}: n ${m.n}/${n} vs ${meta.bytes} bytes`); return fail("BAD_AUDIO"); }
    if (meta.bytes > MAX_DROP_BYTES) return fail("TOO_LARGE", "The audio is over 100 MB.");
    const prefix = unb64u(meta.nonce_prefix, 8);
    await fsp.mkdir(incomingDir, { recursive: true });
    const part = path.join(incomingDir, `${id}.phone.part`);
    const file = path.join(incomingDir, `${id}.phone.${extOf(meta.mime)}`);
    const fh = await fsp.open(part, "w", 0o600);
    let total = 0;
    try {
      for (let i = 0; i < n; i++) {
        const body = await getChunk(id, i);
        const pt = decryptChunk(key, id, prefix, i, n, body);
        await fh.write(pt);
        total += pt.length;
      }
    } catch (e) {
      await fh.close().catch(() => {});
      await fsp.rm(part, { force: true });
      if (e instanceof RelayCryptoError) { log("WARN", `relay: drop ${id}: ${e.message}`); return fail("BAD_AUDIO"); }
      log("WARN", `relay: drop ${id}: chunks not fetched (${e.message}); waiting for redelivery`);
      return;
    }
    await fh.close();
    if (total !== meta.bytes) { await fsp.rm(part, { force: true }); log("WARN", `relay: drop ${id}: ${total} bytes, meta says ${meta.bytes}`); return fail("BAD_AUDIO"); }
    await fsp.rename(part, file);
    let r;
    try {
      r = await ingest.ingest({
        drop_id: id, source: "phone", title: String(meta.title ?? "") || "Phone recording",
        created_at: toMs(meta.created_at) ?? toMs(m.created_at) ?? Date.now(), file, pos_policy: "insert_marker",
      });
    } finally { await fsp.rm(file, { force: true }).catch(() => {}); }
    if (r.body?.state === "waiting") waitingIds.add(id);
    ack(id, ackResult(r.body));
  }

  // ---- pairing and phones (the /pair page) ----
  // The code shown stays valid across reloads and other tabs; only "New code" (or expiry) mints another (review D4).
  let lastPairing = null, minting = null, pairGen = 0;
  const recentPaired = [];
  async function pairing({ fresh = false } = {}) {
    await ensureMac();
    if (!fresh && lastPairing && lastPairing.mac_id === cloud.mac_id && lastPairing.expires_at - Date.now() > 60000) return lastPairing;
    if (minting) return minting;            // two tabs at once share one code
    minting = mint().finally(() => { minting = null; });
    return minting;
  }
  async function mint() {
    const r = await api("POST", `/v1/macs/${encodeURIComponent(cloud.mac_id)}/pairing`);
    const code = normCode(r?.code);
    if (code.length !== 6 || [...code].some((c) => !PAIR_ALPHABET.includes(c))) throw new RelayHttpError(500, "BAD_RESPONSE", "bad pairing code");
    const expires = toMs(r.expires_at) ?? Date.now() + 10 * 60 * 1000;
    // The QR holds at most 213 bytes (version 10-M): shorten a long (or emoji-heavy) Mac name to fit.
    let name = Array.from(cloud.mac_name ?? "");
    while (name.length > 1 && Buffer.byteLength(pairUrl(base, code, cloud.k_e2e, name.join(""))) > MAX_PAIR_URL) name = name.slice(0, -1);
    pairGen++;
    lastPairing = { gen: pairGen, code, display: showCode(code), expires_at: expires, url: pairUrl(base, code, cloud.k_e2e, name.join("")), mac_id: cloud.mac_id };
    return lastPairing;
  }
  async function phones() {
    if (!cloud) return [];
    const r = await api("GET", `/v1/macs/${encodeURIComponent(cloud.mac_id)}/phones`);
    const list = Array.isArray(r?.phones) ? r.phones : [];
    st.phones = list.length;
    emit();
    return list;
  }
  async function revoke(phoneId) {
    if (!cloud || typeof phoneId !== "string" || !PHONE_ID.test(phoneId)) throw new RelayHttpError(400, "BAD_REQUEST", "bad phone_id");
    await api("DELETE", `/v1/macs/${encodeURIComponent(cloud.mac_id)}/phones/${encodeURIComponent(phoneId)}`);
    log("INFO", `relay: revoked phone ${phoneId}`);
    return phones();
  }
  async function reset() {
    if (cloud) {
      try { await api("DELETE", `/v1/macs/${encodeURIComponent(cloud.mac_id)}`); }
      catch (e) { if (!(e instanceof RelayHttpError && (e.status === 401 || e.status === 404))) throw e; }
    }
    const sock = ws;
    if (sock) { closed(sock, "reset"); try { sock.close(1000, "reset"); } catch { /* gone */ } }
    clearTimeout(retryTimer); retryTimer = null;
    fs.rmSync(path.join(dir, "cloud.json"), { force: true });
    cloud = null; lastPairing = null; st.phones = null; st.conflict = false; attempt = 0;
    log("INFO", "relay: cloud link reset");
    emit();
    return ensureMac();   // a new mac_id, mac_secret and k_e2e
  }

  return {
    status,
    start() { stopped = false; emit(); connect(); },
    stop() {
      stopped = true;
      clearTimeout(retryTimer); retryTimer = null;
      clearTimeout(blockedTimer); blockedTimer = null;
      const sock = ws;
      if (sock) { closed(sock, "stop"); try { sock.close(1000, "bye"); } catch { /* gone */ } }
    },
    pairing, phones, revoke, reset, ensureMac,
    // what an open /pair page polls: gen changes when its code is used up or replaced; names paired in the last 2 min
    pairState: () => ({ gen: pairGen, paired: recentPaired.filter((p) => Date.now() - p.at < 120000).map((p) => p.name) }),
    // ingest's onState: a held ("waiting") phone drop that Drop in finished gets its final ack
    onIngestState(e) {
      if (e?.state === "done" && waitingIds.has(e.id) && e.body?.state !== "waiting") { waitingIds.delete(e.id); ack(e.id, ackResult(e.body)); }
    },
    idle: () => Promise.all([...processing.values()]),
    get macName() { return cloud?.mac_name ?? macName; },
  };
}
