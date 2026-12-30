// A fake relay (contracts/relay-v1.md): the Worker's mac-side HTTP API and the Durable Object's WebSocket, in one
// node:http server with a tiny RFC 6455 server (text, ping/pong, close). Tests only; port 47906.
//   const r = await startFakeRelay({port}); r.url; r.addDrop({drop_id, meta, chunks}); r.acks; r.dropSockets(); r.close()
// Tokens are made at run time (never committed). Phone-side encryption lives in phone_crypto.mjs.
import crypto from "node:crypto";
import http from "node:http";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const rand = (n = 32) => crypto.randomBytes(n).toString("base64url");

function frame(opcode, payload) {
  const len = payload.length;
  const head = len < 126 ? Buffer.from([0x80 | opcode, len])
    : len < 65536 ? Buffer.from([0x80 | opcode, 126, len >> 8, len & 255])
    : (() => { const b = Buffer.alloc(10); b[0] = 0x80 | opcode; b[1] = 127; b.writeBigUInt64BE(BigInt(len), 2); return b; })();
  return Buffer.concat([head, payload]);
}

class ServerSocket {
  constructor(sock, onText, onClose) {
    this.sock = sock; this.buf = Buffer.alloc(0); this.open = true; this.onText = onText; this.onClose = onClose;
    sock.on("data", (d) => { this.buf = Buffer.concat([this.buf, d]); this.parse(); });
    sock.on("close", () => this.gone());
    sock.on("error", () => this.gone());
  }
  gone() { if (this.open) { this.open = false; this.onClose(this); } }
  parse() {
    for (;;) {
      const b = this.buf;
      if (b.length < 2) return;
      const op = b[0] & 15, masked = b[1] & 0x80;
      let len = b[1] & 127, at = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); at = 4; }
      else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); at = 10; }
      const mk = masked ? b.subarray(at, at + 4) : null;
      if (masked) at += 4;
      if (b.length < at + len) return;
      const p = Buffer.from(b.subarray(at, at + len));
      if (mk) for (let i = 0; i < p.length; i++) p[i] ^= mk[i & 3];
      this.buf = b.subarray(at + len);
      if (op === 1) this.onText(this, p.toString("utf8"));
      else if (op === 8) { this.close(p.length >= 2 ? p.readUInt16BE(0) : 1000); }
      else if (op === 9) this.raw(10, p);
    }
  }
  raw(op, p) { if (this.open) try { this.sock.write(frame(op, p)); } catch { /* gone */ } }
  send(text) { this.raw(1, Buffer.from(typeof text === "string" ? text : JSON.stringify(text))); }
  close(code = 1000) {
    if (!this.open) return;
    const p = Buffer.alloc(2); p.writeUInt16BE(code);
    this.raw(8, p);
    this.sock.end();
    this.gone();
  }
  kill() { this.sock.destroy(); this.gone(); }
}

export async function startFakeRelay({ port = 47906, answerPings = true } = {}) {
  const macs = new Map();   // mac_id -> {secret, name, phones: Map, socket, pairing}
  const drops = new Map();  // drop_id -> {mac_id, meta, chunks: Buffer[], n, state, result}
  const acks = [];
  const log = [];
  const hello = [];
  let ackWaiters = [];
  const ctl = { refuseSignup: null };   // {status, code, retry_after?}: POST /v1/macs answers that (hardening tests)

  const auth = (req, macId) => {
    const m = macs.get(macId);
    return m && req.headers.authorization === `Bearer ${m.secret}` ? m : null;
  };
  const json = (res, code, body) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(body === undefined ? "" : JSON.stringify(body)); };
  const dropMsg = (id) => { const d = drops.get(id); return { t: "drop", drop_id: id, n: d.n, bytes: d.chunks.reduce((s, c) => s + c.length, 0), meta: d.meta, created_at: d.created_at }; };
  const pending = (macId) => [...drops.entries()].filter(([, d]) => d.mac_id === macId && (d.state === "uploaded" || d.state === "delivering" || d.state === "waiting")).map(([id]) => id);

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://x");
    const parts = u.pathname.split("/").filter(Boolean);
    log.push(`${req.method} ${u.pathname}`);
    let body = "";
    for await (const c of req) body += c;
    if (req.method === "POST" && u.pathname === "/v1/macs") {
      if (ctl.refuseSignup) { const x = ctl.refuseSignup; return json(res, x.status, { code: x.code, message: "refused", ...(x.retry_after ? { retry_after: x.retry_after } : {}) }); }
      const { name } = JSON.parse(body || "{}");
      const id = rand(16);
      macs.set(id, { secret: rand(32), name, phones: new Map(), socket: null, pairing: null });
      return json(res, 201, { mac_id: id, mac_secret: macs.get(id).secret });
    }
    if (parts[0] === "v1" && parts[1] === "macs" && parts[2]) {
      const m = auth(req, parts[2]);
      if (!m) return json(res, 401, { code: "UNAUTHORIZED", message: "bad token" });
      if (req.method === "POST" && parts[3] === "pairing") {
        let code = "";
        for (let i = 0; i < 6; i++) code += "23456789ABCDEFGHJKMNPQRSTUVWXYZ"[crypto.randomInt(31)];
        m.pairing = { code, expires_at: new Date(Date.now() + 600000).toISOString() };
        return json(res, 201, m.pairing);
      }
      if (req.method === "GET" && parts[3] === "phones") {
        return json(res, 200, { phones: [...m.phones.values()] });
      }
      if (req.method === "DELETE" && parts[3] === "phones" && parts[4]) {
        if (!m.phones.delete(parts[4])) return json(res, 404, { code: "NOT_FOUND" });
        return json(res, 204);
      }
      if (req.method === "DELETE" && parts.length === 3) {
        m.socket?.close(1000);
        macs.delete(parts[2]);
        return json(res, 204);
      }
    }
    if (parts[0] === "v1" && parts[1] === "drops" && parts[3] === "chunks" && req.method === "GET") {
      const d = drops.get(parts[2]);
      if (!d) return json(res, 404, { code: "NOT_FOUND" });
      if (!auth(req, d.mac_id)) return json(res, 401, { code: "UNAUTHORIZED" });
      const c = d.chunks[Number(parts[4])];
      if (!c) return json(res, 404, { code: "NOT_FOUND" });
      if (d.chunkDelayMs) await new Promise((r) => setTimeout(r, d.chunkDelayMs));
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      return res.end(c);
    }
    json(res, 404, { code: "NOT_FOUND" });
  });

  server.on("upgrade", (req, sock) => {
    const parts = new URL(req.url, "http://x").pathname.split("/").filter(Boolean);
    const m = parts[3] === "socket" ? auth(req, parts[2]) : null;
    if (!m) { sock.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n"); return; }
    const accept = crypto.createHash("sha1").update(req.headers["sec-websocket-key"] + GUID).digest("base64");
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const macId = parts[2];
    const ws = new ServerSocket(sock, (s, text) => {
      if (text === "ping") { if (answerPings) s.send("pong"); return; }
      const msg = JSON.parse(text);
      if (msg.t === "hello") {
        if (m.socket && m.socket !== s && m.socket.open) { s.send({ t: "error", code: "ALREADY_CONNECTED" }); s.close(4009); return; }
        m.socket = s;
        hello.push(msg);
        s.send({ t: "welcome", mac_name: m.name });
        // ruling 7: waiting drops are re-sent on connect too (their state stays waiting)
        for (const id of pending(macId)) { if (drops.get(id).state !== "waiting") drops.get(id).state = "delivering"; s.send(dropMsg(id)); }
        return;
      }
      if (msg.t === "ack") {
        acks.push(msg);
        const d = drops.get(msg.drop_id);
        if (d) { d.state = msg.result.status; d.result = msg.result; if (msg.result.status !== "waiting") d.chunks = []; }
        const w = ackWaiters; ackWaiters = [];
        for (const f of w) f();
      }
    }, (s) => { if (m.socket === s) m.socket = null; });
  });

  await new Promise((r, j) => { server.once("error", j); server.listen(port, "127.0.0.1", r); });
  const url = `http://127.0.0.1:${port}`;
  return {
    url, macs, drops, acks, log, hello, ctl,
    mac() { return [...macs.entries()][0]?.[0]; },
    socketOf: (macId) => macs.get(macId)?.socket ?? null,
    connected: (macId) => !!macs.get(macId)?.socket?.open,
    addPhone(macId, name = "Jo's iPhone") {
      const id = rand(16);
      macs.get(macId).phones.set(id, { phone_id: id, phone_name: name, paired_at: new Date().toISOString(), last_used_at: null });
      macs.get(macId).socket?.send({ t: "phone_paired", phone_id: id, phone_name: name });
      return id;
    },
    // POST /v1/pair/claim as the contract has it: single use, the current code only
    claim(code, name) {
      for (const [macId, m] of macs) {
        if (m.pairing && m.pairing.code === code && Date.parse(m.pairing.expires_at) > Date.now()) {
          m.pairing = null;
          return { ok: true, phone_id: this.addPhone(macId, name) };
        }
      }
      return { ok: false, code: "PAIR_CODE" };
    },
    // a complete upload: stored, then pushed if the Mac is online
    addDrop(macId, { drop_id, meta, chunks, created_at = new Date().toISOString(), chunkDelayMs = 0 }) {
      drops.set(drop_id, { mac_id: macId, meta, chunks, n: chunks.length, created_at, state: "uploaded", chunkDelayMs });
      const s = macs.get(macId).socket;
      if (s?.open) { drops.get(drop_id).state = "delivering"; s.send(dropMsg(drop_id)); }
    },
    redeliver(dropId) { const d = drops.get(dropId); d.state = "delivering"; macs.get(d.mac_id).socket?.send(dropMsg(dropId)); },
    async waitAck(pred, ms = 5000) {
      const t0 = Date.now();
      for (;;) {
        const a = acks.find(pred);
        if (a) return a;
        if (Date.now() - t0 > ms) throw new Error(`no matching ack in ${ms} ms; acks: ${JSON.stringify(acks)}`);
        await new Promise((r) => { ackWaiters.push(r); setTimeout(r, 50); });
      }
    },
    dropSockets() { for (const m of macs.values()) m.socket?.kill(); },
    close() { for (const m of macs.values()) m.socket?.kill(); server.closeAllConnections?.(); return new Promise((r) => server.close(() => r())); },
  };
}
