// "Report a problem" (#183, contracts/relay-v1.md "Reports"). The device button opens
//   GET  /report        the exact scrubbed report that will be sent, a note box and Send
//   POST /report/send   token + note -> POST <relay>/v1/reports -> the report id, or the error in plain words
// Same local-page rules as /pair (pair.mjs checkPairRequest + a single-use token minted into the page).
// The report holds versions, OS, recent error codes and timings, a status snapshot and the last lines of
// device.log, all through scrub.mjs: no paths, user names, emails, IPs, tokens or pairing codes; titles hashed.
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { scrubReport, scrubText, MAX_NOTE } from "./scrub.mjs";
import { PAGE_CSS, esc } from "./pair.mjs";

export const LOG_TAIL_LINES = 200;
const LOG_TAIL_BYTES = 64 * 1024;
const MAX_FORM = 16 * 1024;
const TOKEN_TTL_MS = 30 * 60 * 1000;
const KEEP_EVENTS = 20;

/** The last `lines` lines of a file, reading at most LOG_TAIL_BYTES from its end. [] if it can't be read. */
export function readTail(file, lines = LOG_TAIL_LINES) {
  if (!file) return [];
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    const n = Math.min(size, LOG_TAIL_BYTES);
    const buf = Buffer.alloc(n);
    fs.readSync(fd, buf, 0, n, size - n);
    const all = buf.toString("utf8").split(/\r?\n/).filter(Boolean);
    if (size > n) all.shift(); // the first line is probably cut
    return all.slice(-lines);
  } catch { return []; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* closed */ } }
}

function macosVersion() {
  if (process.platform !== "darwin") return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile("/usr/bin/sw_vers", ["-productVersion"], { timeout: 2000 }, (e, out) => resolve(e ? null : String(out).trim().slice(0, 20)));
  });
}

/** Things that name this person or Mac: scrubbed wherever they appear. */
export function localSecrets() {
  const out = [];
  try { out.push(os.homedir()); } catch { /* none */ }
  try { out.push(os.userInfo().username); } catch { /* none */ }
  try { const h = os.hostname(); out.push(h, h.replace(/\.local$/i, ""), h.replace(/\.local$/i, "").replace(/-/g, " ")); } catch { /* none */ }
  return out.filter((s) => typeof s === "string" && s.length >= 3);
}

export function createReporter({
  relayUrl, logFile = null, deviceVersion, getStatus = () => ({}), fetchImpl = globalThis.fetch, now = () => Date.now(),
  secrets = localSecrets(), extraSecrets = () => [], osInfo = null, httpTimeoutMs = 15000,
}) {
  const base = relayUrl ? String(relayUrl).replace(/\/+$/, "") : null;
  const started = new Map(); // drop id -> first event time
  const errors = [];          // {code, at, ms}
  const outcomes = [];        // {at, outcome, ms}
  const titles = new Set();

  function onIngestState(e) {
    if (!e?.id) return;
    if (e.title) { titles.add(String(e.title)); if (titles.size > 100) titles.delete(titles.values().next().value); }
    if (!started.has(e.id)) { started.set(e.id, now()); if (started.size > 100) started.delete(started.keys().next().value); }
    if (e.state !== "done") return;
    const t0 = started.get(e.id);
    started.delete(e.id);
    const b = e.body ?? {};
    const ms = t0 === undefined ? null : now() - t0;
    const at = new Date(now()).toISOString();
    outcomes.push({ at, outcome: b.state ?? b.code ?? "unknown", ms });
    if (outcomes.length > KEEP_EVENTS) outcomes.shift();
    if (b.code) {
      errors.push({ code: String(b.code), at, ms });
      if (errors.length > KEEP_EVENTS) errors.shift();
    }
  }

  async function build() {
    const s = (() => { try { return getStatus() ?? {}; } catch { return {}; } })();
    const info = osInfo ?? { platform: process.platform, release: os.release(), arch: process.arch, macos: await macosVersion() };
    const raw = {
      source: "device",
      created_at: new Date(now()).toISOString(),
      versions: { app: String(deviceVersion ?? "?"), node: process.version, api: String(s.api ?? "") },
      os: info,
      note: "",
      errors: errors.slice().reverse(),
      drops: outcomes.slice().reverse(),
      status: {
        live: !!s.live, busy: !!s.busy,
        phone_relay: s.phone?.relay ?? null, phones: Number.isFinite(s.phone?.phones) ? s.phone.phones : null,
        phone_connected: !!s.phone?.watching, phone_waiting: s.phone?.waiting ?? 0,
        relay_set_up: !!base,
      },
      log_tail: readTail(logFile),
    };
    return scrubReport(raw, { titles: [...titles], secrets: [...secrets, ...extraSecrets()] });
  }

  /** The note goes through the same scrubber; the rest is what the preview showed. */
  function withNote(report, note) {
    const n = scrubText(String(note ?? "").slice(0, MAX_NOTE * 2), { titles: [...titles], secrets: [...secrets, ...extraSecrets()], max: MAX_NOTE }).trim();
    return { ...report, note: n };
  }

  async function send(report) {
    if (!base) return { ok: false, code: "NO_RELAY" };
    let res;
    try {
      res = await fetchImpl(`${base}/v1/reports`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(report), signal: AbortSignal.timeout(httpTimeoutMs),
      });
    } catch (e) { return { ok: false, code: "NETWORK", message: e?.message }; }
    const j = await res.json().catch(() => ({}));
    if (res.status === 201 && typeof j.report_id === "string") return { ok: true, report_id: j.report_id };
    return { ok: false, code: typeof j.code === "string" ? j.code : `HTTP_${res.status}`, status: res.status, message: j.message };
  }

  return { onIngestState, build, withNote, send, relayUrl: base, state: () => ({ errors: [...errors], outcomes: [...outcomes], titles: titles.size }) };
}

/** A failed send in plain words: [title, line]. */
export function reportErrorText(r) {
  switch (r.code) {
    case "REPORTS_OFF": return ["Reports are turned off", "The relay this Mac uses doesn't take reports. Nothing was sent."];
    case "NO_RELAY": return ["Reports are turned off", "Reports go through the phone relay, and relay_url is \"off\" in config.json. Nothing was sent."];
    case "RATE_LIMITED": return ["Too many reports today", "This network has sent its reports for today. Try again tomorrow."];
    case "RELAY_PAUSED": return ["The shared relay is off for now", "Try again later. Nothing was sent."];
    case "NETWORK": return ["Couldn't reach the relay", "Check this Mac's internet connection, then try again."];
    case "REPORTS_FAILED": return ["The relay couldn't file it", "Try again in a few minutes."];
    default: return ["That didn't work", `The relay answered ${r.code}. Try again later.`];
  }
}

export function createReportPage({ reporter, log = () => {}, now = () => Date.now() }) {
  const pending = new Map(); // token -> {expires, report}
  function mint(report) {
    const t = now();
    for (const [k, v] of pending) if (v.expires < t) pending.delete(k);
    while (pending.size >= 8) pending.delete(pending.keys().next().value);
    const tok = crypto.randomBytes(24).toString("base64url");
    pending.set(tok, { expires: t + TOKEN_TTL_MS, report });
    return tok;
  }
  function spend(tok) {
    if (typeof tok !== "string" || !pending.has(tok)) return null;
    const p = pending.get(tok);
    pending.delete(tok);
    return p.expires >= now() ? p.report : null;
  }

  function page(res, body, status = 200) {
    res.writeHead(status, {
      "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "same-origin",
      "X-Frame-Options": "DENY", "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    });
    res.end(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Crate Capture · Report a problem</title><style>${PAGE_CSS}
pre{background:var(--recess);border-radius:10px;padding:14px;max-height:420px;overflow:auto;font:12px/1.4 var(--seg);white-space:pre-wrap;overflow-wrap:anywhere;color:var(--silk)}
textarea{width:100%;min-height:96px;font:15px/1.4 var(--sans);color:var(--paper);background:var(--recess);border:1px solid #3A3F48;border-radius:10px;padding:10px;resize:vertical}
.id{font:600 22px var(--seg);color:var(--amber)}</style></head><body><div class="wrap"><h1><span class="led"></span>Report a problem</h1><p class="lede">Send what went wrong. You see everything that is sent.</p>${body}</div></body></html>`);
  }

  async function renderMain(res) {
    const report = await reporter.build();
    const tok = mint(report);
    const off = !reporter.relayUrl;
    page(res, `${off ? `<div class="card"><h2 class="err">Reports are turned off</h2><p class="muted">Reports go through the phone relay, and relay_url is "off" in config.json.</p></div>` : ""}
<div class="card"><form method="post" action="/report/send"><input type="hidden" name="token" value="${tok}">
<h2>What happened?</h2><textarea name="note" maxlength="${MAX_NOTE}" placeholder="What were you doing, and what went wrong?"></textarea>
<p class="muted">Don't include personal details. Your note is checked for paths, emails and codes too.</p>
<p><button class="btn amber" type="submit"${off ? " disabled" : ""}>Send</button></p></form></div>
<div class="card"><h2>Exactly what is sent</h2><p class="muted">Plus your note. Paths, names, emails, internet addresses and codes are removed; track and tab titles are replaced by short codes like <code>title#0k3j9xq</code>. No audio.</p>
<pre id="preview">${esc(JSON.stringify(report, null, 2))}</pre></div>`);
  }

  const readForm = (req) => new Promise((resolve, reject) => {
    let n = 0; const parts = [];
    req.on("data", (c) => { n += c.length; if (n > MAX_FORM) { reject(new Error("form too big")); req.destroy(); } else parts.push(c); });
    req.on("end", () => resolve(new URLSearchParams(Buffer.concat(parts).toString("utf8"))));
    req.on("error", reject);
  });
  const refuse = (res, status, why) => { res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }); res.end(why); };

  return {
    // The server has already run checkPairRequest (Host, Origin, Sec-Fetch-Site).
    async handle(req, res, url) {
      if (req.method === "GET" && url.pathname === "/report") return renderMain(res);
      if (req.method === "POST" && url.pathname === "/report/send") {
        if (!/^application\/x-www-form-urlencoded\b/.test(req.headers["content-type"] ?? "")) { req.resume(); return refuse(res, 415, "form expected"); }
        let form;
        try { form = await readForm(req); } catch { return refuse(res, 413, "form too big"); }
        const report = spend(form.get("token"));
        if (!report) { log("WARN", "report page: POST with a bad or used token"); return refuse(res, 403, "This page expired. Reload /report."); }
        const r = await reporter.send(reporter.withNote(report, form.get("note")));
        if (r.ok) {
          log("INFO", `report sent: ${r.report_id}`);
          return page(res, `<div class="card ok">Sent ✓</div><div class="card"><h2>Thanks. Your report id</h2><p class="id" id="report-id">${esc(r.report_id)}</p><p class="muted">Quote it if you talk to us about this problem. You can close this page.</p></div>`);
        }
        log("WARN", `report not sent: ${r.code}`);
        const [title, line] = reportErrorText(r);
        return page(res, `<div class="card"><h2 class="err" id="report-error">${esc(title)}</h2><p>${esc(line)}</p><p><a class="btn amber" href="/report">Back</a></p></div>`, r.code === "REPORTS_OFF" || r.code === "NO_RELAY" ? 503 : 502);
      }
      req.resume();
      return refuse(res, req.method === "GET" || req.method === "POST" ? 404 : 405, "not found");
    },
    pending: () => pending.size,
  };
}
