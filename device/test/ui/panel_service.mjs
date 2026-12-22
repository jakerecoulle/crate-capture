// PanelService: F8's FakeService (events, lease, acks) plus the panel endpoints F14 reads and writes:
// /health, /status, /captures (list, redeliver, dismiss), /reviews (F17 contract), /analyze (F12 contract).
// Capture state follows the acks of its latest insert event, like F6. It is NOT F6/F12/F17.
import { FakeService } from "../node/fake_service.mjs";

const iso = (ms) => new Date(ms).toISOString();

export class PanelService extends FakeService {
  constructor(opts = {}) {
    super(opts);
    this.captures = new Map();     // capture_id -> {capture_id, created_at, level, needs_review, audit, result, last_error, dismissed}
    this.reviews = new Map();      // review_id -> body
    this.wrongGreen = 0;
    this.health = { ok: true, version: "0.1.0", calibrating: true };
    this.analyzeImpl = () => ({ status: 503, body: { error: { code: "NOT_READY", message: "no analyzer", retryable: true } } });
    this.ttl = null;
  }
  // Like F6: the inserter cursor never passes what was delivered, so review.changed reaches the inserter too.
  cursor() { return Math.min(super.cursor(), this.delivered ?? 0); }
  poll(q, send, err, res) {
    const wrapped = (status, obj) => {
      if (status === 200 && obj?.lease === "inserter" && obj.events.length) this.delivered = Math.max(this.delivered ?? 0, ...obj.events.map((e) => e.seq));
      send(status, obj);
    };
    return super.poll(q, wrapped, err, res);
  }
  addCaptureRecord(c) {
    const rec = { needs_review: c.level !== "green", audit: false, last_error: null, created_at: iso(this.now()), ...c };
    this.captures.set(rec.capture_id, rec);
    return rec;
  }
  stateOf(rec) {
    if (rec.dismissed) return "dismissed";
    if (rec.forceState) return rec.forceState;
    const ev = [...this.events].reverse().find((e) => e.capture_id === rec.capture_id && e.type === "capture.insert");
    if (!ev) return "inserted";
    const a = ev.ack?.status;
    return a === "inserted" || a === "duplicate" ? "inserted" : a === "inboxed" ? "inboxed" : a === "failed" ? "insert_failed" : "delivering";
  }
  serialize(rec) {
    const { dismissed, forceState, ...rest } = rec;
    return { ...rest, state: this.stateOf(rec), attempts: 1, updated_at: rec.created_at, synced_at: null };
  }

  async handle(req, res) {
    const url = new URL(req.url, "http://x");
    const p = url.pathname;
    const panel = p === "/v1/health" || p === "/v1/status" || p === "/v1/reviews" || p === "/v1/analyze" ||
      (p === "/v1/captures" && req.method === "GET") || /^\/v1\/captures\/[^/]+\/dismiss$/.test(p) ||
      (/^\/v1\/captures\/[^/]+\/redeliver$/.test(p) && this.captures.has(p.split("/")[3]));
    if (!panel) return super.handle(req, res);
    const entry = { t: this.now(), method: req.method, path: p, query: Object.fromEntries(url.searchParams), body: null };
    this.log.push(entry);
    const f = this.faults.find((x) => x.times > 0 && x.pred(entry));
    if (f) f.times--;
    if (f?.action === "drop") { entry.status = "drop"; req.socket.destroy(); return; }
    let raw = "";
    try { for await (const c of req) raw += c; } catch { return; }
    let json = null;
    try { json = raw ? JSON.parse(raw) : null; } catch { json = undefined; }
    entry.body = json;
    const send = (status, obj) => {
      entry.status = status;
      if (res.destroyed) return;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    const err = (status, code, message, retryable = false) => send(status, { error: { code, message, retryable } });
    if (f) {
      if (f.action.stallMs) { await new Promise((r) => setTimeout(r, f.action.stallMs)); if (res.destroyed) return; }
      else return send(f.action.status, f.action.body ?? { error: { code: "INTERNAL", message: "fault", retryable: true } });
    }
    if (p === "/v1/health") return send(200, this.health);
    if (p === "/v1/status") {
      const recs = [...this.captures.values()];
      const nr = (lv) => recs.filter((r) => !r.dismissed && r.needs_review && r.level === lv).length;
      return send(200, {
        inserter: this.holder ? { instance: this.holder.instance, last_seen_s: (this.now() - this.holder.seenAt) / 1000, ...(this.ttl ? { ttl_s: this.ttl } : {}) } : null,
        audit: { n: this.reviews.size, wrong_green: this.wrongGreen }, needs_review: { red: nr("red"), yellow: nr("yellow") },
      });
    }
    if (p === "/v1/captures") {
      const q = url.searchParams;
      const limit = Math.min(Number(q.get("limit") ?? 50), 500);
      let list = [...this.captures.values()].map((r) => this.serialize(r));
      if (q.has("state")) list = list.filter((c) => c.state === q.get("state"));
      if (q.has("needs_review")) {
        const want = q.get("needs_review") === "true";
        list = list.filter((c) => c.needs_review === want && (!want || c.level === "red" || c.level === "yellow"));
      }
      // like F6: an unknown ?audit param is ignored
      list.sort((a, b) => a.created_at.localeCompare(b.created_at));
      return send(200, { captures: list.slice(0, limit) });
    }
    let m = p.match(/^\/v1\/captures\/([^/]+)\/dismiss$/);
    if (m) {
      const rec = this.captures.get(m[1]);
      if (!rec) return err(404, "NOT_FOUND", "no capture");
      if (this.stateOf(rec) !== "inboxed") return err(409, "BAD_STATE", "not inboxed");
      rec.dismissed = true;
      return send(200, this.serialize(rec));
    }
    if (p === "/v1/reviews") {
      const b = json;
      if (!b || typeof b.review_id !== "string") return err(400, "BAD_REQUEST", "bad review");
      const prev = this.reviews.get(b.review_id);
      if (prev) {
        if (JSON.stringify(prev) !== JSON.stringify(b)) return err(409, "REVIEW_CONFLICT", "same id, other body");
        return send(201, { review_id: b.review_id });
      }
      this.reviews.set(b.review_id, b);
      const rec = b.capture_id ? this.captures.get(b.capture_id) : null;
      if (b.capture_id && !rec) return err(404, "NOT_FOUND", "no capture");
      if (rec) {
        const answered = b.bpm_verdict !== "skip" || b.key_verdict !== "skip";
        const wrong = ["wrong", "double", "half"].includes(b.bpm_verdict) || ["wrong", "relative"].includes(b.key_verdict);
        if (b.source === "audit" && rec.level === "green" && wrong) this.wrongGreen++;
        if (answered) { rec.needs_review = false; rec.audit = false; }
        this.append("review.changed", rec.capture_id, { capture_id: rec.capture_id });
      }
      return send(201, { review_id: b.review_id });
    }
    if (p === "/v1/analyze") {
      const r = await this.analyzeImpl(json);
      if (r.delayMs) await new Promise((ok) => setTimeout(ok, r.delayMs));
      if (res.destroyed) return;
      return send(r.status ?? 200, r.status && r.status !== 200 ? r.body : { ...r.body, request_id: json?.request_id });
    }
    m = p.match(/^\/v1\/captures\/([^/]+)\/redeliver$/);
    if (m) {
      this.redeliverCalls = (this.redeliverCalls ?? 0) + 1;
      const last = [...this.events].reverse().find((e) => e.capture_id === m[1] && e.type === "capture.insert");
      if (last && !last.ack) return send(202, { seq: last.seq });   // idempotent while pending (spec 3.1)
      const ev = this.redeliver(m[1]);
      return send(202, { seq: ev.seq });
    }
    return err(404, "NOT_FOUND", p);
  }
}
