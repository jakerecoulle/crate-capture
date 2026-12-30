// The device's HTTP server (B1), contracts/drop-v2.md. Binds 127.0.0.1 only.
//   GET  /v2/status        -> getStatus()
//   POST /v2/drops         -> ingest(drop), synchronous; body streamed to <incoming>/<id>.<n>.part (cap 200 MB)
//   GET  /v2/drops/{id}    -> 200 final | 202 in flight | last error | 404
//   OPTIONS *              -> CORS preflight for accepted extension origins
//   GET /pair, POST /pair/* -> the local pairing page (pair.mjs), with its own same-origin + token rules
//   GET /report, POST /report/send -> "Report a problem" (report.mjs), same rules as /pair
// Host must be exactly 127.0.0.1:<port>. http(s) Origins are refused everywhere; POST needs an extension Origin,
// or (#203) no Origin plus the per-install X-Crate-Helper-Token (Mac Capture, helper_token.mjs).
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { errorBody } from "./errors.mjs";
import { checkPairRequest } from "./pair.mjs";
import { HELPER_HEADER, tokenMatches } from "./helper_token.mjs";

export const DEFAULT_PORT = 47823;
export const MAX_BYTES = 200 * 1024 * 1024;
const EXT_ORIGIN = /^chrome-extension:\/\/[a-p]{32}$/;
const ID_RE = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;
const ALLOW_HEADERS = "Content-Type, X-Drop-Id, X-Drop-Name, X-Drop-Source, X-Drop-At";

export class PortInUseError extends Error {
  constructor(port) {
    super(`Port ${port} busy: another Crate Capture or app. Run make doctor.`);
    this.code = "PORT_IN_USE"; this.port = port;
  }
}

export function checkRequest({ method, host, origin, helperToken: sent }, { port, allowedOrigins = [], helperToken = null }) {
  if (host !== `127.0.0.1:${port}`) return { ok: false, why: `bad Host ${host}` };
  const noOrigin = origin === undefined || origin === "";
  if (sent !== undefined) {
    // Native helper: never with an Origin (a browser always sends one), and only with this install's token.
    if (!noOrigin) return { ok: false, why: "helper token with an Origin" };
    if (!helperToken) return { ok: false, why: "helper token sent, but this device has none" };
    if (!tokenMatches(sent, helperToken)) return { ok: false, why: "wrong helper token" };
    return { ok: true, helper: true };
  }
  if (noOrigin) {
    return method === "GET" ? { ok: true } : { ok: false, why: "missing Origin" };
  }
  if (!EXT_ORIGIN.test(origin)) return { ok: false, why: `Origin ${origin} refused` };
  if (allowedOrigins.length && !allowedOrigins.includes(origin)) return { ok: false, why: `Origin ${origin} not in allowed_origins` };
  return { ok: true, extOrigin: origin };
}

export function createDropServer({
  ingest, getStatus, port = DEFAULT_PORT, maxBytes = MAX_BYTES, allowedOrigins = [], incomingDir, log = () => {}, pairPage = null, reportPage = null,
  helperToken = null,
}) {
  let seq = 0;
  let boundPort = port;

  function send(res, code, body, extOrigin) {
    const h = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
    if (extOrigin) { h["Access-Control-Allow-Origin"] = extOrigin; h.Vary = "Origin"; }
    res.writeHead(code, h);
    res.end(JSON.stringify(body));
  }
  const fail = (res, id, code, extOrigin, detail) => { const e = errorBody(id, code, detail); send(res, e.http, e.body, extOrigin); };
  // Read (and drop) the body first, so the client sees the answer and not a broken pipe. Bodies are capped.
  const refuse = (res, req, id, code, ext) => {
    let n = 0;
    const answer = () => { if (!res.headersSent) fail(res, id, code, ext); };
    req.on("data", (c) => { n += c.length; if (n > maxBytes) { res.setHeader("Connection", "close"); answer(); req.destroy(); } });
    req.on("end", answer);
    req.on("error", () => {});
    req.resume();
  };
  // Over the cap by Content-Length: answer at once and close; never read 200 MB just to refuse it.
  const refuseNow = (res, req, id, code, ext) => { res.setHeader("Connection", "close"); fail(res, id, code, ext); res.on("finish", () => req.destroy()); };

  async function handlePost(req, res, ext, helper) {
    const id = String(req.headers["x-drop-id"] ?? "");
    if (!ID_RE.test(id)) return refuse(res, req, id, "BAD_REQUEST", ext);
    let title = String(req.headers["x-drop-name"] ?? "");
    try { title = decodeURIComponent(title); } catch { /* keep raw */ }
    const source = String(req.headers["x-drop-source"] ?? "chrome");
    // "mac" only from the native helper, and the helper only sends "mac"
    if (helper ? source !== "mac" : source !== "chrome" && source !== "phone") return refuse(res, req, id, "BAD_REQUEST", ext);
    const atRaw = req.headers["x-drop-at"];
    const at = atRaw === undefined || atRaw === "" ? null : Number(atRaw);
    if (at !== null && !Number.isFinite(at)) return refuse(res, req, id, "BAD_REQUEST", ext);
    const len = Number(req.headers["content-length"] ?? NaN);
    if (Number.isFinite(len) && len > maxBytes) return refuseNow(res, req, id, "TOO_LARGE", ext);
    fs.mkdirSync(incomingDir, { recursive: true });
    const part = path.join(incomingDir, `${id}.${++seq}.part`);
    let got = 0, tooBig = false;
    try {
      await new Promise((resolve, reject) => {
        const out = fs.createWriteStream(part);
        req.on("data", (c) => {
          got += c.length;
          if (got > maxBytes && !tooBig) { tooBig = true; req.unpipe(out); out.end(); req.resume(); resolve(); }
        });
        req.on("aborted", () => reject(new Error("client aborted")));
        out.on("error", reject);
        out.on("finish", resolve);
        req.pipe(out);
      });
    } catch (e) {
      fs.rmSync(part, { force: true });
      if (e.message === "client aborted") return;
      log("ERROR", `receive ${id}: ${e.message}`);
      return fail(res, id, "DISK", ext);
    }
    if (tooBig) { fs.rmSync(part, { force: true }); res.setHeader("Connection", "close"); return fail(res, id, "TOO_LARGE", ext); }
    if (got === 0) { fs.rmSync(part, { force: true }); return fail(res, id, "BAD_AUDIO", ext); }
    const r = await ingest.ingest({
      drop_id: id, source, title, created_at: Date.now(), file: part,
      pos_policy: at !== null ? "record_start" : "insert_marker", ...(at !== null ? { at_beats: at } : {}),
    });
    fs.rmSync(part, { force: true });
    send(res, r.http, r.body, ext);
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const local = pairPage && (url.pathname === "/pair" || url.pathname.startsWith("/pair/")) ? pairPage
      : reportPage && (url.pathname === "/report" || url.pathname.startsWith("/report/")) ? reportPage : null;
    if (local) {
      const chk = checkPairRequest({ method: req.method, host: req.headers.host, origin: req.headers.origin, secFetchSite: req.headers["sec-fetch-site"] }, boundPort);
      if (!chk.ok) {
        log("WARN", `${chk.status ?? 403} ${req.method} ${url.pathname}: ${chk.why}`);
        req.resume();
        res.writeHead(chk.status ?? 403, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        return res.end("Forbidden: open this page from the Crate Capture device.");
      }
      return local.handle(req, res, url).catch((e) => {
        log("ERROR", `${url.pathname}: ${e?.stack ?? e}`);
        if (!res.headersSent) { res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" }); res.end("error"); }
      });
    }
    const chk = checkRequest({ method: req.method, host: req.headers.host, origin: req.headers.origin, helperToken: req.headers[HELPER_HEADER] },
      { port: boundPort, allowedOrigins, helperToken });
    if (!chk.ok) { log("WARN", `403 ${req.method} ${url.pathname}: ${chk.why}`); return refuse(res, req, "", "FORBIDDEN"); }
    const ext = chk.extOrigin;
    if (req.method === "OPTIONS") {
      const h = { "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": ALLOW_HEADERS,
        "Access-Control-Max-Age": "600", Vary: "Origin" };
      if (ext) h["Access-Control-Allow-Origin"] = ext;
      res.writeHead(204, h);
      return res.end();
    }
    if (req.method === "GET" && url.pathname === "/v2/status") {
      return Promise.resolve().then(getStatus).then((s) => send(res, 200, s, ext), (e) => fail(res, "", "LIVE_ERROR", ext, e.message));
    }
    if (req.method === "POST" && url.pathname === "/v2/drops") {
      return handlePost(req, res, ext, chk.helper === true).catch((e) => { log("ERROR", `POST: ${e?.stack ?? e}`); if (!res.headersSent) fail(res, "", "LIVE_ERROR", ext, e.message); });
    }
    const m = /^\/v2\/drops\/([^/]+)$/.exec(url.pathname);
    if (req.method === "GET" && m) {
      let id = m[1];
      try { id = decodeURIComponent(id); } catch { /* raw */ }
      const r = ingest.get(id);
      return r ? send(res, r.http, r.body, ext) : fail(res, id, "NOT_FOUND", ext);
    }
    req.resume();
    fail(res, "", "NOT_FOUND", ext);
  });
  server.requestTimeout = 5 * 60 * 1000;

  return {
    server,
    get port() { return boundPort; },
    listen() {
      // leftovers of a crash mid-upload
      try { for (const f of fs.readdirSync(incomingDir)) if (f.endsWith(".part")) fs.rmSync(path.join(incomingDir, f), { force: true }); } catch { /* none yet */ }
      return new Promise((resolve, reject) => {
        const onErr = (e) => { server.off("listening", onOk); reject(e.code === "EADDRINUSE" ? new PortInUseError(port) : e); };
        const onOk = () => { server.off("error", onErr); boundPort = server.address().port; resolve(boundPort); };
        server.once("error", onErr);
        server.once("listening", onOk);
        server.listen(port, "127.0.0.1");
      });
    },
    close() { return new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }); },
  };
}
