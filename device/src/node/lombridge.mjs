// Node <-> lom.js over the device's exec channel. exec(req, timeoutMs) -> Promise<result>; a timeout resolves
// {timed_out:true} (the caller turns it into LIVE_BUSY). A late result for a timed-out id is logged and dropped:
// the next attempt uses a new id, and find_arrangement_clip_by_path catches a late insert as "duplicate".
const TIMED_OUT_TTL_MS = 10 * 60 * 1000;   // #145: forget a timed-out id after 10 min (its late result is moot)

export function createLomBridge(send, { log = () => {}, abort = () => {}, graceMs = 5000, now = Date.now } = {}) {
  const pending = new Map();
  const timedOut = new Map();   // id -> when Node gave up
  const prune = () => { const t = now(); for (const [id, at] of timedOut) if (t - at > TIMED_OUT_TTL_MS) timedOut.delete(id); };
  return {
    // req.expires_at = now + timeoutMs: past it lom.js starts no further Live change for the request (it checks
    // before each mutating op; EXPIRED). Node waits timeoutMs + graceMs for the answer, then sends "abort <id>"
    // so a request still queued in lom.js never inserts late.
    exec(req, timeoutMs = 10000) {
      req = { ...req, expires_at: Date.now() + timeoutMs };
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          pending.delete(req.id); prune(); timedOut.set(req.id, now());
          try { abort(req.id); } catch { /* best effort */ }
          resolve({ id: req.id, status: "error", timed_out: true, error: { code: "LIVE_BUSY", message: `no answer from lom.js within ${timeoutMs} ms` } });
        }, timeoutMs + graceMs);
        pending.set(req.id, { resolve, timer });
        try { send(JSON.stringify(req)); } catch (e) {
          clearTimeout(timer); pending.delete(req.id);
          resolve({ id: req.id, status: "error", error: { code: "LIVE_ERROR", message: `send failed: ${e?.message ?? e}` } });
        }
      });
    },
    onResult(json) {
      let res;
      try { res = typeof json === "string" ? JSON.parse(json) : json; } catch (e) { log("ERROR", `unparseable /lom/result: ${e}`); return; }
      const p = pending.get(res?.id);
      if (p) { clearTimeout(p.timer); pending.delete(res.id); p.resolve(res); return; }
      if (timedOut.delete(res?.id)) log("WARN", `late lom.js result for ${res.id}: ${res.status}`);
    },
    pending: () => pending.size,
    timedOutCount: () => timedOut.size,
  };
}
