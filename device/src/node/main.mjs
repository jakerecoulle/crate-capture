// crate-capture device brain (F8), run by Node for Max: [node.script main.mjs @autostart 1].
// Spec §3.3 and §5 (Node side); rulings .team/design/wave2-rulings.md F8 A1-A16 + review R1 rulings (B1, B2, S1).
//
// Loop: long-poll /v1/events as the inserter -> plan (plan.mjs) -> lom.js executor -> readback -> ack.
//   * one op list at a time (inserts and F14 Apply share one lock), and no poll while it runs (A10)
//   * ack only after the executor's result, and only after F8 checked the readback against its own plan (S1)
//   * a pending ack blocks every poll until it lands (A9); a 4xx-rejected ack is permanent for that
//     event: never re-run in Live, repeats only re-POST the stored ack with backoff 1 s .. 60 s (B1)
//   * stale (or missing stale, A7) -> ack inboxed, no Live call
//   * lease "observer" -> never run ops; poll as observer; take over when the poll says lease_free (the
//     service wakes parked observers on release and at TTL expiry), or when /status shows the holder silent
//   * the lease identity is a random id per Node boot; device-id is only a log label (B2)
//   * service errors -> backoff 1, 2, 5, 10 s; status dot: ok | observer | service down | error
// Max messages (when max-api is present):
//   in : /lom/result <json>, /lom/log <line> (from [v8 lom.js])   retry <capture_id>   takeover   stop   start
//   out: exec <json> and lom ping (to lom.js)   status <s>   ui <name> <json>   instance <uuid> <label>
import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { createClient, DEFAULT_BASE, ServiceError } from "./client.mjs";
import { planInsert, validateEnvelope, validateInsert, validateRequest, uiSummary, sanitizeName, COLOR_INDEX, TOL_S } from "./plan.mjs";

export const VERSION = "f8-2";
export const STATUS = Object.freeze({ STARTING: "starting", OK: "ok", OBSERVER: "observer", DOWN: "service down",
  ERROR: "error", STOPPED: "stopped" });
export const DEFAULTS = Object.freeze({
  baseUrl: DEFAULT_BASE,
  pollTimeoutS: 25,
  opTimeoutMs: 15000,            // §5: 15 s per op list
  backoffMs: [1000, 2000, 5000, 10000],
  rejectBackoffMs: [1000, 60000],// B1: first repeat after 1 s, doubling, capped at 60 s
  observerCheckMs: 5000,         // how often an observer looks at /status for a silent holder (F6b)
  holderSilenceS: 60,            // fallback lease TTL (§3.3); the TTL the service reports (poll ttl_s, /status ttl_s) wins
  ackTimeoutMs: 10000,
  errorMessageMax: 500,
  hungResetMs: 60000,            // S6: a request this overdue while lom.js answers pings is given up
  pingEveryMs: 5000,
});
export const INSTANCE_FILE = path.join(os.homedir(), "Library", "Application Support", "crate-capture", "device-id");
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TAIL_BEATS = 0.03125;      // Live's tail pseudo-marker, 1/32 beat after the last real marker
const TOL_BEAT = 1e-6;

// ---------------------------------------------------------------- identity (A11 as amended by B2)
// The machine label persisted in device-id (A11): for logs only.
export function loadInstanceId(file = INSTANCE_FILE, fsx = fsSync) {
  try {
    const s = fsx.readFileSync(file, "utf8").trim();
    if (UUID_RE.test(s)) return s;
  } catch { /* missing: create */ }
  const id = crypto.randomUUID();
  try {
    fsx.mkdirSync(path.dirname(file), { recursive: true });
    fsx.writeFileSync(file + ".tmp", id + "\n");
    fsx.renameSync(file + ".tmp", file);
  } catch { /* read-only home: the label lives for this process only */ }
  return id;
}
// B2: the lease identity is random per Node boot and never persisted, so two copies of the device
// (even on one machine, same device-id file) are two instances and the sticky lease makes one an observer.
export function bootIdentity(file = INSTANCE_FILE, fsx = fsSync) {
  return { instance: crypto.randomUUID(), label: loadInstanceId(file, fsx) };
}

// ---------------------------------------------------------------- lom.js bridge
// send(json) delivers "exec <json>" to lom.js; lom.js answers "/lom/result <json>" -> onResult(json).
// exec() never sends a request that fails validateRequest (missing id/mode, '..' paths).
// After a timeout the executor counts as hung until that request's late result arrives (A8), lom.js
// reports "device ready" (it was reloaded, S6), or resetIfStale() gives up on it.
export function createLomBridge(send, { log = () => {}, ping = null, now = () => Date.now() } = {}) {
  const pending = new Map();   // id -> {resolve, timer}
  const hung = new Map();      // id -> time it timed out
  let lateResults = [];
  let lastPong = 0;
  const bridge = {
    exec(req, timeoutMs) {
      const bad = validateRequest(req);
      if (bad) return Promise.resolve({ id: req?.id, status: "failed", error: bad, not_sent: true });
      if (pending.has(req.id) || hung.has(req.id)) {
        return Promise.resolve({ id: req.id, status: "failed", error: { code: "INVALID_REQUEST", message: "request id in use" }, not_sent: true });
      }
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          pending.delete(req.id);
          hung.set(req.id, now());
          resolve({ id: req.id, status: "failed", timed_out: true,
            error: { code: "EXECUTOR_TIMEOUT", message: `no result from lom.js within ${timeoutMs} ms` } });
        }, timeoutMs);
        pending.set(req.id, { resolve, timer });
        try { send(JSON.stringify(req)); } catch (e) {
          clearTimeout(timer); pending.delete(req.id);
          resolve({ id: req.id, status: "failed", error: { code: "OP_FAILED", message: `send to lom.js failed: ${e?.message ?? e}` }, not_sent: true });
        }
      });
    },
    onResult(json) {
      let res;
      try { res = typeof json === "string" ? JSON.parse(json) : json; } catch (e) { log("ERROR", `unparseable /lom/result: ${e}`); return; }
      const id = res && typeof res.id === "string" ? res.id : "";
      const p = pending.get(id);
      if (p) { clearTimeout(p.timer); pending.delete(id); p.resolve(res); return; }
      if (hung.delete(id)) { lateResults.push(res); log("WARN", `late lom.js result for ${id}: ${res.status} (already acked failed)`); return; }
      log("INFO", `lom.js result for unknown id ${JSON.stringify(id)} ignored`);
    },
    // /lom/log lines: "device ready ..." on (re)load, "pong ..." on ping
    onLog(line) {
      const s = String(line);
      if (/^device ready/.test(s) && hung.size) { log("WARN", `lom.js reloaded; giving up on ${[...hung.keys()].join(", ")}`); hung.clear(); }
      if (/^pong/.test(s)) lastPong = now();
    },
    ping() { if (ping) try { ping(); } catch { /* reported by the hung state */ } },
    // S6: lom.js answers pings but a timed-out request is still silent after `ms`: its state is gone.
    resetIfStale(ms) {
      if (!hung.size) return false;
      const oldest = Math.min(...hung.values());
      if (now() - oldest >= ms && lastPong > oldest) {
        log("WARN", `lom.js alive but ${[...hung.keys()].join(", ")} silent for ${now() - oldest} ms; executor reset`);
        hung.clear();
        return true;
      }
      return false;
    },
    hung: () => hung.size > 0,
    takeLateResults() { const r = lateResults; lateResults = []; return r; },
    reset() { hung.clear(); },
  };
  return bridge;
}

// ---------------------------------------------------------------- readback check (S1)
// F8 checks the readback against its own plan; lom.js's status and check list are not enough.
// Returns null when it matches, else a reason.
export async function checkReadback(rb, { plan, ev, real, realpath = (p) => fs.realpath(p) }) {
  if (!rb || typeof rb !== "object" || Array.isArray(rb)) return "the readback is missing";
  if (Array.isArray(rb.checks)) {
    const failed = rb.checks.filter((c) => !c || c.ok !== true);
    if (failed.length) return "lom.js checks failed: " + failed.map((c) => c?.name).join(", ");
  }
  const arg = (name, i) => plan.ops.find((o) => o[0] === name)?.[i];
  const want = { track_name: arg("set_track_name", 2), clip_name: arg("set_clip_name", 2), color_index: COLOR_INDEX[ev.payload.level] };
  for (const k of ["track_name", "clip_name"]) {
    if (rb[k] !== want[k]) return `${k} ${JSON.stringify(rb[k])} is not ${JSON.stringify(want[k])}`;
  }
  if (rb.color_index !== want.color_index) return `color_index ${rb.color_index} is not ${want.color_index} (${ev.payload.level})`;
  if (typeof rb.file_path !== "string") return "the readback has no file_path";
  if (rb.file_path !== real) {
    let rp = null;
    try { rp = await realpath(rb.file_path); } catch { /* compare as given */ }
    if (rp !== real) return `file_path ${rb.file_path} is not ${real}`;
  }
  const planned = plan.ops.filter((o) => o[0] === "add_warp_marker").map((o) => ({ beat_time: o[2], sample_time: o[3] }));
  if (!planned.length) return null;                // warp.mode none (A2): Live's own warp, no check
  if (rb.warping !== 1) return `warping ${rb.warping} is not 1`;
  const last = planned[planned.length - 1];
  if (Math.abs(last.sample_time - ev.payload.clip_len_s) > TOL_S) return `last marker ${last.sample_time} s is not clip_len_s ${ev.payload.clip_len_s}`;
  if (!Array.isArray(rb.warp_markers)) return "the readback has no warp_markers";
  let got = rb.warp_markers.filter((m) => m && Number.isFinite(m.beat_time) && Number.isFinite(m.sample_time));
  if (got.length !== rb.warp_markers.length) return "the readback has malformed warp markers";
  const tail = got.filter((m) => Math.abs(m.beat_time - (last.beat_time + TAIL_BEATS)) <= TOL_BEAT);
  if (tail.length === 1) got = got.filter((m) => m !== tail[0]);
  if (got.length !== planned.length) return `${got.length} warp markers in Live, ${planned.length} planned`;
  got = [...got].sort((a, b) => a.beat_time - b.beat_time);
  for (let i = 0; i < planned.length; i++) {
    const g = got[i], p = planned[i];
    if (Math.abs(g.beat_time - p.beat_time) > TOL_BEAT || Math.abs(g.sample_time - p.sample_time) > TOL_S) {
      return `warp marker ${i} is ${g.beat_time}b@${g.sample_time}s, planned ${p.beat_time}b@${p.sample_time}s`;
    }
  }
  return null;
}

// ---------------------------------------------------------------- the brain
const sleep = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) return resolve();
  const t = setTimeout(done, ms);
  function done() { clearTimeout(t); signal?.removeEventListener("abort", done); resolve(); }
  signal?.addEventListener("abort", done, { once: true });
});

const realFs = { stat: (p) => fs.stat(p), realpath: (p) => fs.realpath(p) };

export function createBrain({
  client, lom, instance, config = {}, fsx = realFs, log: logFn, now = () => Date.now(), sink = null, label = null,
} = {}) {
  if (!client || !lom || !instance) throw new Error("createBrain needs client, lom and instance");
  const cfg = { ...DEFAULTS, ...config };
  const log = logFn ?? ((level, msg) => { if (level !== "DEBUG") console.error(`[crate-capture ${level}] ${msg}`); });
  const bootNonce = crypto.randomBytes(3).toString("hex");   // m3: request ids never repeat across boots
  let ui = {};
  let uiErrAt = 0;
  let running = false;
  let loopPromise = null;
  let abort = null;
  let status = null;
  let mode = "inserter";            // what we ask for; the service decides the lease
  let afterInserter = 0;            // contiguous watermark of handled seqs (S3); a hint only, §3.3
  let afterObserver = 0;
  let lastStatusCheck = 0;
  let backoffIdx = 0;
  let pendingAck = null;            // {seq, body, summary}
  const rejected = new Map();       // B1: seq -> {body, summary, delayMs, nextAt, code}
  let libraryRoot = null;
  let healthDue = true;             // S2: re-read /health after boot and after every recovery
  let warnedNoRoot = false;
  let attempt = 0;
  let quick = true;                 // first poll after boot or an error returns at once, so the status dot is right
  let execChain = Promise.resolve();// S5: inserts and Apply share one lock
  let execBusy = false;
  let lastPing = 0;
  let leaseTtlS = null;             // F6b: from the poll response (ttl_s), never hard-coded
  const counters = { polls: 0, poll_errors: 0, acks: {}, ack_errors: 0, ack_rejected: 0, ops_sent: 0 };

  // `sink` (the Max outlets) always gets every call; `ui` is the replaceable F14 hook set.
  function emit(name, arg) {
    if (sink) call(sink, name, arg);
    call(ui, name, arg);
  }
  function call(handlers, name, arg) {
    const h = handlers[name] ?? (handlers["*"] ? (a) => handlers["*"](name, a) : null);
    if (typeof h !== "function") return;
    try {
      const r = h(arg);
      if (r && typeof r.then === "function") r.then(null, uiError);
    } catch (e) { uiError(e); }
  }
  function uiError(e) {
    if (now() - uiErrAt > 10000) { uiErrAt = now(); log("ERROR", `UI hook threw: ${e?.message ?? e}`); }
  }
  function setStatus(s, detail) {
    if (s === status) return;
    if (s === STATUS.DOWN || s === STATUS.STARTING) healthDue = true;
    status = s;
    log("INFO", `status ${s}${detail ? " (" + detail + ")" : ""}`);
    emit("onStatus", { status: s, detail: detail ?? null });
  }
  async function backoff() {
    const ms = cfg.backoffMs[Math.min(backoffIdx, cfg.backoffMs.length - 1)];
    backoffIdx++;
    await sleep(ms, abort.signal);
  }
  function exclusive(fn) {
    const run = execChain.then(async () => { execBusy = true; try { return await fn(); } finally { execBusy = false; } });
    execChain = run.then(() => {}, () => {});
    return run;
  }

  // ---- acks
  function queueAck(ev, body, summary) {
    const full = { instance, ...body };
    if (full.error) full.error = { code: full.error.code, message: String(full.error.message ?? "").slice(0, cfg.errorMessageMax) };
    pendingAck = { seq: ev.seq, body: full, summary };
  }
  // true: done (accepted, or rejected for good); false: retry later
  async function deliverAck() {
    const { seq, body, summary } = pendingAck;
    try {
      await client.ack(seq, body, { timeout: cfg.ackTimeoutMs, signal: abort.signal });
      counters.acks[body.status] = (counters.acks[body.status] ?? 0) + 1;
      pendingAck = null;
      rejected.delete(seq);
      log("INFO", `ack ${seq} ${body.status}${body.error ? " " + body.error.code : ""}`);
      emit("onAck", { seq, status: body.status, error: body.error ?? null, summary });
      return true;
    } catch (e) {
      counters.ack_errors++;
      if (e instanceof ServiceError && !e.retryable && e.status < 500) {
        pendingAck = null;
        emit("onAckRejected", { seq, status: body.status, code: e.code, message: e.message, summary });
        if (e.status === 409 && /LEASE/i.test(e.code)) {
          // another instance holds the lease now (V06): it will get this event again
          log("ERROR", `ack ${seq} ${body.status} rejected: ${e.message}`);
          mode = "observer"; lastStatusCheck = now();
          emit("onError", { code: "LEASE_LOST", message: "Another Live instance took over inserting captures. " +
            "This capture may also appear in the other Live set (m1)." });
          return true;
        }
        if (e.status === 404 || (e.status === 409 && e.code === "ACK_CONFLICT")) {
          log("WARN", `ack ${seq} ${body.status}: ${e.message} (event gone or acked already)`);
          rejected.delete(seq);
          markHandled(seq);
          return true;
        }
        // B1: permanent for this event. Never re-run it in Live; repeats re-POST this body with backoff.
        const prev = rejected.get(seq);
        const delayMs = prev ? Math.min(prev.delayMs * 2, cfg.rejectBackoffMs[1]) : cfg.rejectBackoffMs[0];
        rejected.set(seq, { body, summary, delayMs, nextAt: now() + delayMs, code: e.code });
        counters.ack_rejected++;
        log("ERROR", `ACK_REJECTED seq ${seq} ${body.status}: ${e.message}; next try in ${delayMs} ms, never re-run in Live`);
        emit("onError", { code: "ACK_REJECTED", seq, capture_id: summary?.capture_id ?? null, status: body.status,
          service_code: e.code, message: e.message, retry_in_ms: delayMs });
        markHandled(seq);
        return true;
      }
      log("WARN", `ack ${seq} not delivered, will retry: ${e.message}`);
      setStatus(STATUS.DOWN, "ack pending");
      return false;
    }
  }

  // ---- S3: contiguous watermark over one batch
  let batchSeqs = null;           // sorted seqs of the current batch
  let batchHandled = null;        // Set of handled seqs
  function markHandled(seq) { batchHandled?.add(seq); }
  function settleWatermark(res) {
    if (!batchSeqs) return;
    let w = Number.isInteger(res.cursor) ? res.cursor : 0;
    for (const s of batchSeqs) { if (!batchHandled.has(s)) break; if (s > w) w = s; }
    if (res.lease === "inserter") afterInserter = w;
    else afterObserver = Math.max(afterObserver, w);
    batchSeqs = batchHandled = null;
  }

  // ---- events
  async function handleInsert(ev) {
    const summary = uiSummary(ev);
    emit("onEvent", summary);
    if (ev.stale !== false) {               // A7: missing stale is treated as stale
      queueAck(ev, { status: "inboxed" }, summary);
      emit("onInboxed", summary);
      return;
    }
    const fail = (code, message, extra = {}) => {
      queueAck(ev, { status: "failed", error: { code, message }, ...extra }, summary);
      emit("onInsertFailed", { ...summary, code, message, retry: () => retry(ev.capture_id) });
    };
    const bad = validateInsert(ev);
    if (bad) return fail(bad.code, bad.message);
    if (healthDue) await refreshHealth();
    const p = ev.payload.clip_path;
    let real;
    try {
      const st = await fsx.stat(p);
      if (!st.isFile()) return fail("CLIP_MISSING", `${p} is not a file`);
      if (!(st.size > 0)) return fail("CLIP_MISSING", `${p} is empty`);
      real = await fsx.realpath(p);
    } catch (e) {
      return fail("CLIP_MISSING", `${p}: ${e?.code ?? e?.message ?? e}`);
    }
    if (libraryRoot && !(real === libraryRoot || real.startsWith(libraryRoot.replace(/\/+$/, "") + "/"))) {
      return fail("BAD_PATH", `${real} is outside the library ${libraryRoot}`);
    }
    const plan = planInsert(ev, { clipPath: real, attempt: `${bootNonce}.${++attempt}` });
    if (!plan.ok) return fail(plan.error.code, plan.error.message);
    if (ev.redelivery === true) await checkBeforeRedelivery(ev);
    counters.ops_sent++;
    const res = (await exclusive(() => lom.exec(plan.request, cfg.opTimeoutMs))) ?? { status: undefined };
    if (res.timed_out) {
      setStatus(STATUS.ERROR, "Live executor not responding");
      return fail(res.error.code, res.error.message);
    }
    const rb = res.readback && typeof res.readback === "object" && !Array.isArray(res.readback) ? res.readback : null;
    if (res.status === "inserted" || res.status === "duplicate") {
      const why = await checkReadback(rb, { plan: plan.request, ev, real, realpath: fsx.realpath });
      if (why) {
        // S1: the insert failed (red alert on the service). The clip in Live keeps lom.js's colours:
        // lom.js has no op to recolour a clip outside apply mode (m2, logged as a follow-up).
        log("ERROR", `READBACK_MISMATCH seq ${ev.seq}: ${why}`);
        return fail("READBACK_MISMATCH", `lom.js said ${res.status} but ${why}`, rb ? { readback: rb } : {});
      }
      queueAck(ev, { status: res.status, readback: rb }, summary);
      emit("onInserted", { ...summary, status: res.status, readback: rb });
      return;
    }
    const err = res.error && typeof res.error.code === "string" && /^[A-Z][A-Z0-9_]+$/.test(res.error.code)
      ? res.error : { code: "OP_FAILED", message: `lom.js status ${JSON.stringify(res.status)} ${JSON.stringify(res.error ?? null)}` };
    return fail(err.code, err.message ?? "", rb ? { readback: rb } : {});
  }

  // F6b: a redelivered insert may have been started by an earlier lease holder. find_clip_by_path (the first
  // insert op) already catches a finished clip (duplicate) or a failed one (PREVIOUS_INSERT_FAILED). Here the
  // empty track an interrupted holder may have left is flagged first (rename + red, never deleted, ruling A4).
  async function checkBeforeRedelivery(ev) {
    const name = sanitizeName(ev.payload.track_name);
    const res = await exclusive(() => lom.exec({ id: `pre${ev.seq}.${bootNonce}.${++attempt}`, mode: "cleanup",
      ops: [["flag_orphan_track", name]] }, cfg.opTimeoutMs));
    if (res?.status === "cleaned") {
      if (res.orphan?.flagged) {
        log("WARN", `seq ${ev.seq} redelivery: an empty track "${name}" from an earlier attempt was flagged "? capture failed"`);
        emit("onWarning", { code: "ORPHAN_FLAGGED", seq: ev.seq, capture_id: ev.capture_id, track_name: name });
      }
    } else {
      log("WARN", `seq ${ev.seq} redelivery check: ${res?.error?.code ?? res?.status}; inserting anyway (find_clip_by_path still dedupes)`);
    }
  }

  // B1: a repeat of a rejected seq. Returns "skip" (not yet due) or the deliverAck() result.
  async function repeatRejected(ev) {
    const r = rejected.get(ev.seq);
    if (now() < r.nextAt) return "skip";
    pendingAck = { seq: ev.seq, body: r.body, summary: r.summary };
    log("WARN", `seq ${ev.seq} redelivered after ACK_REJECTED; re-sending the stored ${r.body.status} ack (no Live call)`);
    return deliverAck();
  }

  async function handleBatch(res) {
    const seen = new Set();
    batchSeqs = [...new Set(res.events.map((e) => e?.seq).filter((s) => Number.isInteger(s)))].sort((a, b) => a - b);
    batchHandled = new Set();
    let skippedOnly = res.events.length > 0;
    try {
      for (const ev of res.events) {
        if (!running) return;
        const env = validateEnvelope(ev);
        if (env) {
          if (ev && ev.type === "capture.insert" && Number.isInteger(ev.seq) && ev.seq >= 1 && res.lease === "inserter") {
            queueAck(ev, { status: "failed", error: env }, uiSummary(ev));
            if (!(await deliverAck())) return;
            markHandled(ev.seq);
          } else {
            log("ERROR", `skipping malformed event: ${env.message}`);
            emit("onError", { code: "INVALID_EVENT", message: env.message });
            if (Number.isInteger(ev?.seq)) markHandled(ev.seq);
          }
          skippedOnly = false;
          continue;
        }
        if (seen.has(ev.seq)) { log("WARN", `seq ${ev.seq} twice in one batch; handled once`); continue; }
        seen.add(ev.seq);
        if (ev.type === "review.changed") {
          emit("onReviewChanged", { seq: ev.seq, capture_id: ev.payload?.capture_id ?? ev.capture_id });
          markHandled(ev.seq);
          skippedOnly = false;
          continue;
        }
        if (ev.type === "capture.insert") {
          if (res.lease !== "inserter") {      // V01: an observer never inserts
            log("ERROR", `observer received capture.insert seq ${ev.seq}; ignored`);
            emit("onError", { code: "OBSERVER_GOT_INSERT", message: `seq ${ev.seq} ignored (not the lease holder)` });
            continue;
          }
          if (rejected.has(ev.seq)) {
            const r = await repeatRejected(ev);
            if (r === "skip") { markHandled(ev.seq); continue; }
            skippedOnly = false;
            if (!r) return;
            continue;
          }
          skippedOnly = false;
          await handleInsert(ev);
          if (pendingAck) {
            const seq = pendingAck.seq;
            if (!(await deliverAck())) return;   // A9: stop until the ack lands
            markHandled(seq);
          }
          if (mode === "observer") return;     // lease lost on that ack: run nothing more
          continue;
        }
        // A14 + cross-feature ruling: never acked; the device's watermark moves past it.
        log("WARN", `unknown event type ${JSON.stringify(ev.type)} seq ${ev.seq} ignored`);
        emit("onWarning", { code: "UNKNOWN_EVENT_TYPE", seq: ev.seq, type: ev.type });
        markHandled(ev.seq);
        skippedOnly = false;
      }
    } finally {
      settleWatermark(res);
    }
    // B1: the batch held only rejected seqs that are not due yet: wait for the earliest step, don't spin.
    if (skippedOnly && rejected.size) {
      const next = Math.min(...[...rejected.values()].map((r) => r.nextAt));
      await sleep(Math.max(0, next - now()), abort.signal);
    }
  }

  async function refreshHealth() {
    healthDue = false;
    try {
      const h = await client.health({ signal: abort.signal });
      if (h && typeof h.library_root === "string" && h.library_root.startsWith("/")) {
        try { libraryRoot = await fsx.realpath(h.library_root); } catch { libraryRoot = h.library_root; }
      } else if (!warnedNoRoot) {
        warnedNoRoot = true;
        log("WARN", "/health has no library_root: clip paths are checked only for absolute, no '..', .wav (A13 gap)");
      }
    } catch { healthDue = true; }
  }

  async function maybeTakeOver() {
    lastStatusCheck = now();
    try {
      const s = await client.status({ signal: abort.signal });
      const h = s?.inserter;
      const ttl = typeof h?.ttl_s === "number" && h.ttl_s > 0 ? h.ttl_s : leaseTtlS ?? cfg.holderSilenceS;
      if (!h || h.instance === instance || !(h.last_seen_s <= ttl)) {
        log("INFO", `taking the inserter lease (holder ${h ? h.instance + " silent " + h.last_seen_s + " s" : "none"})`);
        mode = "inserter";
      }
    } catch (e) { log("DEBUG", `status check failed: ${e.message}`); }
  }

  async function loop() {
    setStatus(STATUS.STARTING);
    log("INFO", `instance ${instance}${label ? " (device " + label + ")" : ""} ${VERSION}`);
    while (running) {
      try {
        if (pendingAck) {
          if (!(await deliverAck())) { await backoff(); continue; }
          backoffIdx = 0;
        }
        for (const r of lom.takeLateResults?.() ?? []) emit("onLateResult", r);
        let hung = lom.hung?.() ?? false;
        if (hung) {
          if (now() - lastPing >= cfg.pingEveryMs) { lastPing = now(); lom.ping?.(); }
          if (lom.resetIfStale?.(cfg.hungResetMs)) hung = false;
        }
        if (mode === "observer" && now() - lastStatusCheck >= cfg.observerCheckMs) await maybeTakeOver();
        const role = mode === "inserter" && !hung ? "inserter" : "observer";
        let res;
        try {
          counters.polls++;
          res = await client.poll({ role, instance, after: role === "inserter" ? afterInserter : afterObserver,
            timeout: quick || hung ? 0 : cfg.pollTimeoutS, signal: abort.signal });
        } catch (e) {
          if (!running) break;
          counters.poll_errors++;
          quick = true;
          setStatus(STATUS.DOWN, e.message);
          await backoff();
          continue;
        }
        backoffIdx = 0;
        quick = false;
        if (typeof res.ttl_s === "number" && res.ttl_s > 0) leaseTtlS = res.ttl_s;   // F6b: the lease TTL from the service
        if (hung) setStatus(STATUS.ERROR, "Live executor not responding: reload the device");
        else if (res.lease === "inserter") setStatus(STATUS.OK);
        else {
          if (role === "inserter") { mode = "observer"; lastStatusCheck = now(); }
          setStatus(STATUS.OBSERVER);
          // F14 C1: the service ends a parked observer poll as soon as the lease is free (release or TTL
          // expiry) and says so: take over on the next poll, not at the next /status check.
          if (res.lease_free === true && !hung && mode === "observer") {
            log("INFO", "taking the inserter lease (the service reports it free)");
            mode = "inserter";
            quick = true;   // that first inserter poll returns at once, so the status dot turns ok now
          }
        }
        if (healthDue) await refreshHealth();
        await handleBatch(res);
        if (hung) await sleep(Math.min(1000, cfg.pollTimeoutS * 1000), abort.signal);   // observer polls at timeout 0
      } catch (e) {     // F09: never die silently
        log("ERROR", `loop: ${e?.stack ?? e}`);
        emit("onError", { code: "LOOP_ERROR", message: String(e?.message ?? e) });
        setStatus(STATUS.ERROR, String(e?.message ?? e));
        await backoff();
      }
    }
    setStatus(STATUS.STOPPED);
  }

  function retry(captureId) {
    return client.redeliver(captureId, true);
  }

  return {
    instance,
    label,
    client,
    start() {
      if (running) return loopPromise;
      running = true;
      abort = new AbortController();
      loopPromise = loop();
      return loopPromise;
    },
    async stop() {
      running = false;
      abort?.abort();
      await loopPromise;
      // F6b: release AFTER the poll is aborted, so a parked poll cannot renew it. Never throws:
      // if the service is down the TTL frees the lease.
      if (mode === "inserter" && typeof client.releaseLease === "function") {
        try { await client.releaseLease(instance); log("INFO", "inserter lease released"); }
        catch (e) { log("WARN", `lease release failed (the TTL frees it): ${e?.message ?? e}`); }
      }
    },
    // best effort from the crash handler: fire-and-forget, never throws
    releaseLeaseNow() {
      try { client.releaseLease?.(instance)?.catch?.(() => {}); } catch { /* TTL frees it */ }
    },
    // F14 hook. Replaces the previous handlers; returns an unregister function. Handlers are called
    // fire-and-forget: a throw or a never-settling promise cannot block or stop the loop.
    // Alerts arrive on onError ({code: LEASE_LOST | ACK_REJECTED | OBSERVER_GOT_INSERT | INVALID_EVENT | LOOP_ERROR}).
    registerUi(handlers) {
      const h = handlers && typeof handlers === "object" ? handlers : {};
      ui = h;
      if (status) emit("onStatus", { status, detail: null });
      return () => { if (ui === h) ui = {}; };
    },
    retry,
    takeOver() { mode = "inserter"; },
    // For F14 Apply (S5): same lock as inserts, refused while the executor is hung.
    exec(req) {
      if (lom.hung?.()) return Promise.resolve({ id: req?.id, status: "failed", not_sent: true,
        error: { code: "EXECUTOR_BUSY", message: "Live executor not responding; reload the device" } });
      return exclusive(() => lom.exec(req, cfg.opTimeoutMs));
    },
    state: () => ({ status, mode, afterInserter, afterObserver, pendingAck: pendingAck && { seq: pendingAck.seq, status: pendingAck.body.status },
      rejected: [...rejected.keys()], hung: lom.hung?.() ?? false, busy: execBusy, libraryRoot, leaseTtlS,
      counters: JSON.parse(JSON.stringify(counters)) }),
  };
}

// ---------------------------------------------------------------- process lifecycle (A16, R03)
// uncaughtException: post to the Max console, report "stopped", exit 1 so the patcher restarts Node (F14).
export function installCrashHandlers(proc, { post, onFatal = () => {}, exitDelayMs = 50 }) {
  proc.on("uncaughtException", (e) => {
    post("ERROR", `uncaught: ${e?.stack ?? e}`);
    try { onFatal(e); } finally { setTimeout(() => proc.exit(1), exitDelayMs); }
  });
  proc.on("unhandledRejection", (e) => { post("ERROR", `unhandled rejection: ${e?.stack ?? e}`); });
}

// ---------------------------------------------------------------- Node for Max entry
function isMain() {
  try { return process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; }
}

export async function startInMax() {
  let Max;
  try { Max = (await import("max-api")).default; } catch {
    console.error("main.mjs runs inside Node for Max ([node.script main.mjs]); max-api is not available here");
    process.exit(2);
  }
  const post = (level, msg) => { if (level !== "DEBUG") Max.post(`[crate-capture ${level}] ${msg}`); };
  let brainRef = null;
  installCrashHandlers(process, { post, onFatal: () => { brainRef?.releaseLeaseNow(); Max.outlet("status", STATUS.STOPPED); } });
  post("INFO", `boot ${VERSION} node ${process.version} pid ${process.pid}`);   // A15
  const { instance, label } = bootIdentity();
  Max.outlet("instance", instance, label);
  const lom = createLomBridge((json) => Max.outlet("exec", json), { log: post, ping: () => Max.outlet("lom", "ping") });
  const sink = {
    onStatus: ({ status }) => Max.outlet("status", status),
    "*": (name, arg) => { if (typeof arg?.retry === "function") { const { retry, ...rest } = arg; arg = rest; } Max.outlet("ui", name, JSON.stringify(arg)); },
  };
  const brain = createBrain({ client: createClient({ baseUrl: process.env.CRATE_CAPTURE_URL || DEFAULT_BASE }), lom, instance, label, log: post, sink });
  // F14 (ui.mjs, same Node process) reads the brain from this global and calls registerUi().
  globalThis.crateCaptureBrain = brain;
  brainRef = brain;
  try { (await import("./ui.mjs")).attachToMax({ Max, brain, post }); } catch (e) { post("ERROR", `panel (F14) not loaded: ${e?.stack ?? e}`); }
  Max.addHandler("/lom/result", (...a) => lom.onResult(a.join(" ")));
  Max.addHandler("/lom/log", (...a) => lom.onLog(a.join(" ")));
  Max.addHandler("retry", (id) => brain.retry(String(id)).catch((e) => post("ERROR", `retry ${id}: ${e.message}`)));
  Max.addHandler("takeover", () => brain.takeOver());
  Max.addHandler("stop", () => brain.stop());
  Max.addHandler("start", () => brain.start());
  const bye = async () => { await brain.stop(); process.exit(0); };
  process.on("SIGTERM", bye);
  process.on("SIGINT", bye);
  brain.start();
}

if (isMain()) startInMax();
