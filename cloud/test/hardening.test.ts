// Hardening (contracts/relay-v1.md "Hardening"): signup and claim throttles keyed by a salted client hash,
// per-Mac daily caps, the 500 MiB pending cap, idle-Mac cleanup and RELAY_MODE. Free plan: DO counters only.
import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import worker from '../src/index';
import { relayMode } from '../src/util';
import { BASE, CT, call, fakeChunks, fakeMeta, freshIp, newMac, openSocket, pairPhone, uploadAll, uuid7 } from './helpers';

const DAY = 24 * 3600_000;
const mb = (macId: string) => env.MAILBOX.get(env.MAILBOX.idFromName(macId));
const dirStub = (k: string) => env.DIRECTORY.get(env.DIRECTORY.idFromName(k));
const sql = (macId: string, q: string, ...args: unknown[]) =>
  runInDurableObject(mb(macId), async (_i, s) => s.storage.sql.exec(q, ...args).toArray());
const dirSql = (k: string, q: string, ...args: unknown[]) =>
  runInDurableObject(dirStub(k), async (_i, s) => s.storage.sql.exec(q, ...args).toArray());
const today = () => new Date().toISOString().slice(0, 10);
const toMidnight = () => Math.ceil((Math.floor(Date.now() / DAY) * DAY + DAY - Date.now()) / 1000);

async function hex(s: string) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  return Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('');
}
/** The Worker's client key for an IP, rebuilt from the day's salt (as the Worker does). */
async function clientKey(ip: string) {
  const salt = await dirStub(`salt:${today()}`).salt(Date.now());
  return hex(`${salt}:${ip}`);
}
/** Sets a Directory counter to n for the rest of today. */
async function seedCounter(bucket: string, n: number) {
  const end = Math.floor(Date.now() / DAY) * DAY + DAY;
  await dirSql(bucket, "INSERT INTO kv (k, v) VALUES ('end', ?), ('n', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", String(end), String(n));
}
const declare = (t: string, n: number, bytes: number, id = uuid7()) =>
  call('PUT', `/v1/drops/${id}`, { token: t, headers: { 'X-Meta': fakeMeta(), 'X-Chunks': String(n), 'X-Bytes': String(bytes) } });
const seedDrops = (macId: string, count: number, bytes: number, createdAt: number) =>
  sql(macId, `WITH RECURSIVE c(k) AS (SELECT 0 UNION ALL SELECT k + 1 FROM c WHERE k + 1 < ?)
    INSERT INTO drops (drop_id, phone_id, state, n, bytes, created_at, expires_at)
    SELECT 'seed-' || k, 'other', 'placed', 1, ?, ?, ? FROM c`, count, bytes, createdAt, Date.now() + DAY);

describe('signup throttle (POST /v1/macs)', () => {
  it('5 per hour per client, then 429 RATE_LIMITED with retry_after; another client is unaffected', async () => {
    const ip = freshIp();
    for (let k = 0; k < 5; k++) await newMac('M', ip);
    const r = await call('POST', '/v1/macs', { ip, body: { name: 'M' } });
    expect(r.status).toBe(429);
    const j = (await r.json()) as { code: string; retry_after: number };
    expect(j.code).toBe('RATE_LIMITED');
    expect(j.retry_after).toBeGreaterThan(3500);
    expect(j.retry_after).toBeLessThanOrEqual(3600);
    expect(r.headers.get('Retry-After')).toBe(String(j.retry_after));
    await newMac('M', freshIp());
  });

  it('20 per day per client: the day counter is keyed by the salted hash, never the raw IP', async () => {
    const ip = freshIp();
    const key = await clientKey(ip);
    await seedCounter(`rl:macs-d:${key}`, 20);
    const r = await call('POST', '/v1/macs', { ip, body: { name: 'M' } });
    expect(r.status).toBe(429);
    { const b: any = await r.json(); expect(b.code).toBe('RATE_LIMITED'); expect(Math.abs(b.retry_after - toMidnight())).toBeLessThanOrEqual(2); }
    // the hourly bucket for that client exists under the hash and holds no IP
    const rows = JSON.stringify(await dirSql(`rl:macs-h:${key}`, 'SELECT * FROM kv'));
    expect(rows).toContain('"n"');
    expect(rows).not.toContain(ip);
    // a raw-IP bucket name is never used
    expect(await dirSql(`rl:macs-h:${ip}`, 'SELECT * FROM kv')).toEqual([]);
  });

  it('500 per UTC day for the whole relay', async () => {
    const bucket = `rl:macs-all:${today()}`;
    const [before] = await dirSql(bucket, "SELECT v FROM kv WHERE k = 'n'");
    await seedCounter(bucket, 500);
    try {
      const r = await call('POST', '/v1/macs', { ip: freshIp(), body: { name: 'M' } });
      expect(r.status).toBe(429);
      { const b: any = await r.json(); expect(b.code).toBe('RATE_LIMITED'); expect(Math.abs(b.retry_after - toMidnight())).toBeLessThanOrEqual(2); }
    } finally {
      await seedCounter(bucket, Number(before?.v ?? 0));
    }
    await newMac('M', freshIp());
  });

  it('the salt is random per day and deletes itself within two days', async () => {
    const a = await dirStub(`salt:${today()}`).salt(Date.now());
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(await dirStub(`salt:${today()}`).salt(Date.now())).toBe(a);
    expect(await dirStub('salt:2000-01-01').salt(Date.now())).not.toBe(a);
    const at = await runInDurableObject(dirStub(`salt:${today()}`), (_i, s) => s.storage.getAlarm());
    expect(at! - Date.now()).toBeLessThanOrEqual(2 * DAY);
  });
});

describe('per-Mac daily caps (PUT /v1/drops/:id)', () => {
  it('200 drops a day per Mac across phones, then 429 DAILY_LIMIT until UTC midnight', async () => {
    const mac = await newMac();
    const { phone_token: t } = await pairPhone(mac);
    await seedDrops(mac.mac_id, 199, 17, Date.now());
    expect((await declare(t, 1, 17)).status).toBe(200); // the 200th
    const r = await declare(t, 1, 17);
    expect(r.status).toBe(429);
    expect(await r.json()).toMatchObject({ code: 'DAILY_LIMIT', retry_after: toMidnight() });
    expect(r.headers.get('Retry-After')).toBe(String(toMidnight()));
    // another phone on the same Mac shares the Mac's budget
    const other = await pairPhone(mac, 'Other');
    expect((await declare(other.phone_token, 1, 17)).status).toBe(429);
    // yesterday's drops do not count
    await sql(mac.mac_id, 'UPDATE drops SET created_at = ?', Date.now() - DAY - 60_000);
    expect((await declare(t, 1, 17)).status).toBe(200);
  });

  it('2 GiB uploaded a day per Mac, then 429 DAILY_LIMIT; a drop that still fits is fine', async () => {
    const mac = await newMac();
    const { phone_token: t } = await pairPhone(mac);
    // 2 GiB minus 50 chunks' worth, all placed (not pending) today
    await seedDrops(mac.mac_id, 1, 2 * 1024 ** 3 - 50 * CT, Date.now());
    expect((await declare(t, 50, 50 * CT)).status).toBe(200);
    const r = await declare(t, 1, 17);
    expect(r.status).toBe(429);
    expect(await r.json()).toMatchObject({ code: 'DAILY_LIMIT' });
  });

  it('RELAY_FULL suggests a minute when the Mac is online', async () => {
    const mac = await newMac();
    const { phone_token: t } = await pairPhone(mac);
    await openSocket(mac);
    await sql(mac.mac_id, "INSERT INTO drops (drop_id, phone_id, state, n, bytes, created_at, expires_at) VALUES ('seed', 'other', 'waiting', 1, ?, ?, ?)",
      500 * 1024 * 1024, Date.now() - 2 * DAY, Date.now() + DAY);
    const r = await declare(t, 1, 17);
    expect(r.status).toBe(429);
    expect(await r.json()).toMatchObject({ code: 'RELAY_FULL', retry_after: 60 });
  });
});

describe('idle Macs (60 days without a socket)', () => {
  it('the alarm deletes the Mailbox and every Directory route', async () => {
    const mac = await newMac();
    const phone = await pairPhone(mac);
    await uploadAll(phone.phone_token, uuid7(), fakeChunks(1, 10));
    const hashes = [await hex(mac.mac_secret), await hex(phone.phone_token)];
    for (const h of hashes) expect(await dirStub(`tok:${h}`).route()).toBe(mac.mac_id);
    await sql(mac.mac_id, "UPDATE meta SET v = ? WHERE k = 'last_seen'", String(Date.now() - 61 * DAY));

    expect(await runDurableObjectAlarm(mb(mac.mac_id))).toBe(true);
    for (const h of hashes) expect(await dirStub(`tok:${h}`).route()).toBeNull();
    for (const tbl of ['meta', 'phones', 'drops', 'chunks']) expect(await sql(mac.mac_id, `SELECT * FROM ${tbl}`)).toEqual([]);
    expect(await runInDurableObject(mb(mac.mac_id), (_i, s) => s.storage.getAlarm())).toBeNull();
    expect((await call('GET', `/v1/macs/${mac.mac_id}/phones`, { token: mac.mac_secret })).status).toBe(401);
    expect((await declare(phone.phone_token, 1, 17)).status).toBe(401);
  });

  it('a socket connect restarts the clock; a socket held open all along keeps the Mac', async () => {
    const mac = await newMac();
    await sql(mac.mac_id, "UPDATE meta SET v = ? WHERE k = 'last_seen'", String(Date.now() - 59 * DAY));
    const sock = await openSocket(mac);
    const [row] = await sql(mac.mac_id, "SELECT v FROM meta WHERE k = 'last_seen'");
    expect(Date.now() - Number(row.v)).toBeLessThan(60_000);
    const at = await runInDurableObject(mb(mac.mac_id), (_i, s) => s.storage.getAlarm());
    expect(at! - Date.now()).toBeGreaterThan(60 * DAY - 120_000);

    await sql(mac.mac_id, "UPDATE meta SET v = ? WHERE k = 'last_seen'", String(Date.now() - 61 * DAY));
    await runInDurableObject(mb(mac.mac_id), (_i, s) => s.storage.setAlarm(Date.now() + 10));
    await runDurableObjectAlarm(mb(mac.mac_id));
    expect((await call('GET', `/v1/macs/${mac.mac_id}/phones`, { token: mac.mac_secret })).status).toBe(200);
    sock.ws.close(1000, 'bye');
  });

  it('a Mac from before the hardening (no last_seen) gets 60 days from its next activity', async () => {
    const mac = await newMac();
    await sql(mac.mac_id, "DELETE FROM meta WHERE k = 'last_seen'");
    await runInDurableObject(mb(mac.mac_id), (_i, s) => s.storage.deleteAlarm());
    await call('POST', `/v1/macs/${mac.mac_id}/pairing`, { token: mac.mac_secret });
    const [row] = await sql(mac.mac_id, "SELECT v FROM meta WHERE k = 'last_seen'");
    expect(Date.now() - Number(row.v)).toBeLessThan(60_000);
    expect(await runDurableObjectAlarm(mb(mac.mac_id))).toBe(true); // the pairing expiry alarm: Mac kept
    expect((await call('GET', `/v1/macs/${mac.mac_id}/phones`, { token: mac.mac_secret })).status).toBe(200);
  });
});

describe('RELAY_MODE', () => {
  const as = (mode: string, method: string, path: string, init: RequestInit = {}) =>
    worker.fetch(new Request(`${BASE}${path}`, { method, ...init, headers: { 'CF-Connecting-IP': freshIp(), ...(init.headers ?? {}) } }),
      { ...env, RELAY_MODE: mode } as never);
  const auth = (t: string, h: Record<string, string> = {}) => ({ headers: { Authorization: `Bearer ${t}`, ...h } });

  it('parses on | paused | off; missing is on, unknown is off', () => {
    expect(relayMode(undefined)).toBe('on');
    expect(relayMode('')).toBe('on');
    expect(relayMode(' Paused ')).toBe('paused');
    expect(relayMode('off')).toBe('off');
    expect(relayMode('of')).toBe('off');
    expect(env.RELAY_MODE).toBe('on'); // wrangler.toml default
  });

  it('paused: signups and uploads 503 RELAY_PAUSED; pairing, status, chunks to the Mac and the socket keep working', async () => {
    const mac = await newMac();
    const phone = await pairPhone(mac);
    const id = uuid7();
    await uploadAll(phone.phone_token, id, fakeChunks(1, 10));

    const s = await as('paused', 'POST', '/v1/macs', { body: JSON.stringify({ name: 'M' }) });
    expect(s.status).toBe(503);
    expect(s.headers.get('Retry-After')).toBe('3600');
    expect(await s.json()).toMatchObject({ code: 'RELAY_PAUSED' });
    const h = await as('paused', 'PUT', `/v1/drops/${uuid7()}`, auth(phone.phone_token, { 'X-Meta': fakeMeta(), 'X-Chunks': '1', 'X-Bytes': '17' }));
    expect(h.status).toBe(503);
    expect(await h.json()).toMatchObject({ code: 'RELAY_PAUSED' });
    expect((await as('paused', 'PUT', `/v1/drops/${id}/chunks/0`, { ...auth(phone.phone_token), body: new Uint8Array(26) })).status).toBe(503);

    expect((await as('paused', 'GET', `/v1/drops/${id}`, auth(phone.phone_token))).status).toBe(200);
    expect((await as('paused', 'GET', `/v1/drops/${id}/chunks/0`, auth(mac.mac_secret))).status).toBe(200);
    expect((await as('paused', 'POST', `/v1/macs/${mac.mac_id}/pairing`, auth(mac.mac_secret))).status).toBe(201);
    expect((await as('paused', 'GET', `/v1/macs/${mac.mac_id}/socket`, auth(mac.mac_secret, { Upgrade: 'websocket' }))).status).toBe(101);
  });

  it('off: every API call 503 RELAY_PAUSED; GET /p shows the notice, other pages 503', async () => {
    const mac = await newMac();
    for (const [m, p] of [['POST', '/v1/macs'], ['GET', `/v1/macs/${mac.mac_id}/phones`], ['GET', `/v1/macs/${mac.mac_id}/socket`], ['POST', '/v1/pair/claim']]) {
      const r = await as('off', m, p, auth(mac.mac_secret));
      expect(r.status).toBe(503);
      expect(await r.json()).toMatchObject({ code: 'RELAY_PAUSED', message: 'The shared relay is off for now' });
    }
    const p = await as('off', 'GET', '/p');
    expect(p.status).toBe(200);
    expect(p.headers.get('Content-Type')).toMatch(/text\/html/);
    expect(p.headers.get('Content-Security-Policy')).toContain("default-src 'self'");
    expect(await p.text()).toContain('This relay is off for now');
    expect((await as('off', 'GET', '/')).status).toBe(503);
    // the Mac's data is untouched: on again, it answers
    expect((await call('GET', `/v1/macs/${mac.mac_id}/phones`, { token: mac.mac_secret })).status).toBe(200);
  });
});
