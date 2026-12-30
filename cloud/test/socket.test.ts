import { SELF, env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { BASE, call, fakeChunks, newMac, openSocket, pairPhone, uploadAll, uuid7 } from './helpers';

const mb = (macId: string) => env.MAILBOX.get(env.MAILBOX.idFromName(macId));
const sql = (macId: string, q: string, ...args: unknown[]) =>
  runInDurableObject(mb(macId), async (_i, s) => s.storage.sql.exec(q, ...args).toArray());

async function setup() {
  const mac = await newMac('Studio Mac');
  const phone = await pairPhone(mac);
  return { mac, phone, t: phone.phone_token };
}

describe('websocket', () => {
  it('needs the Mac secret and an upgrade', async () => {
    const { mac, t } = await setup();
    const url = `${BASE}/v1/macs/${mac.mac_id}/socket`;
    expect((await SELF.fetch(url, { headers: { Upgrade: 'websocket' } })).status).toBe(401);
    expect((await SELF.fetch(url, { headers: { Upgrade: 'websocket', Authorization: `Bearer ${t}` } })).status).toBe(401);
    expect((await SELF.fetch(url, { headers: { Authorization: `Bearer ${mac.mac_secret}` } })).status).toBe(400);
  });

  it('welcome, push on a complete upload, ack placed -> chunks gone, status row without names', async () => {
    const { mac, t } = await setup();
    const sock = await openSocket(mac, false);
    sock.send({ t: 'hello', device_version: '2.1.0' });
    expect(await sock.next('welcome')).toEqual({ t: 'welcome', mac_name: 'Studio Mac' });

    const id = uuid7();
    const chunks = fakeChunks(2, 300);
    const meta = await uploadAll(t, id, chunks);
    const push = await sock.next('drop');
    expect(push).toEqual({ t: 'drop', drop_id: id, n: 2, bytes: chunks[0].byteLength + chunks[1].byteLength, meta, created_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/) });
    expect(await (await call('GET', `/v1/drops/${id}`, { token: t })).json()).toEqual({ drop_id: id, state: 'delivering', mac_online: true });

    sock.send({ t: 'ack', drop_id: id, result: { status: 'placed', track_number: 7, track_name: 'Secret Song', bar: 33 } });
    await sock.none(100);
    const st = (await (await call('GET', `/v1/drops/${id}`, { token: t })).json()) as Record<string, unknown>;
    expect(st).toEqual({ drop_id: id, state: 'placed', result: { status: 'placed', track_number: 7, bar: 33 }, mac_online: true });
    const [row] = await sql(mac.mac_id, 'SELECT * FROM drops WHERE drop_id = ?', id);
    expect(JSON.stringify(row)).not.toContain('Secret Song');
    expect(row.meta).toBeNull();
    expect(await sql(mac.mac_id, 'SELECT i FROM chunks WHERE drop_id = ?', id)).toEqual([]);
    expect((await call('GET', `/v1/drops/${id}/chunks/0`, { token: mac.mac_secret })).status).toBe(404);
  });

  it('pings get pongs (auto-response)', async () => {
    const { mac } = await setup();
    const sock = await openSocket(mac);
    sock.send('ping');
    expect(await sock.next('pong')).toBe('pong');
  });

  it('delivers what arrived while offline on connect, in order', async () => {
    const { mac, t } = await setup();
    const a = uuid7();
    await uploadAll(t, a, fakeChunks(1, 10));
    const b = uuid7();
    await uploadAll(t, b, fakeChunks(1, 20));
    const unfinished = uuid7();
    await call('PUT', `/v1/drops/${unfinished}`, { token: t, headers: { 'X-Meta': 'A'.repeat(60), 'X-Chunks': '1', 'X-Bytes': '40' } });
    const sock = await openSocket(mac);
    expect((await sock.next('drop')).drop_id).toBe(a);
    expect((await sock.next('drop')).drop_id).toBe(b);
    await sock.none();
  });

  it('redelivers on reconnect when no ack came', async () => {
    const { mac, t } = await setup();
    const first = await openSocket(mac);
    const id = uuid7();
    await uploadAll(t, id, fakeChunks(1, 10));
    expect((await first.next('drop')).drop_id).toBe(id);
    first.ws.close(1000, 'bye');
    await new Promise((r) => setTimeout(r, 100));
    const second = await openSocket(mac);
    expect((await second.next('drop')).drop_id).toBe(id);
  });

  it('redelivers after 60 s without an ack (alarm)', async () => {
    const { mac, t } = await setup();
    const sock = await openSocket(mac);
    const id = uuid7();
    await uploadAll(t, id, fakeChunks(1, 10));
    await sock.next('drop');
    // not due yet: nothing
    await runDurableObjectAlarm(mb(mac.mac_id));
    await sock.none(100);
    await sql(mac.mac_id, 'UPDATE drops SET pushed_at = ? WHERE drop_id = ?', Date.now() - 61_000, id);
    expect(await runDurableObjectAlarm(mb(mac.mac_id))).toBe(true);
    expect((await sock.next('drop')).drop_id).toBe(id);
    const alarm = await runInDurableObject(mb(mac.mac_id), (_i, s) => s.storage.getAlarm());
    expect(alarm! - Date.now()).toBeGreaterThan(50_000); // next redelivery check ~60 s out
  });

  it('waiting keeps the chunks and stops redelivery; a later ack finalizes', async () => {
    const { mac, t } = await setup();
    const sock = await openSocket(mac);
    const id = uuid7();
    await uploadAll(t, id, fakeChunks(1, 10));
    await sock.next('drop');
    sock.send({ t: 'ack', drop_id: id, result: { status: 'waiting' } });
    await sock.none(100);
    expect(await (await call('GET', `/v1/drops/${id}`, { token: t })).json()).toMatchObject({ state: 'waiting', result: { status: 'waiting' } });
    expect((await call('GET', `/v1/drops/${id}/chunks/0`, { token: mac.mac_secret })).status).toBe(200);
    sock.send({ t: 'ack', drop_id: id, result: { status: 'duplicate', track_number: 3, bar: 9 } });
    await sock.none(100);
    expect(await (await call('GET', `/v1/drops/${id}`, { token: t })).json()).toMatchObject({ state: 'duplicate', result: { status: 'duplicate', track_number: 3, bar: 9 } });
    expect((await call('GET', `/v1/drops/${id}/chunks/0`, { token: mac.mac_secret })).status).toBe(404);
  });

  it('failed keeps code and message; junk acks are ignored', async () => {
    const { mac, t } = await setup();
    const sock = await openSocket(mac);
    const id = uuid7();
    await uploadAll(t, id, fakeChunks(1, 10));
    await sock.next('drop');
    sock.send('{not json');
    sock.send({ t: 'ack', drop_id: id, result: { status: 'inserted' } });
    sock.send({ t: 'ack', drop_id: uuid7(), result: { status: 'placed' } });
    await sock.none(100);
    expect(await (await call('GET', `/v1/drops/${id}`, { token: t })).json()).toMatchObject({ state: 'delivering' });
    sock.send({ t: 'ack', drop_id: id, result: { status: 'failed', code: 'BAD_AUDIO', message: "Couldn't read that audio" } });
    await sock.none(100);
    expect(await (await call('GET', `/v1/drops/${id}`, { token: t })).json()).toMatchObject({
      state: 'failed', result: { status: 'failed', code: 'BAD_AUDIO', message: "Couldn't read that audio", retryable: false },
    });
    // a late duplicate ack cannot change a final state
    sock.send({ t: 'ack', drop_id: id, result: { status: 'placed', track_number: 1 } });
    await sock.none(100);
    expect(await (await call('GET', `/v1/drops/${id}`, { token: t })).json()).toMatchObject({ state: 'failed' });
  });

  it('refuses a second socket with ALREADY_CONNECTED and close 4009; the first keeps working', async () => {
    const { mac, t } = await setup();
    const first = await openSocket(mac);
    const second = await openSocket(mac, false);
    expect(await second.next('error')).toMatchObject({ t: 'error', code: 'ALREADY_CONNECTED' });
    expect(await second.next('close')).toEqual({ t: 'close', code: 4009 });
    const id = uuid7();
    await uploadAll(t, id, fakeChunks(1, 10));
    expect((await first.next('drop')).drop_id).toBe(id);
  });

  it('lets a new socket replace one that has been silent for over 90 s', async () => {
    const { mac } = await setup();
    const first = await openSocket(mac);
    await runInDurableObject(mb(mac.mac_id), async (_i, s) => {
      for (const ws of s.getWebSockets()) ws.serializeAttachment({ hello: true, at: Date.now() - 120_000 });
    });
    const second = await openSocket(mac);
    expect(await first.next('close')).toMatchObject({ t: 'close', code: 4008 });
    second.send('ping');
    expect(await second.next('pong')).toBe('pong');
  });

  it('re-sends waiting drops on every connect and keeps them waiting (ruling 6, #156)', async () => {
    const { mac, t } = await setup();
    const first = await openSocket(mac);
    const id = uuid7();
    const meta = await uploadAll(t, id, fakeChunks(1, 10));
    await first.next('drop');
    first.send({ t: 'ack', drop_id: id, result: { status: 'waiting' } });
    await first.none(100);
    first.ws.close(1000, 'Live quit');
    await new Promise((r) => setTimeout(r, 100));

    const second = await openSocket(mac);
    expect(await second.next('drop')).toMatchObject({ drop_id: id, meta });
    expect(await (await call('GET', `/v1/drops/${id}`, { token: t })).json()).toMatchObject({ state: 'waiting' });
    // not on the 60 s clock: an overdue alarm does not resend it
    await runInDurableObject(mb(mac.mac_id), async (_i, s) => { s.storage.sql.exec('UPDATE drops SET pushed_at = ?', Date.now() - 120_000); });
    await runDurableObjectAlarm(mb(mac.mac_id));
    await second.none(100);
    // the device re-holds it, then Drop in finalizes it
    second.send({ t: 'ack', drop_id: id, result: { status: 'waiting' } });
    second.send({ t: 'ack', drop_id: id, result: { status: 'placed', track_number: 4, bar: 1 } });
    await second.none(100);
    expect(await (await call('GET', `/v1/drops/${id}`, { token: t })).json()).toMatchObject({ state: 'placed' });
  });
});
