// FakeService: a real HTTP server that models the service side of spec §3.3 for the F8 tests
// (event log, server-owned cursor, inserter lease, ack rules, stale flag, long-poll wake-up),
// with fault switches. State survives close()/listen() like SQLite does across a restart.
// It is NOT F6. Where F6's behaviour is open, the option is a switch (leaseMode).
import http from "node:http";
import crypto from "node:crypto";

export class FakeService {
  constructor({ leaseMode = "sticky", holderSilenceS = 60, now = () => Date.now(), libraryRoot = null, ignoreAfter = false } = {}) {
    Object.assign(this, { leaseMode, holderSilenceS, now, libraryRoot, ignoreAfter });
    this.events = [];          // {seq, type, capture_id, created_at, created_offline, stale, payload, ack?}
    this.seq = 0;
    this.holder = null;        // {instance, seenAt}
    this.log = [];             // {t, method, path, query, body, status, headers}
    this.waiters = new Set();
    this.faults = [];          // queue of {match(req) -> bool, action}
    this.server = null;
    this.port = 0;
    this.sockets = new Set();
  }

  // ---- event log
  append(type, capture_id, payload, { stale = false, created_offline = false, omitStale = false } = {}) {
    const ev = { seq: ++this.seq, type, capture_id, created_at: new Date(this.now()).toISOString(), created_offline, stale, payload };
    if (omitStale) delete ev.stale;
    if (type === "review.changed") { delete ev.stale; delete ev.created_offline; }
    this.events.push(ev);
    for (const w of this.waiters) w();
    return ev;
  }
  appendRaw(obj) { this.events.push(obj); for (const w of this.waiters) w(); return obj; }
  // cursor: highest seq such that every insert at or below it is acked (non-insert events never block, F6 A4)
  cursor() {
    let c = 0;
    for (const ev of [...this.events].sort((a, b) => a.seq - b.seq)) {
      if (ev.type === "capture.insert" && !ev.ack) break;
      c = ev.seq;
    }
    return c;
  }
  acks() { return this.events.filter((e) => e.ack).map((e) => ({ seq: e.seq, ...e.ack })); }
  ackOf(seq) { return this.events.find((e) => e.seq === seq)?.ack ?? null; }
  redeliver(capture_id) {
    const src = [...this.events].reverse().find((e) => e.capture_id === capture_id && e.type === "capture.insert");
    return this.append("capture.insert", capture_id, src.payload);
  }

  // ---- faults: fault(pred, action) where action is {status, body} | "drop" | "garbage" | {stallMs}
  fault(pred, action, times = 1) { this.faults.push({ pred, action, times }); }

  // ---- http
  listen(port = 0) {
    return new Promise((resolve) => {
      this.server = http.createServer((req, res) => this.handle(req, res));
      this.server.on("connection", (s) => { this.sockets.add(s); s.on("close", () => this.sockets.delete(s)); });
      this.server.listen(port || this.port || 0, "127.0.0.1", () => { this.port = this.server.address().port; resolve(this); });
    });
  }
  get baseUrl() { return `http://127.0.0.1:${this.port}/v1`; }
  // hard stop, like kill -9: open sockets are destroyed mid-request
  close() {
    for (const w of this.waiters) w(true);
    for (const s of this.sockets) s.destroy();
    return new Promise((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  async handle(req, res) {
    const url = new URL(req.url, "http://x");
    // The log entry and the fault decision are made when the request ARRIVES, before the body is read.
    // (Deciding after the body read let a test clear its faults in between, so a "dropped" ack landed: CI D01 flake.)
    const entry = { t: this.now(), method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams),
      body: null, headers: { origin: req.headers.origin ?? null, brain: req.headers["x-test-brain"] ?? null } };
    this.log.push(entry);
    const f = this.faults.find((x) => x.times > 0 && x.pred(entry));
    if (f) f.times--;
    if (f?.action === "drop") { entry.status = "drop"; req.socket.destroy(); return; }
    let body = "";
    try { for await (const c of req) body += c; } catch { entry.status = "aborted"; return; }
    let json = null;
    try { json = body ? JSON.parse(body) : null; } catch { json = undefined; }
    entry.body = json;
    const send = (status, obj) => {
      entry.status = status;
      if (res.destroyed) return;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    const err = (status, code, message, retryable = false) => send(status, { error: { code, message, retryable } });

    if (f) {
      if (f.action === "garbage") { entry.status = 200; res.writeHead(200, { "content-type": "text/html" }); res.end("<html>oops"); return; }
      if (f.action.stallMs) { await new Promise((r) => setTimeout(r, f.action.stallMs)); if (res.destroyed) return; }
      else return send(f.action.status, f.action.body ?? { error: { code: "INTERNAL", message: "fault", retryable: true } });
    }

    const p = url.pathname;
    if (req.method === "GET" && p === "/v1/health") return send(200, { ok: true, version: "fake", calibrating: true, ...(this.libraryRoot ? { library_root: this.libraryRoot } : {}) });
    if (req.method === "GET" && p === "/v1/status") {
      return send(200, { inserter: this.holder ? { instance: this.holder.instance, last_seen_s: (this.now() - this.holder.seenAt) / 1000 } : null });
    }
    if (req.method === "GET" && p === "/v1/events") return this.poll(url.searchParams, send, err, res);
    let m = p.match(/^\/v1\/events\/(\d+)\/ack$/);
    if (req.method === "POST" && m) {
      const seq = Number(m[1]);
      const ev = this.events.find((e) => e.seq === seq);
      if (!ev) return err(404, "NOT_FOUND", `no event ${seq}`);
      if (!json || typeof json.instance !== "string" || !["inserted", "duplicate", "inboxed", "failed"].includes(json.status)) {
        return err(400, "BAD_REQUEST", "bad ack body");
      }
      if (json.status === "failed" && !(json.error && /^[A-Z][A-Z0-9_]+$/.test(json.error.code) && typeof json.error.message === "string")) {
        return err(400, "BAD_REQUEST", "failed ack needs error {code, message}");
      }
      if (!this.holder || this.holder.instance !== json.instance) return err(409, "NOT_LEASE_HOLDER", "not the lease holder");
      if (ev.ack) {
        if (ev.ack.status === json.status) return send(200, { ok: true });
        return err(409, "ACK_CONFLICT", `already acked ${ev.ack.status}`);
      }
      ev.ack = { status: json.status, instance: json.instance, readback: json.readback ?? null, error: json.error ?? null, at: this.now() };
      this.holder.seenAt = this.now();
      return send(200, { ok: true });
    }
    m = p.match(/^\/v1\/captures\/([^/]+)\/redeliver$/);
    if (req.method === "POST" && m) { const ev = this.redeliver(m[1]); return send(202, { seq: ev.seq }); }
    return err(404, "NOT_FOUND", p);
  }

  takeLease(instance) {
    const now = this.now();
    const live = this.holder && (now - this.holder.seenAt) / 1000 <= this.holderSilenceS;
    if (this.leaseMode === "latest" || !live || this.holder.instance === instance) {
      this.holder = { instance, seenAt: now };
      return "inserter";
    }
    return "observer";
  }

  poll(q, send, err, res) {
    const role = q.get("role"), instance = q.get("instance");
    const after = Number(q.get("after") ?? 0), timeout = Number(q.get("timeout") ?? 25);
    if (!["inserter", "observer"].includes(role) || !instance || !Number.isFinite(after)) return err(400, "BAD_REQUEST", "bad poll");
    const lease = role === "inserter" ? this.takeLease(instance) : "observer";
    const pick = () => {
      if (lease === "inserter") {
        const from = this.ignoreAfter ? this.cursor() : Math.max(after, this.cursor());
        return this.events.filter((e) => e.seq > from && !(e.type === "capture.insert" && e.ack)).slice(0, 20);
      }
      return this.events.filter((e) => e.seq > after && e.type === "review.changed").slice(0, 20);
    };
    const reply = () => {
      if (lease === "inserter" && this.holder?.instance === instance) this.holder.seenAt = this.now();
      const evs = pick().map((e) => { const { ack, ...rest } = e; return JSON.parse(JSON.stringify(rest)); });
      send(200, { events: evs, lease, cursor: this.cursor() });
    };
    if (pick().length) return reply();
    let timer;
    const wake = (closed) => {
      if (!closed && !pick().length) return;   // not for us: keep waiting
      clearTimeout(timer); this.waiters.delete(wake);
      if (!closed) reply();
    };
    this.waiters.add(wake);
    timer = setTimeout(() => { this.waiters.delete(wake); reply(); }, timeout * 1000);
    res.on("close", () => { clearTimeout(timer); this.waiters.delete(wake); });
  }
}

export const uuid = () => crypto.randomUUID();
