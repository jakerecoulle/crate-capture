// Assurance's own fake service (independent of device/test/node/fake_service.mjs).
// Speaks event.v1 / ack.v1 over real HTTP: GET /v1/events (long-poll), POST /v1/events/{seq}/ack,
// GET /v1/status, GET /v1/health. Sticky lease (spec 3.3 amended: the holder keeps it until silent > silenceMs).
// Every request is appended to `wire` (and optionally a JSONL file) so a Python validator can check it against contracts/.
import http from "node:http";
import fs from "node:fs";
import crypto from "node:crypto";

export class Svc {
  constructor({ silenceMs = 60000, libraryRoot = null, wireFile = null, name = "svc", persistLease = true } = {}) {
    Object.assign(this, { silenceMs, libraryRoot, wireFile, name, persistLease });
    this.events = []; this.seq = 0; this.holder = null; // {instance, seen}
    this.wire = []; this.sockets = new Set(); this.port = 0; this.server = null;
    this.waiters = new Set(); this.rejectAcks = null; // {status, code}
    this.ackHook = null; this.violations = [];
  }
  uuid() { return crypto.randomUUID(); }
  add(type, payload, { stale = false, created_offline = false, omitStale = false, capture_id = this.uuid(), extra = {} } = {}) {
    const ev = { seq: ++this.seq, type, capture_id, created_at: new Date().toISOString(), created_offline, stale, payload, ...extra };
    if (omitStale) delete ev.stale;
    if (type !== "capture.insert") { delete ev.stale; delete ev.created_offline; }
    this.events.push(ev); this._wake(); return ev;
  }
  raw(ev) { this.events.push(ev); this._wake(); return ev; }
  _wake() { for (const w of [...this.waiters]) w(); }
  cursor() { let c = 0; for (const e of this.events) { if (e.type === "capture.insert" && !e.ack) break; c = e.seq; } return c; }
  acksFor(seq) { return this.wire.filter((r) => r.method === "POST" && r.path === `/v1/events/${seq}/ack`); }
  acked(status) { return this.events.filter((e) => e.ack && (!status || e.ack.status === status)); }
  log(r) { this.wire.push(r); if (this.wireFile) fs.appendFileSync(this.wireFile, JSON.stringify({ svc: this.name, ...r }) + "\n"); }
  listen(port = this.port) {
    return new Promise((res) => {
      this.server = http.createServer((q, s) => this.handle(q, s));
      this.server.on("connection", (k) => { this.sockets.add(k); k.on("close", () => this.sockets.delete(k)); });
      this.server.listen(port, "127.0.0.1", () => { this.port = this.server.address().port; res(this); });
    });
  }
  get base() { return `http://127.0.0.1:${this.port}/v1`; }
  // kill -9 style: sockets destroyed with requests in flight. Lease row survives (SQLite) when persistLease.
  async kill() {
    const s = this.server; this.server = null;
    for (const k of this.sockets) k.destroy();
    this._wake();
    await new Promise((r) => s.close(r));
    if (!this.persistLease) this.holder = null;
  }
  async close() { if (this.server) await this.kill(); }
  json(res, code, body) { const t = JSON.stringify(body); res.writeHead(code, { "content-type": "application/json" }); res.end(t); }
  err(res, code, c, message, retryable = false) { this.json(res, code, { schema: "error/1", error: { code: c, message, retryable } }); }
  lease(inst, role) {
    const now = Date.now();
    if (role !== "inserter") return "observer";
    if (!this.holder || this.holder.instance === inst || now - this.holder.seen > this.silenceMs) { this.holder = { instance: inst, seen: now }; return "inserter"; }
    return "observer";
  }
  async handle(req, res) {
    const u = new URL(req.url, "http://x");
    let body = ""; for await (const c of req) body += c;
    const rec = { t: Date.now(), method: req.method, path: u.pathname, query: Object.fromEntries(u.searchParams), headers: { origin: req.headers.origin ?? null, "content-type": req.headers["content-type"] ?? null }, body: body ? (() => { try { return JSON.parse(body); } catch { return { __raw: body }; } })() : null };
    const done = (status, extra) => { rec.status = status; Object.assign(rec, extra); this.log(rec); };
    try {
      if (req.method === "GET" && u.pathname === "/v1/health") { done(200); return this.json(res, 200, { ok: true, library_root: this.libraryRoot ?? undefined }); }
      if (req.method === "GET" && u.pathname === "/v1/status") {
        done(200);
        return this.json(res, 200, { inserter: this.holder ? { instance: this.holder.instance, last_seen_s: (Date.now() - this.holder.seen) / 1000 } : null });
      }
      if (req.method === "GET" && u.pathname === "/v1/events") {
        const q = rec.query; const role = q.role, inst = q.instance, after = Number(q.after ?? 0), to = Number(q.timeout ?? 25);
        if (!["inserter", "observer"].includes(role) || !/^[0-9a-f-]{36}$/.test(inst ?? "") || !Number.isInteger(after) || after < 0 || !Number.isFinite(to)) {
          this.violations.push(["bad poll query", rec.query]); done(400); return this.err(res, 400, "BAD_REQUEST", "bad query");
        }
        const lease = this.lease(inst, role);
        const pick = () => this.events.filter((e) => e.seq > after && (lease === "inserter" ? !(e.type === "capture.insert" && e.ack) : e.type === "review.changed")).slice(0, 20);
        let evs = pick();
        if (!evs.length && to > 0) {
          let w; let t; let closed = false;
          await new Promise((r) => { t = setTimeout(r, to * 1000); w = () => { if (pick().length || !this.server) r(); }; this.waiters.add(w); res.on("close", () => { closed = true; r(); }); });
          clearTimeout(t); this.waiters.delete(w);
          if (closed) { done("aborted"); return; }
          if (!this.server) { done("aborted"); return; }
          this.lease(inst, role); evs = pick();
        }
        // stale is computed at delivery (3.3); omitStale events are served as stored
        done(200, { served: evs.map((e) => e.seq), served_events: evs.map((e) => { const { ack, ...r } = e; return r; }), lease });
        return this.json(res, 200, { events: evs, cursor: this.cursor(), lease });
      }
      const m = /^\/v1\/events\/(\d+)\/ack$/.exec(u.pathname);
      if (req.method === "POST" && m) {
        const seq = Number(m[1]); const ev = this.events.find((e) => e.seq === seq);
        if (this.ackHook) { const a = await this.ackHook(rec, seq); if (a === "drop") { done("dropped"); return req.socket.destroy(); } }
        if (this.rejectAcks) { done(this.rejectAcks.status); return this.err(res, this.rejectAcks.status, this.rejectAcks.code ?? "BAD_REQUEST", "ack rejected by test"); }
        const b = rec.body;
        if (!ev) { done(404); return this.err(res, 404, "NOT_FOUND", "no such event"); }
        if (!b || !b.instance || !this.holder || this.holder.instance !== b.instance) { done(409); return this.err(res, 409, "NOT_LEASE_HOLDER", "not the lease holder"); }
        if (ev.ack && ev.ack.status !== b.status) { done(409); return this.err(res, 409, "ACK_CONFLICT", "already acked differently"); }
        ev.ack = { status: b.status, instance: b.instance, readback: b.readback, error: b.error };
        this.holder.seen = Date.now();
        done(200); return this.json(res, 200, { ok: true });
      }
      done(404); this.err(res, 404, "NOT_FOUND", "no route");
    } catch (e) { try { this.err(res, 500, "INTERNAL", String(e)); } catch {} }
  }
}
