// crate-capture device brain (F8): HTTP client for the local service (/v1, spec §3.1).
// Node 18+ global fetch. No Origin header is sent (Node fetch never adds one).

export const DEFAULT_BASE = "http://127.0.0.1:47823/v1";

// Network-level failure: refused, reset, aborted by our own timeout, unreadable body.
export class ServiceDown extends Error {
  constructor(message, cause) { super(message); this.name = "ServiceDown"; this.cause = cause; }
}
// The service answered with a non-2xx status (error/1 body when it parses).
export class ServiceError extends Error {
  constructor(status, code, message, retryable) {
    super(`${status} ${code}: ${message}`);
    this.name = "ServiceError"; this.status = status; this.code = code; this.retryable = retryable;
  }
}

export function createClient({ baseUrl = DEFAULT_BASE, fetch: fetchImpl = globalThis.fetch, timeoutMs = 10000 } = {}) {
  const base = baseUrl.replace(/\/+$/, "");

  async function request(method, path, { body, query, timeout = timeoutMs, signal } = {}) {
    const url = new URL(base + path);
    if (query) for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(new Error(`timeout after ${timeout} ms`)), timeout);
    const onOuter = () => ctl.abort(signal.reason ?? new Error("aborted"));
    if (signal) { if (signal.aborted) onOuter(); else signal.addEventListener("abort", onOuter, { once: true }); }
    let res, text;
    try {
      res = await fetchImpl(url, {
        method,
        headers: body !== undefined ? { "content-type": "application/json" } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: ctl.signal,
      });
      text = await res.text();
    } catch (e) {
      throw new ServiceDown(`${method} ${path}: ${e?.message ?? e}`, e);
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onOuter);
    }
    let json = null;
    try { json = text.length ? JSON.parse(text) : null; } catch { json = undefined; }
    if (!res.ok) {
      const err = json && typeof json === "object" ? json.error : null;
      throw new ServiceError(res.status, err?.code ?? `HTTP_${res.status}`, err?.message ?? text.slice(0, 200),
        typeof err?.retryable === "boolean" ? err.retryable : res.status >= 500);
    }
    if (json === undefined) throw new ServiceDown(`${method} ${path}: response is not JSON`);
    return json;
  }

  return {
    baseUrl: base,
    request,
    // Long-poll. The client timeout is the server timeout + 10 s, so an empty 25 s poll is not an error (B02).
    async poll({ role, instance, after = 0, timeout = 25, signal }) {
      const r = await request("GET", "/events", { query: { role, instance, after, timeout }, timeout: (timeout + 10) * 1000, signal });
      if (!r || typeof r !== "object" || !Array.isArray(r.events)) throw new ServiceDown("GET /events: body has no events array");
      if (r.lease !== "inserter" && r.lease !== "observer") throw new ServiceDown(`GET /events: bad lease ${JSON.stringify(r.lease)}`);
      return r;
    },
    ack: (seq, body, opts = {}) => request("POST", `/events/${encodeURIComponent(seq)}/ack`, { body, ...opts }),
    status: (opts) => request("GET", "/status", opts),
    health: (opts) => request("GET", "/health", opts),
    // for F14 (panel); thin wrappers so the panel never builds URLs itself
    captures: (query, opts = {}) => request("GET", "/captures", { query, ...opts }),
    redeliver: (captureId, force = true) => request("POST", `/captures/${encodeURIComponent(captureId)}/redeliver`, { body: { force } }),
    dismiss: (captureId) => request("POST", `/captures/${encodeURIComponent(captureId)}/dismiss`, { body: {} }),
    review: (body) => request("POST", "/reviews", { body }),
    analyze: (body) => request("POST", "/analyze", { body, timeout: 70000 }),
    // F6b: give the inserter lease back on a clean shutdown, so the next Node boot inserts at once.
    releaseLease: (instance, opts = {}) => request("POST", "/lease/release", { body: { instance }, timeout: 2000, ...opts }),
  };
}
