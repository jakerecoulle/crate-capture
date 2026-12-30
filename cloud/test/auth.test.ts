import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { call, fakeChunks, newMac, pairPhone, startDrop, uuid7 } from './helpers';

describe('auth', () => {
  it('stores only SHA-256 hashes of tokens', async () => {
    const mac = await newMac();
    const phone = await pairPhone(mac);
    const dump = await runInDurableObject(env.MAILBOX.get(env.MAILBOX.idFromName(mac.mac_id)), async (_i, s) =>
      JSON.stringify([s.storage.sql.exec('SELECT * FROM meta').toArray(), s.storage.sql.exec('SELECT * FROM phones').toArray()]));
    expect(dump).not.toContain(mac.mac_secret);
    expect(dump).not.toContain(phone.phone_token);
    expect(dump).toMatch(/[0-9a-f]{64}/);
  });

  it('401 without a token, with a wrong one, and with the other kind of token', async () => {
    const mac = await newMac();
    const other = await newMac();
    const phone = await pairPhone(mac);
    const fake = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    for (const token of [undefined, fake, other.mac_secret, phone.phone_token]) {
      const r = await call('GET', `/v1/macs/${mac.mac_id}/phones`, { token });
      expect(r.status).toBe(401);
      expect(await r.json()).toMatchObject({ code: 'UNAUTHORIZED' });
    }
    // A Mac secret cannot upload as a phone.
    expect((await startDrop(mac.mac_secret, uuid7(), fakeChunks(1))).status).toBe(401);
    // Garbage mac ids never reach a Mailbox.
    expect((await call('GET', '/v1/macs/short/phones', { token: mac.mac_secret })).status).toBe(401);
  });

  it('revoke: the phone token gets 401 on its next call', async () => {
    const mac = await newMac();
    const phone = await pairPhone(mac);
    const keep = await pairPhone(mac, 'Other');
    const drop = uuid7();
    expect((await startDrop(phone.phone_token, drop, fakeChunks(1))).status).toBe(200);
    const del = await call('DELETE', `/v1/macs/${mac.mac_id}/phones/${phone.phone_id}`, { token: mac.mac_secret });
    expect(del.status).toBe(204);
    expect((await call('GET', `/v1/drops/${drop}`, { token: phone.phone_token })).status).toBe(401);
    expect((await startDrop(phone.phone_token, uuid7(), fakeChunks(1))).status).toBe(401);
    expect((await startDrop(keep.phone_token, uuid7(), fakeChunks(1))).status).toBe(200);
    expect((await call('DELETE', `/v1/macs/${mac.mac_id}/phones/${phone.phone_id}`, { token: mac.mac_secret })).status).toBe(404);
  });

  it('DELETE /v1/macs/{id} wipes the Mailbox: every token is dead', async () => {
    const mac = await newMac();
    const phone = await pairPhone(mac);
    expect((await call('DELETE', `/v1/macs/${mac.mac_id}`, { token: phone.phone_token })).status).toBe(401);
    expect((await call('DELETE', `/v1/macs/${mac.mac_id}`, { token: mac.mac_secret })).status).toBe(204);
    expect((await call('GET', `/v1/macs/${mac.mac_id}/phones`, { token: mac.mac_secret })).status).toBe(401);
    expect((await startDrop(phone.phone_token, uuid7(), fakeChunks(1))).status).toBe(401);
    const left = await runInDurableObject(env.MAILBOX.get(env.MAILBOX.idFromName(mac.mac_id)), async (_i, s) =>
      s.storage.sql.exec("SELECT count(*) AS c FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf%' AND name NOT LIKE 'sqlite%'").one().c);
    // Only the empty schema the constructor re-creates on the next wake may remain.
    expect(Number(left)).toBeLessThanOrEqual(5);
  });

  it('a phone sees only its own drops', async () => {
    const mac = await newMac();
    const a = await pairPhone(mac, 'A');
    const b = await pairPhone(mac, 'B');
    const drop = uuid7();
    await startDrop(a.phone_token, drop, fakeChunks(1));
    expect((await call('GET', `/v1/drops/${drop}`, { token: b.phone_token })).status).toBe(404);
    expect((await call('GET', `/v1/drops/${drop}`, { token: a.phone_token })).status).toBe(200);
    expect((await call('GET', `/v1/drops/${drop}`, { token: mac.mac_secret })).status).toBe(200);
    // and can't take over its id
    expect((await startDrop(b.phone_token, drop, fakeChunks(1))).status).toBe(409);
  });
});
