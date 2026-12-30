import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { CT, call, fakeChunks, fakeMeta, newMac, pairPhone, startDrop, uploadAll, uuid7 } from './helpers';

const mb = (macId: string) => env.MAILBOX.get(env.MAILBOX.idFromName(macId));
export const sql = (macId: string, q: string, ...args: unknown[]) =>
  runInDurableObject(mb(macId), async (_i, s) => s.storage.sql.exec(q, ...args).toArray());

async function setup() {
  const mac = await newMac();
  const phone = await pairPhone(mac);
  return { mac, phone, t: phone.phone_token };
}
const declare = (t: string, n: number, bytes: number, id = uuid7()) =>
  call('PUT', `/v1/drops/${id}`, { token: t, headers: { 'X-Meta': fakeMeta(), 'X-Chunks': String(n), 'X-Bytes': String(bytes) } });

describe('chunked upload', () => {
  it('creates, uploads out of order, resumes and is idempotent', async () => {
    const { mac, t } = await setup();
    const id = uuid7();
    const chunks = fakeChunks(3, 5000);
    expect(await (await startDrop(t, id, chunks)).json()).toEqual({ state: 'uploading', have: [] });

    expect(await (await call('PUT', `/v1/drops/${id}/chunks/2`, { token: t, body: chunks[2] })).json()).toEqual({ have_count: 1 });
    expect(await (await call('PUT', `/v1/drops/${id}/chunks/0`, { token: t, body: chunks[0] })).json()).toEqual({ have_count: 2 });
    expect(await (await call('PUT', `/v1/drops/${id}/chunks/0`, { token: t, body: chunks[0] })).json()).toEqual({ have_count: 2 });

    // resume: a re-PUT says what is already there
    expect(await (await startDrop(t, id, chunks)).json()).toEqual({ state: 'uploading', have: [0, 2] });
    expect(await (await call('GET', `/v1/drops/${id}`, { token: t })).json()).toEqual({ drop_id: id, state: 'uploading', mac_online: false });

    expect(await (await call('PUT', `/v1/drops/${id}/chunks/1`, { token: t, body: chunks[1] })).json()).toEqual({ have_count: 3 });
    expect(await (await call('GET', `/v1/drops/${id}`, { token: t })).json()).toEqual({ drop_id: id, state: 'uploaded', mac_online: false });
    // a re-PUT of a complete drop returns its state, and a late chunk is harmless
    expect(await (await startDrop(t, id, chunks)).json()).toEqual({ state: 'uploaded', have: [0, 1, 2] });
    expect(await (await call('PUT', `/v1/drops/${id}/chunks/1`, { token: t, body: chunks[1] })).json()).toEqual({ have_count: 3 });

    // the Mac reads back exactly the bytes sent; a phone cannot read chunks
    const got = await call('GET', `/v1/drops/${id}/chunks/2`, { token: mac.mac_secret });
    expect(got.headers.get('Content-Type')).toBe('application/octet-stream');
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(chunks[2]);
    expect((await call('GET', `/v1/drops/${id}/chunks/2`, { token: t })).status).toBe(401);
    expect((await call('GET', `/v1/drops/${id}/chunks/9`, { token: mac.mac_secret })).status).toBe(404);
  });

  it('a re-PUT with different sizes is a conflict', async () => {
    const { t } = await setup();
    const id = uuid7();
    await startDrop(t, id, fakeChunks(2, 10));
    expect((await startDrop(t, id, fakeChunks(2, 11))).status).toBe(409);
  });

  it('rejects chunks of the wrong size and indexes out of range', async () => {
    const { t } = await setup();
    const id = uuid7();
    const chunks = fakeChunks(2, 10);
    await startDrop(t, id, chunks);
    expect((await call('PUT', `/v1/drops/${id}/chunks/0`, { token: t, body: chunks[1] })).status).toBe(400);
    expect((await call('PUT', `/v1/drops/${id}/chunks/1`, { token: t, body: chunks[0] })).status).toBe(400);
    expect((await call('PUT', `/v1/drops/${id}/chunks/2`, { token: t, body: chunks[1] })).status).toBe(400);
    expect((await call('PUT', `/v1/drops/${uuid7()}/chunks/0`, { token: t, body: chunks[1] })).status).toBe(404);
  });

  it('validates the create headers', async () => {
    const { t } = await setup();
    const h = (meta: string, n: string, bytes: string, id = uuid7()) =>
      call('PUT', `/v1/drops/${id}`, { token: t, headers: { 'X-Meta': meta, 'X-Chunks': n, 'X-Bytes': bytes } });
    expect((await h(fakeMeta(), '1', '100', 'not-a-uuid')).status).toBe(400);
    expect((await h(fakeMeta(), '1', '100', crypto.randomUUID())).status).toBe(400); // v4, not v7
    expect((await h('', '1', '100')).status).toBe(400);
    expect((await h('has spaces!', '1', '100')).status).toBe(400);
    expect((await h(fakeMeta(), '0', '100')).status).toBe(400);
    expect((await h(fakeMeta(), '1.5', '100')).status).toBe(400);
    expect((await h(fakeMeta(), '2', '100')).status).toBe(400); // too few bytes for 2 chunks
    expect((await h(fakeMeta(), '1', String(CT + 1))).status).toBe(400); // too many for 1
    expect((await h(fakeMeta(), '1', '16')).status).toBe(400); // a tag and no audio
  });
});

describe('caps', () => {
  it('413 TOO_LARGE over 100 MB per drop; exactly 100 MiB of audio is fine', async () => {
    const { t } = await setup();
    const r = await declare(t, 101, 100 * CT + 17);
    expect(r.status).toBe(413);
    expect(await r.json()).toMatchObject({ code: 'TOO_LARGE' });
    expect((await declare(t, 100, 100 * CT)).status).toBe(200);
  });

  it('413 for a chunk body over 1 MiB + 16', async () => {
    const { t } = await setup();
    const id = uuid7();
    await startDrop(t, id, fakeChunks(2));
    expect((await call('PUT', `/v1/drops/${id}/chunks/0`, { token: t, body: new Uint8Array(CT + 1) })).status).toBe(413);
  });

  it('429 RELAY_FULL past 2 GB pending per Mac; finished drops do not count', async () => {
    const { mac, t } = await setup();
    const now = Date.now();
    for (let k = 0; k < 20; k++) {
      await sql(mac.mac_id, "INSERT INTO drops (drop_id, phone_id, state, n, bytes, created_at, expires_at) VALUES (?, 'other', 'uploaded', 100, ?, ?, ?)",
        `seed-${k}`, 100 * CT, now - 2 * 3600_000, now + 3600_000);
    }
    // 20 x ~100 MiB pending: a small one still fits under 2 GiB, a full-size one does not.
    expect((await declare(t, 2, 2 * CT)).status).toBe(200);
    const big = await declare(t, 100, 100 * CT);
    expect(big.status).toBe(429);
    expect(await big.json()).toMatchObject({ code: 'RELAY_FULL' });
    await sql(mac.mac_id, "UPDATE drops SET state = 'placed' WHERE phone_id = 'other'");
    expect((await declare(t, 100, 100 * CT)).status).toBe(200);
  });

  it('429 RATE_LIMITED after 60 drops per hour per phone', async () => {
    const { mac, phone, t } = await setup();
    const now = Date.now();
    for (let k = 0; k < 59; k++) {
      await sql(mac.mac_id, "INSERT INTO drops (drop_id, phone_id, state, n, bytes, created_at, expires_at) VALUES (?, ?, 'placed', 1, 17, ?, ?)",
        `seed-${k}`, phone.phone_id, now - 60_000, now + 3600_000);
    }
    expect((await declare(t, 1, 17)).status).toBe(200); // the 60th
    const r = await declare(t, 1, 17);
    expect(r.status).toBe(429);
    expect(await r.json()).toMatchObject({ code: 'RATE_LIMITED' });
    // another phone on the same Mac has its own budget
    const other = await pairPhone(mac, 'Other');
    expect((await declare(other.phone_token, 1, 17)).status).toBe(200);
    // older than an hour no longer counts
    await sql(mac.mac_id, 'UPDATE drops SET created_at = ? WHERE phone_id = ?', now - 3_700_000, phone.phone_id);
    expect((await declare(t, 1, 17)).status).toBe(200);
  });
});

describe('retry', () => {
  it('only a failed drop; it goes back to uploading with nothing stored and re-uploads under the same id', async () => {
    const { mac, t } = await setup();
    const id = uuid7();
    const chunks = fakeChunks(1, 100);
    await uploadAll(t, id, chunks);
    expect((await call('POST', `/v1/drops/${id}/retry`, { token: t })).status).toBe(409);
    await sql(mac.mac_id, "UPDATE drops SET state = 'failed', meta = NULL, result = '{\"status\":\"failed\",\"code\":\"BAD_AUDIO\"}' WHERE drop_id = ?", id);
    await sql(mac.mac_id, 'DELETE FROM chunks WHERE drop_id = ?', id);
    expect(await (await call('POST', `/v1/drops/${id}/retry`, { token: t })).json()).toEqual({ state: 'uploading', have: [] });
    await uploadAll(t, id, chunks);
    expect(await (await call('GET', `/v1/drops/${id}`, { token: t })).json()).toMatchObject({ state: 'uploaded' });
    const [row] = await sql(mac.mac_id, 'SELECT meta, result FROM drops WHERE drop_id = ?', id);
    expect(row.meta).toBeTruthy();
    expect(row.result).toBeNull();
  });
});
