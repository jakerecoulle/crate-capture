// The local pairing page (contracts/relay-v1.md "Pairing UI"), served by the device's 127.0.0.1 server.
//   GET  /pair          QR for <relay_url>/p#c=…&k=…&m=…, the typed code, a countdown, the phones with Revoke
//   POST /pair/revoke   phone_id + token   -> DELETE /v1/macs/{id}/phones/{phone_id}, 303 /pair
//   POST /pair/reset    token              -> DELETE /v1/macs/{id}, new mac + k_e2e, 303 /pair
//   POST /pair/new      token              -> a new pairing code (GET /pair reuses the current one), 303 /pair
// Cross-site protection: Host must be 127.0.0.1:<port> (no DNS rebinding); a POST needs Origin exactly
// http://127.0.0.1:<port> and a single-use token minted into this page; Sec-Fetch-Site, when sent, must be
// same-origin (POST) or none/same-origin (GET). The page is never framed (CSP frame-ancestors, X-Frame-Options).
import crypto from "node:crypto";
import { qrSvg } from "./qr.mjs";
import { relayRefusalText } from "./relay.mjs";

const MAX_FORM = 4096;
const TOKEN_TTL_MS = 30 * 60 * 1000;

export function checkPairRequest({ method, host, origin, secFetchSite }, port) {
  const self = `http://127.0.0.1:${port}`;
  if (host !== `127.0.0.1:${port}`) return { ok: false, why: `bad Host ${host}` };
  if (method === "GET") {
    if (origin && origin !== self) return { ok: false, why: `Origin ${origin} refused` };
    if (secFetchSite && secFetchSite !== "none" && secFetchSite !== "same-origin") return { ok: false, why: `Sec-Fetch-Site ${secFetchSite}` };
    return { ok: true };
  }
  if (method === "POST") {
    if (origin !== self) return { ok: false, why: `POST Origin ${origin ?? "(none)"} refused` };
    if (secFetchSite && secFetchSite !== "same-origin") return { ok: false, why: `Sec-Fetch-Site ${secFetchSite}` };
    return { ok: true };
  }
  return { ok: false, why: `method ${method}`, status: 405 };
}

export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const when = (v) => { const t = Number.isFinite(v) ? v : Date.parse(v); return Number.isFinite(t) ? new Date(t).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" }) : "—"; };

export const PAGE_CSS = `
:root{--chassis:#1A1C21;--panel:#23262D;--panel2:#2A2E36;--recess:#14161A;--silk:#8B909A;--dim:#5A5F69;--paper:#ECE9E2;
--amber:#FFB21E;--amber-dim:#7A5512;--rose:#F0717A;--round:ui-rounded,"SF Pro Rounded",system-ui,-apple-system,sans-serif;
--sans:system-ui,-apple-system,"Segoe UI",sans-serif;--seg:ui-monospace,"SF Mono",Menlo,monospace}
*{box-sizing:border-box}html{background:var(--chassis);color:var(--paper)}
body{margin:0;font:15px/1.45 var(--sans);min-height:100vh;background:radial-gradient(900px 420px at 70% -10%,#2B2620 0%,transparent 60%),var(--chassis)}
.wrap{max-width:760px;margin:0 auto;padding:48px 24px 80px}
h1,h2{font-family:var(--round);font-weight:700;margin:0;letter-spacing:-.01em}h1{font-size:26px}h2{font-size:17px;margin-bottom:10px}
.led{display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--amber);margin-right:8px;box-shadow:0 0 6px var(--amber),0 0 14px rgba(255,178,30,.5);vertical-align:2px}
.lede{color:var(--silk);margin:6px 0 28px}
.card{background:var(--panel);border:1px solid #30343C;border-radius:16px;padding:22px;margin-top:18px;box-shadow:0 1px 0 rgba(255,255,255,.04) inset}
.pair{display:flex;gap:28px;align-items:center;flex-wrap:wrap}.pair>div:last-child{flex:1;min-width:240px}.steps li{margin:2px 0}
.qr{background:var(--paper);border-radius:12px;padding:10px;line-height:0}.qr svg{width:236px;height:236px}
.code{font:600 38px var(--seg);letter-spacing:.08em;color:var(--amber);text-shadow:0 0 12px rgba(255,178,30,.45)}
.timer{font:500 15px var(--seg);color:var(--silk);margin-top:4px}.timer.out{color:var(--rose)}
.steps{color:var(--silk);margin:14px 0 0;padding-left:18px}.steps b{color:var(--paper)}
table{width:100%;border-collapse:collapse}td{padding:10px 6px;border-top:1px solid #30343C;vertical-align:middle}
td.n{font-weight:600}td.s{color:var(--silk);font-size:13px}td.a{text-align:right}
.btn{font:600 13px var(--sans);color:var(--paper);background:var(--panel2);border:1px solid #3A3F48;border-radius:10px;padding:7px 12px;cursor:pointer;text-decoration:none;display:inline-block}
.btn:hover{border-color:var(--amber-dim)}.btn:focus-visible{outline:2px solid var(--amber);outline-offset:3px}
.btn.amber{background:var(--amber);color:#2A1C00;border-color:var(--amber)}.btn.rose{color:var(--rose);border-color:#5A2E33}
.ok{display:flex;align-items:center;gap:10px;font-weight:600;padding:14px 18px;border-color:var(--amber-dim)}
.muted{color:var(--dim)}.err{color:var(--rose)}form{display:inline;margin:0}
.foot{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}
code{font-family:var(--seg);background:var(--recess);padding:2px 6px;border-radius:6px}`;

export function createPairPage({ relay, log = () => {}, now = () => Date.now() }) {
  const tokens = new Map(); // token -> expires_at
  function mint() {
    const t = now();
    for (const [k, v] of tokens) if (v < t) tokens.delete(k);
    while (tokens.size >= 32) tokens.delete(tokens.keys().next().value);
    const tok = crypto.randomBytes(24).toString("base64url");
    tokens.set(tok, t + TOKEN_TTL_MS);
    return tok;
  }
  function spend(tok) {
    if (typeof tok !== "string" || !tokens.has(tok)) return false;
    const ok = tokens.get(tok) >= now();
    tokens.delete(tok);
    return ok;
  }

  function page(res, body, { status = 200, nonce } = {}) {
    res.writeHead(status, {
      "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "same-origin",   // no-referrer makes browsers send "Origin: null" on the page's own form POSTs
      "X-Frame-Options": "DENY", "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'${nonce ? `; script-src 'nonce-${nonce}'` : ""}`,
    });
    res.end(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Crate Capture · Pair a phone</title><style>${PAGE_CSS}</style></head><body><div class="wrap"><h1><span class="led"></span>Pair a phone</h1><p class="lede">Record on your phone; it drops into Live on this Mac.</p>${body}</div></body></html>`);
  }

  async function renderMain(res, note) {
    const s = relay?.status() ?? { relay: "not_set_up" };
    if (s.relay === "not_set_up") {
      return page(res, `<div class="card"><h2>Phone: not set up</h2><p>Crate Capture has no relay yet. In the crate-capture folder, run</p><p><code>make setup RELAY_URL=https://your-relay.example</code></p><p class="muted">Then remove and re-add the device in Live, and press <b>Pair a phone</b> again. See SETUP.md, "Phone (optional)".</p></div>`);
    }
    if (s.relay === "unsupported") {
      return page(res, `<div class="card"><h2>Phone: needs a newer Max</h2><p>This Max runs Node ${esc(process.versions.node)}, which has no built-in WebSocket. Update Live/Max (Node 22 or newer).</p></div>`);
    }
    let pr, list = [], err = null;
    try { pr = await relay.pairing(); list = await relay.phones(); }
    catch (e) { err = e; log("WARN", `pair page: ${e.message}`); }
    const tok = mint();
    if (err) {
      const plain = relayRefusalText(err);
      if (plain) {
        const title = err.code === "RELAY_PAUSED" ? "The shared relay is paused" : "The shared relay is busy";
        return page(res, `<div class="card"><h2 class="err">${title}</h2><p>${esc(plain)}</p><p class="muted">Nothing is wrong with this Mac. Live and Crate Capture keep working without the phone.</p><p><a class="btn amber" href="/pair">Try again</a></p></div>`, { status: 503 });
      }
      return page(res, `<div class="card"><h2 class="err">Couldn't reach the relay</h2><p class="muted">${esc(err.message)}</p><p><a class="btn amber" href="/pair">Try again</a></p></div>`, { status: 502 });
    }
    const nonce = crypto.randomBytes(16).toString("base64");
    const rows = list.length ? list.map((p) => `<tr><td class="n">${esc(p.phone_name)}</td><td class="s">paired ${esc(when(p.paired_at))}<br>last used ${esc(p.last_used_at ? when(p.last_used_at) : "never")}</td><td class="a"><form method="post" action="/pair/revoke"><input type="hidden" name="token" value="${tok}"><input type="hidden" name="phone_id" value="${esc(p.phone_id)}"><button class="btn rose" type="submit">Revoke</button></form></td></tr>`).join("")
      : `<tr><td class="muted" colspan="3">No phones yet.</td></tr>`;
    const ps = relay.pairState?.() ?? { gen: 0, paired: [] };
    const banner = ps.paired.map((n) => `<div class="card ok">${esc(n)} paired ✓</div>`).join("");
    page(res, `${note ? `<p class="muted">${esc(note)}</p>` : ""}${banner}
<div class="card pair"><div class="qr">${qrSvg(pr.url, { border: 2, scale: 4 })}</div>
<div><div class="muted">Your phone shows the same code</div><div class="code" id="code">${esc(pr.display)}</div><div class="timer" id="timer" data-exp="${pr.expires_at}" data-gen="${pr.gen ?? ps.gen}">valid 10:00</div>
<ol class="steps"><li>Open the <b>Camera</b> on your phone and point it at the code.</li><li>Tap the link, then <b>Add to Home Screen</b>.</li><li>The device says <b>&lt;phone&gt; paired ✓</b>.</li></ol>
<form method="post" action="/pair/new"><input type="hidden" name="token" value="${tok}"><button class="btn" type="submit">New code</button></form></div></div>
<div class="card"><h2>Phones</h2><table>${rows}</table></div>
<div class="card foot"><div><b>Reset cloud link</b><div class="muted">Unpairs every phone and makes a new key. Use it if a phone or this Mac was lost.</div></div>
<form method="post" action="/pair/reset" id="reset"><input type="hidden" name="token" value="${tok}"><button class="btn rose" type="submit">Reset cloud link</button></form></div>
<script nonce="${nonce}">
(function(){var t=document.getElementById("timer"),exp=+t.dataset.exp;
var gen=+t.dataset.gen,busy=false;
// #173: a code is single use. When a phone pairs (or another tab makes a code) gen changes: reload for a new QR.
function poll(){if(busy)return;busy=true;fetch("/pair/state",{cache:"no-store"}).then(function(r){return r.json()}).then(function(j){busy=false;if(j.gen!==gen)location.reload()},function(){busy=false})}
setInterval(poll,2000);
function tick(){var s=Math.max(0,Math.round((exp-Date.now())/1000));if(s<=55){t.textContent="Getting a new code…";location.reload();return}
t.textContent="valid "+Math.floor(s/60)+":"+String(s%60).padStart(2,"0");setTimeout(tick,1000)}tick();
document.getElementById("reset").addEventListener("submit",function(e){if(!confirm("Unpair every phone and make a new key?"))e.preventDefault()})})();
</script>`, { nonce });
  }

  function readForm(req) {
    return new Promise((resolve, reject) => {
      let n = 0; const parts = [];
      req.on("data", (c) => { n += c.length; if (n > MAX_FORM) { reject(new Error("form too big")); req.destroy(); } else parts.push(c); });
      req.on("end", () => resolve(new URLSearchParams(Buffer.concat(parts).toString("utf8"))));
      req.on("error", reject);
    });
  }
  const refuse = (res, status, why) => { res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }); res.end(why); };

  return {
    // The server has already run checkPairRequest.
    async handle(req, res, url) {
      if (req.method === "GET" && url.pathname === "/pair") return renderMain(res);
      if (req.method === "GET" && url.pathname === "/pair/state") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
        return res.end(JSON.stringify(relay?.pairState?.() ?? { gen: 0, paired: [] }));
      }
      if (req.method === "POST" && (url.pathname === "/pair/revoke" || url.pathname === "/pair/reset" || url.pathname === "/pair/new")) {
        if (!/^application\/x-www-form-urlencoded\b/.test(req.headers["content-type"] ?? "")) { req.resume(); return refuse(res, 415, "form expected"); }
        let form;
        try { form = await readForm(req); } catch { return refuse(res, 413, "form too big"); }
        if (!spend(form.get("token"))) { log("WARN", "pair page: POST with a bad or used token"); return refuse(res, 403, "This page expired. Reload /pair."); }
        try {
          if (url.pathname === "/pair/revoke") await relay.revoke(form.get("phone_id") ?? "");
          else if (url.pathname === "/pair/new") await relay.pairing({ fresh: true });
          else await relay.reset();
        } catch (e) {
          log("WARN", `pair page ${url.pathname}: ${e.message}`);
          return page(res, `<div class="card"><h2 class="err">That didn't work</h2><p class="muted">${esc(e.message)}</p><p><a class="btn amber" href="/pair">Back</a></p></div>`, { status: 502 });
        }
        res.writeHead(303, { Location: "/pair", "Cache-Control": "no-store" });
        return res.end();
      }
      req.resume();
      return refuse(res, req.method === "GET" || req.method === "POST" ? 404 : 405, "not found");
    },
    tokens: () => tokens.size,
  };
}
