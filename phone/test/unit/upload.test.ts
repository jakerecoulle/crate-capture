// Resumable upload against an in-memory relay: header first, then only the chunks it lacks.
import { createDecipheriv, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ApiError, type RelayApi } from '../../src/api';
import { CHUNK_SIZE, decryptMeta, importKey, UUIDV7_RE } from '../../src/crypto';
import type { DropRecord, MacRecord } from '../../src/db';
import { prepareDrop, uploadDrop } from '../../src/upload';

function mac(): MacRecord {
  return {
    mac_id: randomBytes(16).toString('base64url'), mac_name: 'Studio Mac', phone_id: 'p', phone_token: randomBytes(32).toString('base64url'),
    k: randomBytes(32).toString('base64url'), phone_name: 'iPhone', paired_at: new Date().toISOString(),
  };
}

function fakeRelay(opts: { have?: number[]; state?: string; failChunk?: (i: number, attempt: number) => ApiError | null } = {}) {
  const chunks = new Map<number, Uint8Array>((opts.have ?? []).map((i) => [i, new Uint8Array()]));
  const calls: string[] = [];
  const attempts = new Map<number, number>();
  let header: { xMeta: string; n: number; bytes: number } | null = null;
  const api = {
    async putHeader(_t: string, _id: string, xMeta: string, n: number, bytes: number) {
      calls.push('header');
      header = { xMeta, n, bytes };
      return { state: opts.state ?? 'uploading', have: [...chunks.keys()] };
    },
    async putChunk(_t: string, _id: string, i: number, body: Uint8Array) {
      const a = (attempts.get(i) ?? 0) + 1;
      attempts.set(i, a);
      const err = opts.failChunk?.(i, a);
      calls.push(`chunk ${i}${err ? ' x' : ''}`);
      if (err) throw err;
      chunks.set(i, body);
      return { have_count: chunks.size };
    },
  } as unknown as RelayApi;
  return { api, chunks, calls, header: () => header };
}

const saves = () => { const log: number[] = []; return { log, save: async (d: DropRecord) => { log.push(d.progress); } }; };

describe('prepareDrop', () => {
  it('makes a UUIDv7 id, n, an 8-byte nonce prefix and an encrypted meta', async () => {
    const m = mac();
    const d = await prepareDrop(m, { title: 'memo.m4a', mime: 'audio/mp4', bytes: 3 * CHUNK_SIZE + 1 });
    expect(d.drop_id).toMatch(UUIDV7_RE);
    expect(d.n).toBe(4);
    expect(Buffer.from(d.nonce_prefix, 'base64url')).toHaveLength(8);
    const meta = await decryptMeta(await importKey(m.k), d.drop_id, d.x_meta);
    expect(meta).toMatchObject({ title: 'memo.m4a', mime: 'audio/mp4', bytes: 3 * CHUNK_SIZE + 1, n: 4, nonce_prefix: d.nonce_prefix });
    expect(meta.created_at).toBe(d.created_at);
    expect(meta.created_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/); // ruling 3: ISO 8601 UTC with ms
  });
});

describe('uploadDrop', () => {
  it('uploads all chunks; the Mac side can decrypt and reassemble them', async () => {
    const m = mac();
    const audio = randomBytes(2 * CHUNK_SIZE + 99);
    const d = await prepareDrop(m, { title: 't', mime: 'audio/wav', bytes: audio.length });
    const r = fakeRelay();
    const s = saves();
    const sent = await uploadDrop(d, m, new Blob([audio]), { api: r.api, save: s.save });
    expect(sent).toEqual([0, 1, 2]);
    expect(r.header()).toEqual({ xMeta: d.x_meta, n: 3, bytes: audio.length + 48 });
    expect(d.state).toBe('uploaded');
    expect(d.error).toBeUndefined();
    expect(s.log.at(-1)).toBe(1);
    const prefix = Buffer.from(d.nonce_prefix, 'base64url');
    const plain = [0, 1, 2].map((i) => {
      const b = Buffer.from(r.chunks.get(i)!);
      const iv = Buffer.alloc(12); prefix.copy(iv); iv.writeUInt32BE(i, 8);
      const dec = createDecipheriv('aes-256-gcm', Buffer.from(m.k, 'base64url'), iv);
      dec.setAAD(Buffer.from(`${d.drop_id}:${i}:3`)); dec.setAuthTag(b.subarray(-16));
      return Buffer.concat([dec.update(b.subarray(0, -16)), dec.final()]);
    });
    expect(Buffer.concat(plain).equals(audio)).toBe(true);
  });

  it('resumes: sends only the chunks the relay lacks', async () => {
    const m = mac();
    const d = await prepareDrop(m, { title: 't', mime: 'audio/wav', bytes: 4 * CHUNK_SIZE });
    const r = fakeRelay({ have: [0, 2] });
    const sent = await uploadDrop(d, m, new Blob([new Uint8Array(4 * CHUNK_SIZE)]), { api: r.api, save: async () => {} });
    expect(sent).toEqual([1, 3]);
    expect(r.calls).toEqual(['header', 'chunk 1', 'chunk 3']);
  });

  it('a complete drop just picks up the relay state', async () => {
    const m = mac();
    const d = await prepareDrop(m, { title: 't', mime: 'audio/wav', bytes: 10 });
    const r = fakeRelay({ state: 'delivering' });
    expect(await uploadDrop(d, m, new Blob([new Uint8Array(10)]), { api: r.api, save: async () => {} })).toEqual([]);
    expect(d.state).toBe('delivering');
  });

  it('retries a transient chunk error, then gives up with a resumable error', async () => {
    const m = mac();
    const d = await prepareDrop(m, { title: 't', mime: 'audio/wav', bytes: 2 * CHUNK_SIZE });
    const blob = new Blob([new Uint8Array(2 * CHUNK_SIZE)]);
    const flaky = fakeRelay({ failChunk: (i, a) => (i === 1 && a === 1 ? new ApiError(503, 'SERVER') : null) });
    await uploadDrop(d, m, blob, { api: flaky.api, save: async () => {}, sleep: async () => {} });
    expect(flaky.calls).toEqual(['header', 'chunk 0', 'chunk 1 x', 'chunk 1']);
    expect(d.state).toBe('uploaded');

    const d2 = await prepareDrop(m, { title: 't', mime: 'audio/wav', bytes: 2 * CHUNK_SIZE });
    const down = fakeRelay({ failChunk: (i) => (i === 1 ? new ApiError(0, 'NETWORK') : null) });
    await uploadDrop(d2, m, blob, { api: down.api, save: async () => {}, sleep: async () => {}, retries: 2 });
    expect(down.calls.filter((c) => c === 'chunk 1 x')).toHaveLength(3);
    expect(d2.error?.code).toBe('NETWORK');
    expect(d2.progress).toBe(0.5);
  });

  it('does not retry 401/413/429/RELAY_PAUSED; they become the drop error', async () => {
    const m = mac();
    for (const [status, code] of [[401, 'UNAUTHORIZED'], [413, 'TOO_LARGE'], [429, 'RELAY_FULL'], [429, 'DAILY_LIMIT'], [503, 'RELAY_PAUSED']] as const) {
      const d = await prepareDrop(m, { title: 't', mime: 'audio/wav', bytes: 5 });
      const r = fakeRelay({ failChunk: () => new ApiError(status, code) });
      await uploadDrop(d, m, new Blob([new Uint8Array(5)]), { api: r.api, save: async () => {}, sleep: async () => {} });
      expect(r.calls).toEqual(['header', 'chunk 0 x']);
      expect(d.error?.code).toBe(code);
    }
  });
});
