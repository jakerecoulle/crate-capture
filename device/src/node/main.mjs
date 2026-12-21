// crate-capture device brain (F8), run by Node for Max: [node.script main.mjs @autostart 1].
// Spec §3.3 and §5 (Node side); rulings .team/design/wave2-rulings.md F8 A1-A16.
//
// Loop: long-poll /v1/events as the inserter -> plan (plan.mjs) -> lom.js executor -> readback -> ack.
//   * one op list at a time, and no poll while it runs (A10)
//   * ack only after the executor's result, which ends with the readback op
//   * a pending ack blocks inserter polling until it lands (A9)
//   * stale (or missing stale, A7) -> ack inboxed, no Live call
//   * lease "observer" -> never run ops; poll as observer; take over when /status shows the holder silent
//   * service errors -> backoff 1, 2, 5, 10 s; status dot: ok | observer | service down | error
// Max messages (when max-api is present):
//   in : /lom/result <json>   (from [v8 lom.js])   retry <capture_id>   takeover   stop   start
//   out: exec <json> (to lom.js)   status <s>   ui <json>   instance <uuid>
import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { createClient, DEFAULT_BASE, ServiceDown, ServiceError } from "./client.mjs";
import { planInsert, validateEnvelope, validateInsert, validateRequest, uiSummary } from "./plan.mjs";

export const VERSION = "f8-1";
export const STATUS = Object.freeze({ STARTING: "starting", OK: "ok", OBSERVER: "observer", DOWN: "service down",
  ERROR: "error", STOPPED: "stopped" });
export const DEFAULTS = Object.freeze({
  baseUrl: DEFAULT_BASE,
  pollTimeoutS: 25,
  opTimeoutMs: 15000,            // §5: 15 s per op list
  backoffMs: [1000, 2000, 5000, 10000],
  observerCheckMs: 30000,        // how often an observer looks at /status for a silent holder
  holderSilenceS: 60,            // §3.3: a holder silent > 60 s loses the lease
  ackTimeoutMs: 10000,
  errorMessageMax: 500,
});
export const INSTANCE_FILE = path.join(os.homedir(), "Library", "Application Support", "crate-capture", "device-id");
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// ---------------------------------------------------------------- instance id (A11)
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
  } catch { /* read-only home: the id lives for this process only */ }
  return id;
}

// ---------------------------------------------------------------- lom.js bridge
// send(json) delivers "exec <json>" to lom.js; lom.js answers "/lom/result <json>" -> onResult(json).
// exec() never sends a request that fails validateRequest (missing id/mode, '..' paths).
// After a timeout the executor counts as hung until that request's late result arrives (A8).
export function createLomBridge(send, { log = () => {} } = {}) {
  const pending = new Map();   // id -> {resolve, timer}
  const hung = new Set();      // ids that timed out and have not answered yet
  let lateResults = [];
  return {
    exec(req, timeoutMs) {
      const bad = validateRequest(req);
      if (bad) return Promise.resolve({ id: req?.id, status: "failed", error: bad, not_sent: true });
      if (pending.has(req.id) || hung.has(req.id)) {
        return Promise.resolve({ id: req.id, status: "failed", error: { code: "INVALID_REQUEST", message: "request id in use" }, not_sent: true });
      }
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          pending.delete(req.id);
          hung.add(req.id);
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
    hung: () => hung.size > 0,
    takeLateResults() { const r = lateResults; lateResults = []; return r; },
    reset() { hung.clear(); },    // device reload: lom.js state is gone
  };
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
  client, lom, instance, config = {}, fsx = realFs, log: logFn, now = () => Date.now(), sink = null,
} = {}) {
  if (!client || !lom || !instance) throw new Error("createBrain needs client, lom and instance");
  const cfg = { ...DEFAULTS, ...config };
  const log = logFn ?? ((level, msg) => { if (level !== "DEBUG") console.error(`[crate-capture ${level}] ${msg}`); });
  let ui = {};
  let uiErrAt = 0;
  let running = false;
  let loopPromise = null;
  let abort = null;
  let status = null;
  let mode = "inserter";            // what we ask for; the service decides the lease
  let afterInserter = 0;            // highest seq the service accepted from us (a hint only, §3.3)
  let afterObserver = 0;
  let lastStatusCheck = 0;
  let backoffIdx = 0;
  let pendingAck = null;            // {seq, body, summary}
  let libraryRoot = null;
  let attempt = 0;
  let quick = true;                 // first poll after boot or an error returns at once, so the status dot is right
  const counters = { polls: 0, poll_errors: 0, acks: {}, ack_errors: 0, ops_sent: 0 };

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
    status = s;
    log("INFO", `status ${s}${detail ? " (" + detail + ")" : ""}`);
    emit("onStatus", { status: s, detail: detail ?? null });
  }
  async function backoff() {
    const ms = cfg.backoffMs[Math.min(backoffIdx, cfg.backoffMs.length - 1)];
    backoffIdx++;
    await sleep(ms, abort.signal);
  }

  // ---- acks
  function queueAck(ev, body, summary) {
    const full = { instance, ...body };
    if (full.error) full.error = { code: full.error.code, message: String(full.error.message ?? "").slice(0, cfg.errorMessageMax) };
    pendingAck = { seq: ev.seq, body: full, summary };
  }
  // true: done (accepted or dropped for good); false: retry later
  async function deliverAck() {
    const { seq, body, summary } = pendingAck;
    try {
      await client.ack(seq, body, { timeout: cfg.ackTimeoutMs, signal: abort.signal });
      counters.acks[body.status] = (counters.acks[body.status] ?? 0) + 1;
      pendingAck = null;
      if (seq > afterInserter) afterInserter = seq;
      log("INFO", `ack ${seq} ${body.status}${body.error ? " " + body.error.code : ""}`);
      emit("onAck", { seq, status: body.status, error: body.error ?? null, summary });
      return true;
    } catch (e) {
      counters.ack_errors++;
      if (e instanceof ServiceError && !e.retryable && e.status < 500) {
        pendingAck = null;
        const code = e.code;
        log("ERROR", `ack ${seq} ${body.status} rejected: ${e.message}`);
        emit("onAckRejected", { seq, status: body.status, code, message: e.message, summary });
        if (e.status === 409 && /LEASE/i.test(code)) {
          // another instance holds the lease now (V06): it will get this event again
          mode = "observer"; lastStatusCheck = now();
          emit("onError", { code: "LEASE_LOST", message: "Another Live instance took over inserting captures" });
        } else if (e.status === 404 || e.status === 409) {
          if (seq > afterInserter) afterInserter = seq;   // purged, or already acked with another status
        }
        return true;
      }
      log("WARN", `ack ${seq} not delivered, will retry: ${e.message}`);
      setStatus(STATUS.DOWN, "ack pending");
      return false;
    }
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
    const plan = planInsert(ev, { clipPath: real, attempt: ++attempt });
    if (!plan.ok) return fail(plan.error.code, plan.error.message);
    counters.ops_sent++;
    const res = await lom.exec(plan.request, cfg.opTimeoutMs);
    if (res.timed_out) {
      setStatus(STATUS.ERROR, "Live executor not responding");
      return fail(res.error.code, res.error.message);
    }
    const rb = res.readback && typeof res.readback === "object" && !Array.isArray(res.readback) ? res.readback : null;
    if (res.status === "inserted" || res.status === "duplicate") {
      const why = await verifyReadback(rb, real);
      if (why) return fail("READBACK_MISMATCH", `lom.js said ${res.status} but ${why}`, rb ? { readback: rb } : {});
      queueAck(ev, { status: res.status, readback: rb }, summary);
      emit("onInserted", { ...summary, status: res.status, readback: rb });
      return;
    }
    const err = res.error && typeof res.error.code === "string" && /^[A-Z][A-Z0-9_]+$/.test(res.error.code)
      ? res.error : { code: "OP_FAILED", message: `lom.js status ${JSON.stringify(res.status)} ${JSON.stringify(res.error ?? null)}` };
    return fail(err.code, err.message ?? "", rb ? { readback: rb } : {});
  }

  // Ack inserted/duplicate only with a readback whose every check passed and whose file is ours (A6).
  async function verifyReadback(rb, real) {
    if (!rb) return "the readback is missing";
    if (!Array.isArray(rb.checks) || rb.checks.length === 0) return "the readback has no checks";
    const failed = rb.checks.filter((c) => !c || c.ok !== true);
    if (failed.length) return "readback checks failed: " + failed.map((c) => c?.name).join(", ");
    if (typeof rb.file_path !== "string") return "the readback has no file_path";
    if (rb.file_path !== real) {
      let rp = null;
      try { rp = await fsx.realpath(rb.file_path); } catch { /* compare as given */ }
      if (rp !== real) return `file_path ${rb.file_path} is not ${real}`;
    }
    return null;
  }

  async function handleBatch(res) {
    const seen = new Set();
    for (const ev of res.events) {
      if (!running) return;
      const env = validateEnvelope(ev);
      if (env) {
        if (ev && ev.type === "capture.insert" && Number.isInteger(ev.seq) && ev.seq >= 1 && res.lease === "inserter") {
          queueAck(ev, { status: "failed", error: env }, uiSummary(ev));
          if (!(await deliverAck())) return;
        } else {
          log("ERROR", `skipping malformed event: ${env.message}`);
          emit("onError", { code: "INVALID_EVENT", message: env.message });
        }
        continue;
      }
      if (seen.has(ev.seq)) { log("WARN", `seq ${ev.seq} twice in one batch; handled once`); continue; }
      seen.add(ev.seq);
      if (ev.type === "review.changed") {
        emit("onReviewChanged", { seq: ev.seq, capture_id: ev.payload?.capture_id ?? ev.capture_id });
        if (res.lease === "inserter") { if (ev.seq > afterInserter && !pendingAck) afterInserter = ev.seq; }
        else if (ev.seq > afterObserver) afterObserver = ev.seq;
        continue;
      }
      if (ev.type === "capture.insert") {
        if (res.lease !== "inserter") {      // V01: an observer never inserts
          log("ERROR", `observer received capture.insert seq ${ev.seq}; ignored`);
          emit("onError", { code: "OBSERVER_GOT_INSERT", message: `seq ${ev.seq} ignored (not the lease holder)` });
          continue;
        }
        await handleInsert(ev);
        if (pendingAck && !(await deliverAck())) return;   // A9: stop until the ack lands
        if (mode === "observer") return;                    // lease lost on that ack: run nothing more
        continue;
      }
      // A14: ack.v1 has no "ignored" status, so unknown types are not acked; F6 moves the cursor past them.
      log("WARN", `unknown event type ${JSON.stringify(ev.type)} seq ${ev.seq} ignored`);
      emit("onWarning", { code: "UNKNOWN_EVENT_TYPE", seq: ev.seq, type: ev.type });
      if (res.lease === "inserter") { if (ev.seq > afterInserter && !pendingAck) afterInserter = ev.seq; }
      else if (ev.seq > afterObserver) afterObserver = ev.seq;
    }
  }

  async function maybeTakeOver() {
    lastStatusCheck = now();
    try {
      const s = await client.status({ signal: abort.signal });
      const h = s?.inserter;
      if (!h || h.instance === instance || !(h.last_seen_s <= cfg.holderSilenceS)) {
        log("INFO", `taking the inserter lease (holder ${h ? h.instance + " silent " + h.last_seen_s + " s" : "none"})`);
        mode = "inserter";
      }
    } catch (e) { log("DEBUG", `status check failed: ${e.message}`); }
  }

  async function loop() {
    setStatus(STATUS.STARTING);
    try {
      const h = await client.health({ signal: abort.signal });
      if (h && typeof h.library_root === "string" && h.library_root.startsWith("/")) {
        try { libraryRoot = await fsx.realpath(h.library_root); } catch { libraryRoot = h.library_root; }
      }
    } catch { /* service down at boot: the poll loop reports it */ }
    while (running) {
      try {
        if (pendingAck) {
          if (!(await deliverAck())) { await backoff(); continue; }
          backoffIdx = 0;
        }
        for (const r of lom.takeLateResults?.() ?? []) emit("onLateResult", r);
        const hung = lom.hung?.() ?? false;
        if (mode === "observer" && now() - lastStatusCheck >= cfg.observerCheckMs) await maybeTakeOver();
        const role = mode === "inserter" && !hung ? "inserter" : "observer";
        let res;
        try {
          counters.polls++;
          res = await client.poll({ role, instance, after: role === "inserter" ? afterInserter : afterObserver,
            timeout: quick ? 0 : cfg.pollTimeoutS, signal: abort.signal });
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
        if (hung) setStatus(STATUS.ERROR, "Live executor not responding: reload the device");
        else if (res.lease === "inserter") setStatus(STATUS.OK);
        else {
          if (role === "inserter") { mode = "observer"; lastStatusCheck = now(); }
          setStatus(STATUS.OBSERVER);
        }
        await handleBatch(res);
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
    },
    // F14 hook. Replaces the previous handlers; returns an unregister function. Handlers are called
    // fire-and-forget: a throw or a never-settling promise cannot block or stop the loop.
    registerUi(handlers) {
      const h = handlers && typeof handlers === "object" ? handlers : {};
      ui = h;
      if (status) emit("onStatus", { status, detail: null });
      return () => { if (ui === h) ui = {}; };
    },
    retry,
    takeOver() { mode = "inserter"; },
    // For F14 Apply: same executor, same one-at-a-time queue inside lom.js.
    exec: (req) => lom.exec(req, cfg.opTimeoutMs),
    state: () => ({ status, mode, afterInserter, afterObserver, pendingAck: pendingAck && { seq: pendingAck.seq, status: pendingAck.body.status },
      hung: lom.hung?.() ?? false, libraryRoot, counters: JSON.parse(JSON.stringify(counters)) }),
  };
}

// ---------------------------------------------------------------- Node for Max entry
function isMain() {
  try { return process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; }
}

async function startInMax() {
  let Max;
  try { Max = (await import("max-api")).default; } catch {
    console.error("main.mjs runs inside Node for Max ([node.script main.mjs]); max-api is not available here");
    process.exit(2);
  }
  const post = (level, msg) => { if (level !== "DEBUG") Max.post(`[crate-capture ${level}] ${msg}`); };
  process.on("uncaughtException", (e) => { post("ERROR", `uncaught: ${e?.stack ?? e}`); Max.outlet("status", STATUS.STOPPED); setTimeout(() => process.exit(1), 50); });
  process.on("unhandledRejection", (e) => { post("ERROR", `unhandled rejection: ${e?.stack ?? e}`); });
  post("INFO", `boot ${VERSION} node ${process.version} pid ${process.pid}`);   // A15
  const instance = loadInstanceId();
  Max.outlet("instance", instance);
  const lom = createLomBridge((json) => Max.outlet("exec", json), { log: post });
  const sink = {
    onStatus: ({ status }) => Max.outlet("status", status),
    "*": (name, arg) => { if (typeof arg?.retry === "function") { const { retry, ...rest } = arg; arg = rest; } Max.outlet("ui", name, JSON.stringify(arg)); },
  };
  const brain = createBrain({ client: createClient({ baseUrl: process.env.CRATE_CAPTURE_URL || DEFAULT_BASE }), lom, instance, log: post, sink });
  // F14 (ui.mjs, same Node process) imports nothing from here; it reads the brain from this global and calls registerUi().
  globalThis.crateCaptureBrain = brain;
  Max.addHandler("/lom/result", (...a) => lom.onResult(a.join(" ")));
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
