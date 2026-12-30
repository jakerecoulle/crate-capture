// Fake relay for the phone e2e tests: the relay-v1 phone API (contracts/relay-v1.md) in memory,
// plus the built PWA from phone/dist under the same strict CSP the Worker will send.
// Test controls live under /__test/ (the Mac side: pairing codes, online, acks, faults).
//
//   node test/fake-relay.mjs            # port 47910 (PORT=47911 for a second one)
//
// Never use real keys: tests make tokens at run time. Listens on 127.0.0.1 only.
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const PORT = Number(process.env.PORT || 47910);
if (PORT < 47910 || PORT > 47911) throw new Error('phone tests use ports 47910-47911 only');
const DIST = fileURLToPath(new URL('../dist/', import.meta.url));
const MAX_DROP = 100 * 1024 * 1024; // TOO_LARGE above this (plaintext; X-Bytes minus tags)
const CHUNK = 1024 * 1024;
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

export const CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self'", "img-src 'self'", "media-src 'self' blob:",
  "connect-src 'self'", "manifest-src 'self'", "worker-src 'self'", "font-src 'self'", "object-src 'none'",
  "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'",
].join('; ');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.webmanifest': 'application/manifest+json', '': 'text/plain',
};

const b64u = (n) => randomBytes(n).toString('base64url');
const sha = (s) => createHash('sha256').update(s).digest();

let S;
function reset() {
  S = {
    reports: [], reportsOff: false, // POST /v1/reports bodies (#183)
    macs: new Map(), // mac_id → {mac_id, mac_name, online}
    phones: new Map(), // sha(token) hex → {phone_id, phone_name, mac_id, hash}
    codes: new Map(), // code → {mac_id, expires}
    drops: new Map(), // drop_id → {drop_id, mac_id, phone_id, n, bytes, meta, chunks: Map, state, result}
    faults: [], // {path: RegExp source, times, status|'drop', code}
    relayFull: false,
    log: [], // "METHOD /path status"
  };
}
reset();

function send(res, status, body, headers = {}) {
  const data = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
  res.end(data);
}
const err = (res, status, code, message = code) => send(res, status, { code, message });

async function body(req, limit = CHUNK + 16 + 1024) {
  const parts = [];
  let n = 0;
  for await (const c of req) {
    n += c.length;
    if (n > limit) throw Object.assign(new Error('too large'), { status: 413 });
    parts.push(c);
  }
  return Buffer.concat(parts);
}

function phoneAuth(req) {
  const m = /^Bearer (\S+)$/.exec(req.headers.authorization || '');
  if (!m) return null;
  const h = sha(m[1]);
  for (const p of S.phones.values()) if (timingSafeEqual(p.hash, h)) return p;
  return null;
}

function dropView(d) {
  const mac = S.macs.get(d.mac_id);
  return { drop_id: d.drop_id, state: d.state, ...(d.result ? { result: d.result } : {}), mac_online: !!mac?.online };
}

function complete(d) {
  if (d.chunks.size < d.n || d.state !== 'uploading') return;
  d.state = S.macs.get(d.mac_id)?.online ? 'delivering' : 'uploaded';
}

/** Returns true if a configured fault handled the request ('delay' waits, then lets it through). */
async function fault(req, res, path) {
  const f = S.faults.find((x) => x.times > 0 && new RegExp(x.path).test(`${req.method} ${path}`));
  if (!f) return false;
  f.times--;
  S.log.push(`${req.method} ${path} fault:${f.status}`);
  if (f.status === 'delay') {
    await new Promise((r) => setTimeout(r, f.ms ?? 5000));
    return req.socket.destroyed;
  }
  if (f.status === 'drop') {
    req.socket.destroy();
  } else {
    err(res, f.status, f.code || (f.status >= 500 ? 'SERVER' : 'FAULT'));
  }
  return true;
}

async function api(req, res, path) {
  let m;
  // ---- problem reports (#183)
  if (req.method === 'POST' && path === '/v1/reports') {
    const j = JSON.parse((await body(req, 256 * 1024)).toString() || '{}');
    if (S.reportsOff) return err(res, 503, 'REPORTS_OFF', 'Reports are turned off on this relay');
    S.reports.push(j);
    return send(res, 201, { report_id: `r-test${S.reports.length}` });
  }
  // ---- pairing
  if (req.method === 'POST' && path === '/v1/pair/claim') {
    const { code, phone_name } = JSON.parse((await body(req)).toString() || '{}');
    const c = S.codes.get(code);
    if (!c || c.expires < Date.now()) return err(res, 404, 'PAIR_CODE', 'Bad or expired code');
    S.codes.delete(code);
    const token = b64u(32);
    const phone = { phone_id: b64u(16), phone_name: String(phone_name || ''), mac_id: c.mac_id, hash: sha(token) };
    S.phones.set(phone.hash.toString('hex'), phone);
    const mac = S.macs.get(c.mac_id);
    return send(res, 201, { phone_id: phone.phone_id, phone_token: token, mac_id: mac.mac_id, mac_name: mac.mac_name });
  }
  // ---- drops (phone auth)
  if ((m = /^\/v1\/drops\/([0-9a-f-]{36})(\/chunks\/(\d+)|\/retry)?$/.exec(path))) {
    const phone = phoneAuth(req);
    if (!phone) return err(res, 401, 'UNAUTHORIZED');
    const [, id, sub, idx] = m;
    let d = S.drops.get(id);
    if (d && d.phone_id !== phone.phone_id) return err(res, 404, 'NOT_FOUND');
    if (req.method === 'PUT' && !sub) {
      const n = Number(req.headers['x-chunks']);
      const bytes = Number(req.headers['x-bytes']);
      const meta = req.headers['x-meta'];
      if (!Number.isInteger(n) || n < 1 || !Number.isInteger(bytes) || !meta || !/^[A-Za-z0-9_-]+$/.test(meta)) {
        return err(res, 400, 'BAD_REQUEST');
      }
      if (d) {
        if (d.n !== n || d.bytes !== bytes) return err(res, 409, 'CONFLICT');
        return send(res, 200, { state: d.state, have: [...d.chunks.keys()].sort((a, b) => a - b) });
      }
      if (bytes - 16 * n > MAX_DROP) return err(res, 413, 'TOO_LARGE', 'Over 100 MB');
      if (S.relayFull) return err(res, 429, 'RELAY_FULL', '2 GB pending for this Mac');
      d = { drop_id: id, mac_id: phone.mac_id, phone_id: phone.phone_id, n, bytes, meta, chunks: new Map(), state: 'uploading', created_at: Date.now() };
      S.drops.set(id, d);
      return send(res, 200, { state: d.state, have: [] });
    }
    if (!d) return err(res, 404, 'NOT_FOUND');
    if (req.method === 'PUT' && idx !== undefined) {
      const i = Number(idx);
      if (i >= d.n) return err(res, 400, 'BAD_REQUEST');
      const b = await body(req);
      if (b.length < 16 || b.length > CHUNK + 16) return err(res, 400, 'BAD_REQUEST');
      if (d.state === 'uploading') d.chunks.set(i, b);
      complete(d);
      return send(res, 200, { have_count: d.chunks.size });
    }
    if (req.method === 'GET' && !sub) return send(res, 200, dropView(d));
    if (req.method === 'POST' && sub === '/retry') {
      if (d.state !== 'failed' || !d.result?.retryable) return err(res, 409, 'CONFLICT');
      d.state = S.macs.get(d.mac_id)?.online ? 'delivering' : 'uploaded';
      delete d.result;
      return send(res, 200, dropView(d));
    }
  }
  return err(res, 404, 'NOT_FOUND');
}

async function control(req, res, path) {
  const j = req.method === 'POST' ? JSON.parse((await body(req, 1e6)).toString() || '{}') : {};
  let m;
  if (path === '/__test/reset') { reset(); return send(res, 200, {}); }
  if (path === '/__test/log') return send(res, 200, S.log);
  if (path === '/__test/reports') { if (req.method === 'POST') S.reportsOff = !!j.off; return send(res, 200, S.reports); }
  if (path === '/__test/macs') {
    const mac = { mac_id: b64u(16), mac_name: j.mac_name || 'Studio Mac', online: !!j.online };
    S.macs.set(mac.mac_id, mac);
    return send(res, 201, mac);
  }
  if ((m = /^\/__test\/macs\/([\w-]+)\/(pairing|online|revoke)$/.exec(path))) {
    const mac = S.macs.get(m[1]);
    if (!mac) return err(res, 404, 'NOT_FOUND');
    if (m[2] === 'pairing') {
      const code = Array.from({ length: 6 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
      S.codes.set(code, { mac_id: mac.mac_id, expires: Date.now() + 600_000 });
      return send(res, 201, { code });
    }
    if (m[2] === 'online') {
      mac.online = !!j.online;
      if (mac.online) for (const d of S.drops.values()) if (d.mac_id === mac.mac_id && d.state === 'uploaded') d.state = 'delivering';
      return send(res, 200, mac);
    }
    for (const [k, p] of S.phones) if (p.mac_id === mac.mac_id) S.phones.delete(k);
    return send(res, 204);
  }
  if ((m = /^\/__test\/drops\/([0-9a-f-]{36})(\/ack)?$/.exec(path))) {
    const d = S.drops.get(m[1]);
    if (!d) return err(res, 404, 'NOT_FOUND');
    if (m[2]) {
      d.result = j.result;
      d.state = j.result.status;
      // Leader ruling 1: a retryable failure keeps the chunks for /retry.
      if (['placed', 'duplicate'].includes(d.state) || (d.state === 'failed' && !j.result.retryable)) d.chunks.clear();
      return send(res, 200, dropView(d));
    }
    return send(res, 200, {
      ...dropView(d), n: d.n, bytes: d.bytes, meta: d.meta,
      chunks: Array.from({ length: d.n }, (_, i) => d.chunks.get(i)?.toString('base64url') ?? null),
    });
  }
  if (path === '/__test/drops') return send(res, 200, [...S.drops.values()].map(dropView));
  if (path === '/__test/fault') { S.faults.push({ path: j.path, times: j.times ?? 1, status: j.status, code: j.code, ms: j.ms }); return send(res, 200, {}); }
  if (path === '/__test/fault/clear') { S.faults = []; return send(res, 200, {}); }
  if (path === '/__test/relay-full') { S.relayFull = !!j.on; return send(res, 200, {}); }
  return err(res, 404, 'NOT_FOUND');
}

async function staticFile(req, res, path) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return err(res, 405, 'BAD_REQUEST');
  let rel = path === '/' || path === '/p' || path === '/p/' ? (path === '/' ? 'index.html' : 'p.html') : path.slice(1);
  rel = normalize(rel).replace(/^(\.\.[/\\])+/, '');
  const file = join(DIST, rel);
  if (!file.startsWith(DIST)) return err(res, 404, 'NOT_FOUND');
  try {
    if (!(await stat(file)).isFile()) throw new Error('dir');
    const data = await readFile(file);
    const ext = extname(file);
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Security-Policy': CSP,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': rel.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  } catch {
    err(res, 404, 'NOT_FOUND');
  }
}

export function start(port = PORT) {
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    try {
      if (path.startsWith('/__test/')) return await control(req, res, path);
      if (path.startsWith('/v1/')) {
        if (await fault(req, res, path)) return;
        const before = res.statusCode;
        await api(req, res, path);
        S.log.push(`${req.method} ${path} ${res.statusCode ?? before}`);
        return;
      }
      return await staticFile(req, res, path);
    } catch (e) {
      if (!res.headersSent) err(res, e.status || 500, e.status === 413 ? 'TOO_LARGE' : 'SERVER', e.message);
    }
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  start().then(() => console.log(`fake relay on http://127.0.0.1:${PORT}`));
}
