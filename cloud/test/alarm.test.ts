import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { call, fakeChunks, newMac, openSocket, pairPhone, uploadAll, uuid7 } from './helpers';

const mb = (macId: string) => env.MAILBOX.get(env.MAILBOX.idFromName(macId));
const sql = (macId: string, q: string, ...args: unknown[]) =>
  runInDurableObject(mb(macId), async (_i, s) => s.storage.sql.exec(q, ...args).toArray());
const DAY = 24 * 3600_000;

describe('expiry alarm', () => {
  it('is set 7 days out when a drop is created', async () => {
    const mac = await newMac();
    const { phone_token: t } = await pairPhone(mac);
    await sql(mac.mac_id, 'DELETE FROM pairing'); // the 10-min pairing cleanup would come first
    await uploadAll(t, uuid7(), fakeChunks(1, 10));
    const at = await runInDurableObject(mb(mac.mac_id), (_i, s) => s.storage.getAlarm());
    expect(at! - Date.now()).toBeGreaterThan(7 * DAY - 60_000);
    expect(at! - Date.now()).toBeLessThanOrEqual(7 * DAY);
  });

  it('deletes undelivered chunks after 7 days and sets expired; the status row goes 7 days later', async () => {
    const mac = await newMac();
    const { phone_token: t } = await pairPhone(mac);
    const done = uuid7();
    await uploadAll(t, done, fakeChunks(1, 10));
    const partial = uuid7();
    await call('PUT', `/v1/drops/${partial}`, { token: t, headers: { 'X-Meta': 'B'.repeat(60), 'X-Chunks': '2', 'X-Bytes': String(1024 * 1024 + 16 + 20) } });
    const fresh = uuid7();
    await uploadAll(t, fresh, fakeChunks(1, 10));
    await sql(mac.mac_id, 'UPDATE drops SET expires_at = ? WHERE drop_id IN (?, ?)', Date.now() - 1, done, partial);

    expect(await runDurableObjectAlarm(mb(mac.mac_id))).toBe(true);
    for (const id of [done, partial]) {
      expect(await (await call('GET', `/v1/drops/${id}`, { token: t })).json()).toMatchObject({ state: 'expired' });
    }
    expect(await sql(mac.mac_id, 'SELECT drop_id FROM chunks')).toEqual([{ drop_id: fresh }]);
    expect(await (await call('GET', `/v1/drops/${fresh}`, { token: t })).json()).toMatchObject({ state: 'uploaded' });
    // an expired drop refuses more chunks, and a late Mac gets nothing
    expect((await call('PUT', `/v1/drops/${partial}/chunks/0`, { token: t, body: new Uint8Array(1024 * 1024 + 16) })).status).toBe(409);
    const sock = await openSocket(mac);
    expect((await sock.next('drop')).drop_id).toBe(fresh);
    await sock.none();

    // status rows live 7 more days, then go
    const [row] = await sql(mac.mac_id, 'SELECT expires_at, meta FROM drops WHERE drop_id = ?', done);
    expect(row.meta).toBeNull();
    expect(Number(row.expires_at) - Date.now()).toBeGreaterThan(7 * DAY - 60_000);
    await sql(mac.mac_id, 'UPDATE drops SET expires_at = ? WHERE drop_id = ?', Date.now() - 1, done);
    await runDurableObjectAlarm(mb(mac.mac_id));
    expect((await call('GET', `/v1/drops/${done}`, { token: t })).status).toBe(404);
  });

  it('final status rows are removed after 7 days', async () => {
    const mac = await newMac();
    const { phone_token: t } = await pairPhone(mac);
    const sock = await openSocket(mac);
    const id = uuid7();
    await uploadAll(t, id, fakeChunks(1, 10));
    await sock.next('drop');
    sock.send({ t: 'ack', drop_id: id, result: { status: 'placed', track_number: 1, bar: 1 } });
    await sock.none(100);
    const [row] = await sql(mac.mac_id, 'SELECT expires_at FROM drops WHERE drop_id = ?', id);
    expect(Number(row.expires_at) - Date.now()).toBeGreaterThan(7 * DAY - 60_000);
    await sql(mac.mac_id, 'UPDATE drops SET expires_at = ? WHERE drop_id = ?', Date.now() - 1, id);
    await runDurableObjectAlarm(mb(mac.mac_id));
    expect(await sql(mac.mac_id, 'SELECT * FROM drops')).toEqual([]);
  });

  it('a retryable failure expires with its drop: chunks deleted, state expired', async () => {
    const mac = await newMac();
    const { phone_token: t } = await pairPhone(mac);
    const sock = await openSocket(mac);
    const id = uuid7();
    await uploadAll(t, id, fakeChunks(1, 10));
    await sock.next('drop');
    sock.send({ t: 'ack', drop_id: id, result: { status: 'failed', code: 'LIVE_BUSY', retryable: true } });
    await sock.none(100);
    await sql(mac.mac_id, 'UPDATE drops SET expires_at = ? WHERE drop_id = ?', Date.now() - 1, id);
    await runDurableObjectAlarm(mb(mac.mac_id));
    expect(await (await call('GET', `/v1/drops/${id}`, { token: t })).json()).toMatchObject({ state: 'expired' });
    expect(await sql(mac.mac_id, 'SELECT i FROM chunks')).toEqual([]);
    expect((await call('POST', `/v1/drops/${id}/retry`, { token: t })).status).toBe(409);
  });
});
