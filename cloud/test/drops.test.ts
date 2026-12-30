import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { CT, call, fakeChunks, fakeMeta, newMac, openSocket, pairPhone, startDrop, uploadAll, uuid7 } from './helpers';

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

  it('429 RELAY_FULL past 500 MiB pending per Mac, with retry_after; finished drops do not count', async () => {
    const { mac, t } = await setup();
    const now = Date.now();
    // seeded yesterday so they count as pending but not against today's 2 GB
    for (let k = 0; k < 4; k++) {
      await sql(mac.mac_id, "INSERT INTO drops (drop_id, phone_id, state, n, bytes, created_at, expires_at) VALUES (?, 'other', 'uploaded', 100, ?, ?, ?)",
        `seed-${k}`, 100 * CT, now - 26 * 3600_000, now + 3600_000);
    }
    // 4 x ~100 MiB pending: a small one still fits under 500 MiB, a full-size one does not.
    expect((await declare(t, 2, 2 * CT)).status).toBe(200);
    const big = await declare(t, 100, 100 * CT);
    expect(big.status).toBe(429);
    expect(big.headers.get('Retry-After')).toBe('3600'); // the Mac is offline
    expect(await big.json()).toMatchObject({ code: 'RELAY_FULL', retry_after: 3600 });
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

describe('retry (leader ruling 1)', () => {
  async function failedDrop(retryable: boolean) {
    const { mac, t } = await setup();
    const sock = await openSocket(mac);
    const id = uuid7();
    const chunks = fakeChunks(2, 100);
    const meta = await uploadAll(t, id, chunks);
    await sock.next('drop');
    sock.send({ t: 'ack', drop_id: id, result: { status: 'failed', code: retryable ? 'LIVE_BUSY' : 'SILENT', message: 'm', retryable } });
    await sock.none(100);
    return { mac, t, sock, id, chunks, meta };
  }

  it('a retryable failure keeps the audio; retry sets uploaded and pushes it again', async () => {
    const { mac, t, sock, id, chunks, meta } = await failedDrop(true);
    expect(await (await call('GET', `/v1/drops/${id}`, { token: t })).json()).toMatchObject({
      state: 'failed', result: { status: 'failed', code: 'LIVE_BUSY', retryable: true },
    });
    expect(new Uint8Array(await (await call('GET', `/v1/drops/${id}/chunks/1`, { token: mac.mac_secret })).arrayBuffer())).toEqual(chunks[1]);
    const r = await call('POST', `/v1/drops/${id}/retry`, { token: t });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ state: 'delivering', have: [0, 1] });
    expect(await sock.next('drop')).toMatchObject({ drop_id: id, meta });
    expect((await (await call('GET', `/v1/drops/${id}`, { token: t })).json() as Record<string, unknown>).result).toBeUndefined();
    sock.send({ t: 'ack', drop_id: id, result: { status: 'placed', track_number: 2, bar: 5 } });
    await sock.none(100);
    expect(await (await call('GET', `/v1/drops/${id}`, { token: t })).json()).toMatchObject({ state: 'placed' });
    expect(await sql(mac.mac_id, 'SELECT i FROM chunks WHERE drop_id = ?', id)).toEqual([]);
  });

  it('retry while the Mac is offline leaves it uploaded for the next connect', async () => {
    const { mac, t, sock, id } = await failedDrop(true);
    sock.ws.close(1000, 'bye');
    await new Promise((r) => setTimeout(r, 100));
    expect(await (await call('POST', `/v1/drops/${id}/retry`, { token: t })).json()).toEqual({ state: 'uploaded', have: [0, 1] });
    const again = await openSocket(mac);
    expect((await again.next('drop')).drop_id).toBe(id);
  });

  it('a non-retryable failure deletes the audio and its retry is 409', async () => {
    const { mac, t, id } = await failedDrop(false);
    expect(await (await call('GET', `/v1/drops/${id}`, { token: t })).json()).toMatchObject({ state: 'failed', result: { code: 'SILENT', retryable: false } });
    expect(await sql(mac.mac_id, 'SELECT i FROM chunks WHERE drop_id = ?', id)).toEqual([]);
    const r = await call('POST', `/v1/drops/${id}/retry`, { token: t });
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ code: 'CONFLICT' });
  });

  it('a failure without retryable is treated as non-retryable; retry of a non-failed drop is 409', async () => {
    const { mac, t } = await setup();
    const sock = await openSocket(mac);
    const id = uuid7();
    await uploadAll(t, id, fakeChunks(1, 10));
    expect((await call('POST', `/v1/drops/${id}/retry`, { token: t })).status).toBe(409);
    await sock.next('drop');
    sock.send({ t: 'ack', drop_id: id, result: { status: 'failed', code: 'BAD_AUDIO' } });
    await sock.none(100);
    expect((await call('POST', `/v1/drops/${id}/retry`, { token: t })).status).toBe(409);
  });

  it('retryable failures count against the 500 MiB pending cap', async () => {
    const { mac, t } = await failedDrop(true);
    const [row] = await sql(mac.mac_id, 'SELECT bytes FROM drops');
    await sql(mac.mac_id, "INSERT INTO drops (drop_id, phone_id, state, n, bytes, created_at, expires_at) VALUES ('seed', 'other', 'uploaded', 1, ?, 0, ?)",
      500 * 1024 * 1024 - Number(row.bytes) - 10, Date.now() + 3600_000);
    const r = await declare(t, 1, 17);
    expect(r.status).toBe(429);
    expect(await r.json()).toMatchObject({ code: 'RELAY_FULL' });
  });
});
