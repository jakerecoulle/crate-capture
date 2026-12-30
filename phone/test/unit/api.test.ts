import { describe, expect, it } from 'vitest';
import { ApiError, RelayApi } from '../../src/api';

const fake = (status: number, body?: unknown) => {
  const seen: { url: string; init: RequestInit }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    return new Response(body === undefined ? null : JSON.stringify(body), { status });
  }) as typeof fetch;
  return { api: new RelayApi('', f), seen };
};

describe('RelayApi', () => {
  it('sends the header PUT with the contract headers and bearer token', async () => {
    const { api, seen } = fake(200, { state: 'uploading', have: [] });
    await api.putHeader('tok', 'id1', 'META', 3, 99);
    expect(seen[0].url).toBe('/v1/drops/id1');
    expect(seen[0].init.method).toBe('PUT');
    expect(seen[0].init.headers).toMatchObject({ Authorization: 'Bearer tok', 'X-Meta': 'META', 'X-Chunks': '3', 'X-Bytes': '99' });
    expect(seen[0].init.credentials).toBe('omit');
  });
  it('claim sends only code and phone_name', async () => {
    const { api, seen } = fake(201, { phone_id: 'p', phone_token: 't', mac_id: 'm', mac_name: 'Mac' });
    await api.claim('K7Q4MZ', 'iPhone');
    expect(JSON.parse(String(seen[0].init.body))).toEqual({ code: 'K7Q4MZ', phone_name: 'iPhone' });
  });
  it('maps errors to codes', async () => {
    const err = async (status: number, body?: unknown) => {
      try { await fake(status, body).api.status('t', 'x'); } catch (e) { return e as ApiError; }
      throw new Error('no error');
    };
    expect((await err(401, { code: 'NOPE' })).code).toBe('UNAUTHORIZED');
    expect((await err(429, { code: 'RELAY_FULL', message: 'full' })).code).toBe('RELAY_FULL');
    expect((await err(429)).code).toBe('RATE_LIMITED');
    expect((await err(413)).code).toBe('TOO_LARGE');
    expect((await err(404, { code: 'PAIR_CODE' })).code).toBe('PAIR_CODE');
    expect((await err(502)).code).toBe('SERVER');
    expect((await err(429, { code: 'DAILY_LIMIT', message: 'm', retry_after: 60 })).code).toBe('DAILY_LIMIT');
    expect((await err(503, { code: 'RELAY_PAUSED', message: 'm', retry_after: 3600 })).code).toBe('RELAY_PAUSED');
  });
  it('network failure is NETWORK', async () => {
    const api = new RelayApi('', (async () => { throw new TypeError('Failed to fetch'); }) as typeof fetch);
    await expect(api.status('t', 'x')).rejects.toMatchObject({ code: 'NETWORK', status: 0 });
  });
});
