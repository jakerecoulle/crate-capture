// Worker: routes the relay HTTP API (contracts/relay-v1.md) to the Durable Objects and serves the
// PWA from static assets with a strict CSP. Logs carry request id, route, status and bytes only.
import { Directory } from './directory';
import { Mailbox, json } from './mailbox';
import {
  MAX_REPORT_BYTES, REPORTS_PER_CLIENT_DAY, REPORTS_PER_DAY, clean, createIssue, invalid, issueBody, issueTitle, newReportId,
  type ReportsEnv,
} from './reports';
import {
  B64URL_RE, CLAIMS_PER_CLIENT, CLAIM_WINDOW_MS, CODE_RE, E, Err, HOUR, ID_RE, MAX_CHUNKS, MAX_CT_CHUNK, MAX_DROP_BYTES,
  MAX_META, PAIR_MS, PAIR_TRIES, RelayMode, SIGNUPS_PER_CLIENT_DAY, SIGNUPS_PER_CLIENT_HOUR, SIGNUPS_PER_DAY, TAG,
  UUID7_RE, bearer, cleanName, err, iso, newCode, newId, newToken, nextMidnight, normCode, relayMode, secsUntil, sha256hex,
  utcDay,
} from './util';

export { Mailbox, Directory };

interface Env extends ReportsEnv {
  MAILBOX: DurableObjectNamespace<Mailbox>;
  DIRECTORY: DurableObjectNamespace<Directory>;
  ASSETS: Fetcher;
  /** Origins allowed by CORS besides the Worker's own, comma-separated. */
  ALLOWED_ORIGINS?: string;
  /** on | paused | off (wrangler.toml [vars]); see contracts/relay-v1.md "Hardening". */
  RELAY_MODE?: string;
}

const CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self'", "img-src 'self' data: blob:",
  "media-src 'self' blob:", "connect-src 'self'", "worker-src 'self'", "manifest-src 'self'", "font-src 'self'",
  "object-src 'none'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'",
].join('; ');

const SECURITY: Record<string, string> = {
  'Content-Security-Policy': CSP,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'microphone=(self), camera=(self), geolocation=(), payment=()',
  'Strict-Transport-Security': 'max-age=31536000',
};

const mailbox = (env: Env, macId: string) => env.MAILBOX.get(env.MAILBOX.idFromName(macId));
const dir = (env: Env, key: string) => env.DIRECTORY.get(env.DIRECTORY.idFromName(key));
const fail = (e: Err) => json(e);

// Client keys: SHA-256(daily salt ‖ CF-Connecting-IP). The salt is random per UTC day, kept in a Directory
// instance that deletes itself after two days, and cached here; the raw IP is never stored or logged.
let saltCache: { day: string; salt: string } | null = null;
async function clientKey(env: Env, req: Request, now: number): Promise<string> {
  const day = utcDay(now);
  if (saltCache?.day !== day) saltCache = { day, salt: await dir(env, `salt:${day}`).salt(now) };
  return sha256hex(`${saltCache.salt}:${req.headers.get('CF-Connecting-IP') ?? 'local'}`);
}

/** Counts one hit on a Directory bucket; the 429 (with retry_after) if it is over. */
async function limit(env: Env, bucket: string, max: number, resetAt: number, now: number, msg: string): Promise<Err | null> {
  const r = await dir(env, bucket).hit(max, resetAt, now);
  return r.ok ? null : E.rate(msg, secsUntil(r.reset_at, now));
}

async function body(req: Request): Promise<Record<string, unknown> | null> {
  const len = Number(req.headers.get('Content-Length') ?? 0);
  if (len > 4096) return null;
  try {
    const t = await req.text();
    if (t.length > 4096) return null;
    const v = JSON.parse(t);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/** Which Mailbox a token belongs to. Routing only; the Mailbox authenticates the token itself. */
async function routeToken(env: Env, token: string | null): Promise<string | null> {
  if (!token) return null;
  return dir(env, `tok:${await sha256hex(token)}`).route();
}

type Route = { name: string; run: (m: RegExpExecArray) => Promise<Response> };

async function api(req: Request, env: Env, url: URL, mode: RelayMode, setRoute: (r: string) => void): Promise<Response> {
  const method = req.method;
  const path = url.pathname;
  const now = Date.now();
  const token = bearer(req);
  const paused = () => (mode === 'paused' ? fail(E.paused('paused')) : null);

  const routes: [string, RegExp, Route['run']][] = [
    ['POST /v1/macs', /^\/v1\/macs$/, async () => {
      const stop = paused();
      if (stop) return stop;
      const who = await clientKey(env, req, now);
      const midnight = nextMidnight(now);
      const over = (await limit(env, `rl:macs-h:${who}`, SIGNUPS_PER_CLIENT_HOUR, now + HOUR, now, 'Too many new Macs from this network: try again later'))
        ?? (await limit(env, `rl:macs-d:${who}`, SIGNUPS_PER_CLIENT_DAY, midnight, now, 'Too many new Macs from this network today'))
        ?? (await limit(env, `rl:macs-all:${utcDay(now)}`, SIGNUPS_PER_DAY, midnight, now, 'The relay has taken all the new Macs it can today'));
      if (over) return fail(over);
      const b = await body(req);
      const name = cleanName(b?.name);
      if (!name) return fail(E.bad('name: 1-64 characters'));
      const mac_id = newId();
      const mac_secret = newToken();
      const h = await sha256hex(mac_secret);
      await mailbox(env, mac_id).init(mac_id, name, h);
      await dir(env, `tok:${h}`).setRoute(mac_id);
      return Response.json({ mac_id, mac_secret }, { status: 201 });
    }],
    ['POST /v1/macs/:mac/pairing', /^\/v1\/macs\/([^/]+)\/pairing$/, async (m) => {
      if (!ID_RE.test(m[1]) || !token) return fail(E.unauth());
      const mb = mailbox(env, m[1]);
      if (!(await mb.checkMac(token))) return fail(E.unauth());
      const expires_at = now + PAIR_MS;
      for (let k = 0; k < 8; k++) {
        const code = newCode();
        if (!(await dir(env, `code:${code}`).reserve(m[1], expires_at, now))) continue;
        if (!(await mb.setPairing(token, code, expires_at))) return fail(E.unauth());
        return Response.json({ code: `${code.slice(0, 3)}-${code.slice(3)}`, expires_at: iso(expires_at) }, { status: 201 });
      }
      return fail(E.conflict('No free pairing code, try again'));
    }],
    ['POST /v1/pair/claim', /^\/v1\/pair\/claim$/, async () => {
      const who = await clientKey(env, req, now);
      const over = await limit(env, `rl:claim-c:${who}`, CLAIMS_PER_CLIENT, now + CLAIM_WINDOW_MS, now, 'Too many pairing tries: wait a few minutes');
      if (over) return fail(over);
      const b = await body(req);
      const code = normCode(b?.code);
      const phoneName = cleanName(b?.phone_name);
      if (!b || !phoneName) return fail(E.bad('code and phone_name (1-64 characters) are required'));
      if (!CODE_RE.test(code)) return fail(E.pairCode());
      const where = await dir(env, `code:${code}`).attempt(PAIR_TRIES, now);
      if (where === 'limited') return fail(E.rate('Too many tries for this code', secsUntil(now + HOUR, now)));
      if (where === 'none') return fail(E.pairCode());
      const r = await mailbox(env, where.mac_id).claim(code, phoneName);
      if (!r.ok) return fail(r);
      await dir(env, `code:${code}`).markUsed();
      await dir(env, `tok:${r.v.token_hash}`).setRoute(where.mac_id);
      const { phone_id, phone_token, mac_id, mac_name } = r.v;
      return Response.json({ phone_id, phone_token, mac_id, mac_name }, { status: 201 });
    }],
    ['GET /v1/macs/:mac/phones', /^\/v1\/macs\/([^/]+)\/phones$/, async (m) => {
      if (!ID_RE.test(m[1]) || !token) return fail(E.unauth());
      return json(await mailbox(env, m[1]).listPhones(token));
    }],
    ['DELETE /v1/macs/:mac/phones/:phone', /^\/v1\/macs\/([^/]+)\/phones\/([^/]+)$/, async (m) => {
      if (!ID_RE.test(m[1]) || !token) return fail(E.unauth());
      if (!ID_RE.test(m[2])) return fail(E.notFound());
      const r = await mailbox(env, m[1]).revokePhone(token, m[2]);
      if (!r.ok) return fail(r);
      await dir(env, `tok:${r.v}`).dropRoute();
      return new Response(null, { status: 204 });
    }],
    ['DELETE /v1/macs/:mac', /^\/v1\/macs\/([^/]+)$/, async (m) => {
      if (!ID_RE.test(m[1]) || !token) return fail(E.unauth());
      const r = await mailbox(env, m[1]).wipe(token);
      if (!r.ok) return fail(r);
      await Promise.all(r.v.map((h) => dir(env, `tok:${h}`).dropRoute()));
      return new Response(null, { status: 204 });
    }],
    ['GET /v1/macs/:mac/socket', /^\/v1\/macs\/([^/]+)\/socket$/, async (m) => {
      if (!ID_RE.test(m[1]) || !token) return fail(E.unauth());
      return mailbox(env, m[1]).fetch(req);
    }],
    ['PUT /v1/drops/:drop', /^\/v1\/drops\/([^/]+)$/, async (m) => {
      const stop = paused();
      if (stop) return stop;
      const mac = await routeToken(env, token);
      if (!mac) return fail(E.unauth());
      if (!UUID7_RE.test(m[1])) return fail(E.bad('drop_id must be a UUIDv7'));
      const meta = req.headers.get('X-Meta') ?? '';
      const n = Number(req.headers.get('X-Chunks'));
      const bytes = Number(req.headers.get('X-Bytes'));
      if (!meta || meta.length > MAX_META || !B64URL_RE.test(meta) || meta.length < 38) return fail(E.bad('X-Meta'));
      if (!Number.isSafeInteger(n) || n < 1 || !Number.isSafeInteger(bytes) || bytes < 1) return fail(E.bad('X-Chunks and X-Bytes'));
      if (n > MAX_CHUNKS || bytes > MAX_DROP_BYTES) return fail(E.tooLarge());
      // Every chunk but the last is exactly 1 MiB + tag; the last is 1..1 MiB of audio + tag.
      if (bytes <= (n - 1) * MAX_CT_CHUNK + TAG || bytes > n * MAX_CT_CHUNK) return fail(E.bad('X-Bytes does not fit X-Chunks'));
      return json(await mailbox(env, mac).putDrop(token!, m[1].toLowerCase(), meta, n, bytes));
    }],
    ['PUT /v1/drops/:drop/chunks/:i', /^\/v1\/drops\/([^/]+)\/chunks\/(\d{1,3})$/, async (m) => {
      const stop = paused();
      if (stop) return stop;
      const mac = await routeToken(env, token);
      if (!mac) return fail(E.unauth());
      if (!UUID7_RE.test(m[1])) return fail(E.notFound());
      const len = Number(req.headers.get('Content-Length') ?? NaN);
      if (len > MAX_CT_CHUNK) return fail(E.tooLarge());
      const buf = await readCapped(req, MAX_CT_CHUNK);
      if (!buf) return fail(E.tooLarge());
      return json(await mailbox(env, mac).putChunk(token!, m[1].toLowerCase(), Number(m[2]), buf));
    }],
    ['POST /v1/drops/:drop/retry', /^\/v1\/drops\/([^/]+)\/retry$/, async (m) => {
      const mac = await routeToken(env, token);
      if (!mac) return fail(E.unauth());
      if (!UUID7_RE.test(m[1])) return fail(E.notFound());
      return json(await mailbox(env, mac).retry(token!, m[1].toLowerCase()));
    }],
    ['GET /v1/drops/:drop', /^\/v1\/drops\/([^/]+)$/, async (m) => {
      const mac = await routeToken(env, token);
      if (!mac) return fail(E.unauth());
      if (!UUID7_RE.test(m[1])) return fail(E.notFound());
      return json(await mailbox(env, mac).getDrop(token!, m[1].toLowerCase()));
    }],
    ['GET /v1/drops/:drop/chunks/:i', /^\/v1\/drops\/([^/]+)\/chunks\/(\d{1,3})$/, async (m) => {
      const mac = await routeToken(env, token);
      if (!mac) return fail(E.unauth());
      if (!UUID7_RE.test(m[1])) return fail(E.notFound());
      const r = await mailbox(env, mac).getChunk(token!, m[1].toLowerCase(), Number(m[2]));
      if (!r.ok) return fail(r);
      return new Response(r.v, { headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' } });
    }],
    ['POST /v1/reports', /^\/v1\/reports$/, async () => {
      // No token in this deploy: answer before reading or counting anything.
      if (!env.GITHUB_REPORTS_TOKEN) return fail(err(503, 'REPORTS_OFF', 'Reports are turned off on this relay', 3600));
      if (Number(req.headers.get('Content-Length') ?? 0) > MAX_REPORT_BYTES) return fail(err(413, 'TOO_LARGE', 'Too large: 256 KB per report'));
      const buf = await readCapped(req, MAX_REPORT_BYTES);
      if (!buf) return fail(err(413, 'TOO_LARGE', 'Too large: 256 KB per report'));
      let b: unknown;
      try { b = JSON.parse(new TextDecoder().decode(buf)); } catch { return fail(E.bad('body must be JSON')); }
      const bad = invalid(b);
      if (bad) return fail(E.bad(bad));
      const who = await clientKey(env, req, now);
      const midnight = nextMidnight(now);
      const over = (await limit(env, `rl:reports-d:${who}`, REPORTS_PER_CLIENT_DAY, midnight, now, 'Too many reports from this network today: try again tomorrow'))
        ?? (await limit(env, `rl:reports-all:${utcDay(now)}`, REPORTS_PER_DAY, midnight, now, 'The relay has taken all the reports it can today'));
      if (over) return fail(over);
      const report = clean(b as Record<string, unknown>);
      const report_id = newReportId();
      let gh;
      try {
        gh = await createIssue(env, issueTitle(report), issueBody(report, report_id, iso(now)), ['report', `area:${report.source}`]);
      } catch {
        gh = { ok: false as const, status: 0 };
      }
      if (!gh.ok) {
        console.log(JSON.stringify({ route: 'POST /v1/reports', github: gh.status }));
        return fail(err(502, 'REPORTS_FAILED', "Couldn't file the report right now: try again later"));
      }
      return Response.json({ report_id }, { status: 201 });
    }],
  ];

  let pathMatched = false;
  for (const [name, re, run] of routes) {
    const m = re.exec(path);
    if (!m) continue;
    pathMatched = true;
    if (!name.startsWith(`${method} `)) continue;
    setRoute(name);
    return run(m);
  }
  return pathMatched ? Response.json({ code: 'BAD_REQUEST', message: 'Method not allowed' }, { status: 405 }) : fail(E.notFound());
}

/** Reads a body up to `max` bytes; null if it is larger. */
async function readCapped(req: Request, max: number): Promise<ArrayBuffer | null> {
  if (!req.body) return new ArrayBuffer(0);
  const reader = req.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      return null;
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.byteLength;
  }
  return out.buffer;
}

function allowedOrigin(req: Request, env: Env, url: URL): string | null {
  const origin = req.headers.get('Origin');
  if (!origin) return null;
  const allowed = new Set([url.origin, ...(env.ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean)]);
  return allowed.has(origin) ? origin : null;
}

function withHeaders(res: Response, cors: string | null, api: boolean): Response {
  if (res.status === 101) return res; // WebSocket upgrade: leave it alone
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(SECURITY)) out.headers.set(k, v);
  if (api) out.headers.set('Cache-Control', 'no-store');
  if (cors) {
    out.headers.set('Access-Control-Allow-Origin', cors);
    out.headers.append('Vary', 'Origin');
  }
  return out;
}

/** RELAY_MODE=off: what a person who opens the pairing link sees. Plain HTML, no scripts or styles (CSP). */
const OFF_PAGE = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Crate Capture relay is off</title></head><body><h1>This relay is off for now</h1>
<p>The person who runs this shared relay has switched it off. Recordings already on your phone stay there.</p>
<p>Try again later, or ask them when it will be back.</p></body></html>`;

function offResponse(req: Request, url: URL, isApi: boolean): Response {
  if (isApi) return json(E.paused('off'));
  const p = url.pathname;
  const notice = req.method === 'GET' && (p === '/p' || p === '/p/');
  return new Response(req.method === 'HEAD' ? null : OFF_PAGE, {
    status: notice ? 200 : 503,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...(notice ? {} : { 'Retry-After': '3600' }) },
  });
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const rid = req.headers.get('cf-ray') ?? crypto.randomUUID();
    const url = new URL(req.url);
    const isApi = url.pathname === '/v1' || url.pathname.startsWith('/v1/');
    const mode = relayMode(env.RELAY_MODE);
    let route = isApi ? 'api:unknown' : 'assets';
    const cors = isApi ? allowedOrigin(req, env, url) : null;
    let res: Response;
    try {
      if (mode === 'off' && !(isApi && req.method === 'OPTIONS')) {
        route = 'off';
        res = offResponse(req, url, isApi);
      } else if (isApi && req.method === 'OPTIONS') {
        // Preflight: answered only for the PWA's own origin (and configured dev origins).
        route = 'OPTIONS /v1/*';
        res = new Response(null, { status: 204 });
        if (cors) {
          res.headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE');
          res.headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Meta, X-Chunks, X-Bytes');
          res.headers.set('Access-Control-Max-Age', '600');
        }
      } else if (isApi) {
        res = await api(req, env, url, mode, (r) => (route = r));
      } else {
        res = await env.ASSETS.fetch(req);
      }
    } catch {
      res = Response.json({ code: 'INTERNAL', message: 'Something went wrong' }, { status: 500 });
    }
    res = withHeaders(res, cors, isApi);
    // Never bodies, tokens, names or ids: request id, route template, status and byte counts only.
    console.log(JSON.stringify({ rid, route, mode, status: res.status, in: Number(req.headers.get('Content-Length') ?? 0), out: Number(res.headers.get('Content-Length') ?? 0) }));
    return res;
  },
} satisfies ExportedHandler<Env>;
