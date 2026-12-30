// lib/drop-client against a scripted fetch: headers, sync POST, timeout → GET polling, 404 → re-POST,
// refused, error bodies, duplicate, WARP_STUCK, waiting_for_recording, status/api checks.
import { describe, expect, it } from 'vitest';
import { dropHeaders, getStatus, sendDrop, validDeviceBase } from '../../lib/drop-client';

type Handler = (url: string, init: RequestInit) => Promise<Response> | Response;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const refused = () => Promise.reject(new TypeError('Failed to fetch'));

/** fetch that honours AbortSignal, so real timeouts fire */
function fake(h: Handler) {
  const calls: { url: string; method: string; headers: Record<string, string> }[] = [];
  const f = ((url: string, init: RequestInit = {}) => {
    calls.push({ url, method: init.method ?? 'GET', headers: (init.headers as Record<string, string>) ?? {} });
    return new Promise<Response>((res, rej) => {
      init.signal?.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      Promise.resolve(h(url, init)).then(res, rej);
    });
  }) as unknown as typeof fetch;
  return { f, calls };
}
const hang = () => new Promise<Response>(() => {});
const BASE = 'http://127.0.0.1:47893';
const D = { id: '0190f0a0-0000-7000-8000-000000000001', name: 'Book / Verse ✨', at_beats: 128 };
const wav = new ArrayBuffer(48);
const placed = { id: D.id, state: 'placed', track_number: 7, track_name: 'Book', bar: 33, beat_time: 128, file_path: '/x.wav', trimmed_ms: { head: 0, tail: 0 }, dur_s: 1 };
const fast = { sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, Math.min(ms, 5))), pollMs: 10 };

describe('headers (§1)', () => {
  it('id, URI-encoded name, source, X-Drop-At', () => {
    const h = dropHeaders(D);
    expect(h['X-Drop-Id']).toBe(D.id);
    expect(decodeURIComponent(h['X-Drop-Name'])).toBe('Book / Verse ✨');
    expect(h['X-Drop-Name']).not.toMatch(/[ /✨]/);
    expect(h['X-Drop-Source']).toBe('chrome');
    expect(h['X-Drop-At']).toBe('128');
    expect(h['content-type']).toBe('audio/wav');
  });
  it('no X-Drop-At when Live was stopped', () => expect(dropHeaders({ ...D, at_beats: undefined })['X-Drop-At']).toBeUndefined());
});

describe('validDeviceBase', () => {
  it('only http://127.0.0.1:<port>', () => {
    expect(validDeviceBase('http://127.0.0.1:47823/')).toBe('http://127.0.0.1:47823');
    expect(validDeviceBase('http://localhost:47823')).toBeUndefined();
    expect(validDeviceBase('https://127.0.0.1:1')).toBeUndefined();
    expect(validDeviceBase('http://127.0.0.1')).toBeUndefined();
  });
});

describe('getStatus', () => {
  it('api 2 = ready', async () => {
    const { f } = fake(() => json(200, { api: 2, live: { tempo: 120, playing: false } }));
    expect(await getStatus(BASE, f)).toMatchObject({ ok: true, status: { api: 2 } });
  });
  it('api 1 = API_MISMATCH', async () => {
    const { f } = fake(() => json(200, { api: 1 }));
    expect(await getStatus(BASE, f)).toMatchObject({ ok: false, code: 'API_MISMATCH' });
  });
  it('404 = old device', async () => {
    const { f } = fake(() => json(404, {}));
    expect(await getStatus(BASE, f)).toMatchObject({ ok: false, code: 'API_MISMATCH' });
  });
  it('refused = OFFLINE', async () => {
    const { f } = fake(refused);
    expect(await getStatus(BASE, f)).toMatchObject({ ok: false, code: 'OFFLINE' });
  });
  it('hang = OFFLINE after the timeout', async () => {
    const { f } = fake(hang);
    expect(await getStatus(BASE, f, 20)).toMatchObject({ ok: false, code: 'OFFLINE' });
  });
});

describe('sendDrop', () => {
  it('200 placed; POST carries the headers and body', async () => {
    const { f, calls } = fake((u, i) => (i.method === 'POST' ? json(200, placed) : json(404, {})));
    const out = await sendDrop(BASE, D, wav, { fetch: f, ...fast });
    expect(out).toEqual({ kind: 'placed', result: placed });
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.url).toBe(`${BASE}/v2/drops`);
    expect(post.headers['X-Drop-Id']).toBe(D.id);
  });
  it('reports placing from GET 202 while the POST runs', async () => {
    const seen: string[] = [];
    let release!: () => void;
    const done = new Promise<void>((r) => (release = r));
    const { f } = fake(async (u, i) => {
      if (i.method === 'POST') {
        await done;
        return json(200, placed);
      }
      setTimeout(release, 30);
      return json(202, { id: D.id, state: 'placing' });
    });
    const out = await sendDrop(BASE, D, wav, { fetch: f, ...fast, onProgress: (p) => seen.push(p) });
    expect(out.kind).toBe('placed');
    expect(seen).toEqual(['sending', 'placing']);
  });
  it('refused = offline', async () => {
    const { f } = fake(refused);
    expect((await sendDrop(BASE, D, wav, { fetch: f, ...fast })).kind).toBe('offline');
  });
  it('error body keeps code, message, fix', async () => {
    const { f } = fake((u, i) => (i.method === 'POST' ? json(507, { id: D.id, code: 'DISK', message: 'ENOSPC', fix: 'free space' }) : json(404, {})));
    expect(await sendDrop(BASE, D, wav, { fetch: f, ...fast })).toEqual({ kind: 'error', status: 507, error: { code: 'DISK', message: 'ENOSPC', fix: 'free space' } });
  });
  it('error without a body: HTTP_<n>', async () => {
    const { f } = fake((u, i) => (i.method === 'POST' ? new Response('boom', { status: 500 }) : json(404, {})));
    expect(await sendDrop(BASE, D, wav, { fetch: f, ...fast })).toMatchObject({ kind: 'error', error: { code: 'HTTP_500' } });
  });
  it('200 duplicate → landed DUPLICATE with the track', async () => {
    const { f } = fake((u, i) => (i.method === 'POST' ? json(200, { ...placed, state: 'duplicate' }) : json(404, {})));
    expect(await sendDrop(BASE, D, wav, { fetch: f, ...fast })).toMatchObject({ kind: 'landed', error: { code: 'DUPLICATE', track_number: 7 } });
  });
  it('WARP_STUCK error → landed', async () => {
    const { f } = fake((u, i) => (i.method === 'POST' ? json(500, { id: D.id, code: 'WARP_STUCK', message: 'warping=1' }) : json(404, {})));
    expect(await sendDrop(BASE, D, wav, { fetch: f, ...fast })).toMatchObject({ kind: 'landed', error: { code: 'WARP_STUCK' } });
  });
  it('POST timeout → GET polling until 200', async () => {
    let gets = 0;
    const { f, calls } = fake((u, i) => {
      if (i.method === 'POST') return hang();
      gets++;
      return gets < 3 ? json(202, { id: D.id, state: 'placing' }) : json(200, placed);
    });
    const out = await sendDrop(BASE, D, wav, { fetch: f, ...fast, timeoutMs: 30 });
    expect(out.kind).toBe('placed');
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  });
  it('POST timeout then GET 404 → one re-POST (idempotent id)', async () => {
    let posts = 0;
    const { f, calls } = fake((u, i) => {
      if (i.method === 'POST') return ++posts === 1 ? hang() : json(200, placed);
      return json(404, {});
    });
    const out = await sendDrop(BASE, D, wav, { fetch: f, ...fast, timeoutMs: 30 });
    expect(out.kind).toBe('placed');
    const ids = calls.filter((c) => c.method === 'POST').map((c) => c.headers['X-Drop-Id']);
    expect(ids).toEqual([D.id, D.id]);
  });
  it('poll gives up as TIMEOUT', async () => {
    const { f } = fake((u, i) => (i.method === 'POST' ? hang() : json(202, { id: D.id, state: 'placing' })));
    expect(await sendDrop(BASE, D, wav, { fetch: f, ...fast, timeoutMs: 20, pollMaxMs: 60 })).toMatchObject({ kind: 'error', error: { code: 'TIMEOUT' } });
  });
  it('waiting_for_recording does not time out at pollMax', async () => {
    let gets = 0;
    const seen: string[] = [];
    const { f } = fake((u, i) => {
      if (i.method === 'POST') return hang();
      gets++;
      return gets < 30 ? json(202, { id: D.id, state: 'waiting_for_recording' }) : json(200, placed);
    });
    const out = await sendDrop(BASE, D, wav, { fetch: f, ...fast, timeoutMs: 20, pollMaxMs: 40, onProgress: (p) => seen.push(p) });
    expect(out.kind).toBe('placed');
    expect(seen).toContain('waiting_for_recording');
  });
  it('device vanishes while polling → offline', async () => {
    const { f } = fake((u, i) => (i.method === 'POST' ? hang() : refused()));
    expect((await sendDrop(BASE, D, wav, { fetch: f, ...fast, timeoutMs: 20 })).kind).toBe('offline');
  });
});
