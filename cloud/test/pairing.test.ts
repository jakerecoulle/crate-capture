import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { call, newCodeFor, newMac, openSocket, pairPhone } from './helpers';

const dirStub = (key: string) => env.DIRECTORY.get(env.DIRECTORY.idFromName(key));
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const mbStub = (macId: string) => env.MAILBOX.get(env.MAILBOX.idFromName(macId));

describe('pairing', () => {
  it('creates a Mac and a code in the contract shape', async () => {
    const mac = await newMac();
    expect(mac.mac_id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(mac.mac_secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const { code, expires_at } = await newCodeFor(mac);
    expect(code).toMatch(/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{3}-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{3}$/);
    expect(expires_at).toMatch(ISO);
    expect(Date.parse(expires_at) - Date.now()).toBeGreaterThan(9 * 60_000);
    expect(Date.parse(expires_at) - Date.now()).toBeLessThanOrEqual(10 * 60_000);
  });

  it('claims with or without the dash, lowercase too, and tells the device', async () => {
    const mac = await newMac('Studio Mac');
    const sock = await openSocket(mac);
    const { code } = await newCodeFor(mac);
    const r = await call('POST', '/v1/pair/claim', { body: { code: code.toLowerCase().replace('-', ''), phone_name: "Jo's iPhone" } });
    expect(r.status).toBe(201);
    const p = (await r.json()) as Record<string, string>;
    expect(Object.keys(p).sort()).toEqual(['mac_id', 'mac_name', 'phone_id', 'phone_token']);
    expect(p.mac_id).toBe(mac.mac_id);
    expect(p.mac_name).toBe('Studio Mac');
    expect(await sock.next('phone_paired')).toEqual({ t: 'phone_paired', phone_id: p.phone_id, phone_name: "Jo's iPhone" });
  });

  it('is single use', async () => {
    const mac = await newMac();
    const { code } = await newCodeFor(mac);
    expect((await call('POST', '/v1/pair/claim', { body: { code, phone_name: 'A' } })).status).toBe(201);
    const again = await call('POST', '/v1/pair/claim', { body: { code, phone_name: 'B' } });
    expect(again.status).toBe(404);
    expect(await again.json()).toMatchObject({ code: 'PAIR_CODE' });
  });

  it('a new code replaces the old one', async () => {
    const mac = await newMac();
    const first = await newCodeFor(mac);
    const second = await newCodeFor(mac);
    expect((await call('POST', '/v1/pair/claim', { body: { code: first.code, phone_name: 'A' } })).status).toBe(404);
    expect((await call('POST', '/v1/pair/claim', { body: { code: second.code, phone_name: 'A' } })).status).toBe(201);
  });

  it('expires after 10 minutes', async () => {
    const mac = await newMac();
    const { code } = await newCodeFor(mac);
    const key = code.replace('-', '');
    const past = Date.now() - 1;
    await runInDurableObject(mbStub(mac.mac_id), async (_i, s) => { s.storage.sql.exec('UPDATE pairing SET expires_at = ?', past); });
    await runInDurableObject(dirStub(`code:${key}`), async (_i, s) => { s.storage.sql.exec("UPDATE kv SET v = ? WHERE k = 'expires_at'", String(past)); });
    const r = await call('POST', '/v1/pair/claim', { body: { code, phone_name: 'A' } });
    expect(r.status).toBe(404);
    expect(await r.json()).toMatchObject({ code: 'PAIR_CODE' });
  });

  it('the Mailbox alone also refuses an expired code (the Directory is only routing)', async () => {
    const mac = await newMac();
    const { code } = await newCodeFor(mac);
    await runInDurableObject(mbStub(mac.mac_id), async (_i, s) => { s.storage.sql.exec('UPDATE pairing SET expires_at = ?', Date.now() - 1); });
    expect((await call('POST', '/v1/pair/claim', { body: { code, phone_name: 'A' } })).status).toBe(404);
  });

  it('allows 20 claim tries per client per 10 minutes, then 429 with retry_after', async () => {
    const ip = '203.0.113.7';
    for (let k = 0; k < 20; k++) {
      // a fresh code each time, so the per-code limit (5) never bites
      const r = await call('POST', '/v1/pair/claim', { ip, body: { code: `ZZ${'23456789ABCDEFGHJKMNPQRSTUVWXYZ'[k]}-Z22`, phone_name: 'A' } });
      expect(r.status).toBe(404);
    }
    const mac = await newMac();
    const { code } = await newCodeFor(mac);
    const r = await call('POST', '/v1/pair/claim', { ip, body: { code, phone_name: 'A' } });
    expect(r.status).toBe(429);
    const j = (await r.json()) as { code: string; retry_after: number };
    expect(j.code).toBe('RATE_LIMITED');
    expect(j.retry_after).toBeGreaterThan(500);
    expect(j.retry_after).toBeLessThanOrEqual(600);
    // The code is still good from another client.
    expect((await call('POST', '/v1/pair/claim', { body: { code, phone_name: 'A' } })).status).toBe(201);
  });

  it('allows 5 tries per code, then 429 even from fresh IPs', async () => {
    for (let k = 0; k < 5; k++) expect((await call('POST', '/v1/pair/claim', { body: { code: 'XYZ-234', phone_name: 'A' } })).status).toBe(404);
    const r = await call('POST', '/v1/pair/claim', { body: { code: 'XYZ-234', phone_name: 'A' } });
    expect(r.status).toBe(429);
  });

  it('a malformed code is PAIR_CODE, a missing phone_name is BAD_REQUEST', async () => {
    expect((await call('POST', '/v1/pair/claim', { body: { code: '000-000', phone_name: 'A' } })).status).toBe(404);
    expect((await call('POST', '/v1/pair/claim', { body: { code: 'ABC-234' } })).status).toBe(400);
    expect((await call('POST', '/v1/pair/claim', { body: 'not json' })).status).toBe(400);
  });

  it('POST /v1/macs needs a name', async () => {
    expect((await call('POST', '/v1/macs', { body: {} })).status).toBe(400);
    expect((await call('POST', '/v1/macs', { body: { name: 'x'.repeat(65) } })).status).toBe(400);
  });

  it('lists phones with names and times', async () => {
    const mac = await newMac();
    const p = await pairPhone(mac, 'Pixel');
    const r = await call('GET', `/v1/macs/${mac.mac_id}/phones`, { token: mac.mac_secret });
    const { phones } = (await r.json()) as { phones: Record<string, unknown>[] };
    expect(phones).toHaveLength(1);
    expect(phones[0]).toMatchObject({ phone_id: p.phone_id, phone_name: 'Pixel' });
    expect(Object.keys(phones[0]).sort()).toEqual(['last_used_at', 'paired_at', 'phone_id', 'phone_name']);
    expect(phones[0].paired_at).toMatch(ISO);
    expect(phones[0].last_used_at).toBeNull();
    // a phone call stamps last_used_at
    await call('GET', `/v1/drops/${'0190a000-0000-7000-8000-000000000000'}`, { token: p.phone_token });
    const again = (await (await call('GET', `/v1/macs/${mac.mac_id}/phones`, { token: mac.mac_secret })).json()) as { phones: Record<string, unknown>[] };
    expect(again.phones[0].last_used_at).toMatch(ISO);
  });
});
