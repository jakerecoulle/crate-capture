// F9 api: /status validation (R05), poll failure bookkeeping, timeouts (B13), unreachable-by-poll alert (D3),
// service URL validation (U54), contract examples (I02).
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { listReviews, parseStatus, pollService, validServiceBase, type ServiceStatus } from '../../../lib/api';

const EX = resolve(import.meta.dirname, '../../../../contracts/examples/valid');
const example = (f: string) => JSON.parse(readFileSync(resolve(EX, f), 'utf8'));

function fakeFetch(routes: Record<string, () => Response | Promise<Response>>) {
  const calls: string[] = [];
  const f = (async (url: string) => {
    calls.push(url);
    const path = new URL(url).pathname;
    const h = routes[path];
    if (!h) throw new TypeError('Failed to fetch');
    return h();
  }) as unknown as typeof fetch;
  return { f, calls };
}
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });

describe('parseStatus', () => {
  it('F9-I02 accepts every status example in contracts/', () => {
    const files = readdirSync(EX).filter((f) => f.startsWith('status.'));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) expect(parseStatus(example(f)).needs_review).toEqual(example(f).needs_review);
  });
  it('F9-R05/B14 rejects missing, negative, fractional, string counts and non-objects', () => {
    const good = example('status.typical.json');
    for (const bad of [
      null,
      [],
      'x',
      { ...good, needs_review: undefined },
      { ...good, needs_review: { red: -1, yellow: 0 } },
      { ...good, needs_review: { red: 1.5, yellow: 0 } },
      { ...good, needs_review: { red: '1', yellow: 0 } },
      { ...good, needs_review: { red: 1 } },
    ])
      expect(() => parseStatus(bad)).toThrow();
  });
  it('keeps F6 extras (warnings, pipeline)', () => {
    const r = parseStatus({ ...example('status.typical.json'), warnings: ['STUB_PIPELINE', 3], pipeline: 'stub' });
    expect(r).toMatchObject({ warnings: ['STUB_PIPELINE'], pipeline: 'stub' });
  });
});

describe('pollService', () => {
  const H = () => json({ ok: true, version: '0.1.0', calibrating: true });
  it('good poll: /health then /status; counts + calibrating', async () => {
    const { f, calls } = fakeFetch({
      '/v1/status': () => json({ ...example('status.typical.json'), needs_review: { red: 1, yellow: 2 } }),
      '/v1/health': H,
    });
    const s = await pollService('http://127.0.0.1:47823', undefined, 5000, 1000, f);
    expect(s).toMatchObject({ ok: true, reachable: true, failures: 0, statusFailures: 0, at: 5000, okAt: 5000, needs_review: { red: 1, yellow: 2 }, calibrating: true });
    expect(calls).toEqual(['http://127.0.0.1:47823/v1/health', 'http://127.0.0.1:47823/v1/status']);
  });
  it('F9-P21 /health body without calibrating → keeps the last known value (undefined if never known)', async () => {
    const { f } = fakeFetch({ '/v1/status': () => json(example('status.fresh-install.json')), '/v1/health': () => new Response('<html>') });
    expect((await pollService('http://x', undefined, 1, 1000, f)).calibrating).toBeUndefined();
    const prev: ServiceStatus = { ok: true, reachable: true, failures: 0, statusFailures: 0, at: 0, calibrating: false };
    expect((await pollService('http://x', prev, 1, 1000, f)).calibrating).toBe(false);
  });
  it('review B2: unreachable polls keep the last known counts and count consecutive failures', async () => {
    const prev: ServiceStatus = { ok: true, reachable: true, failures: 0, statusFailures: 0, at: 1, okAt: 1, needs_review: { red: 2, yellow: 0 }, calibrating: true };
    const down = fakeFetch({}).f;
    const s1 = await pollService('http://x', prev, 100, 1000, down);
    expect(s1).toMatchObject({ ok: false, reachable: false, failures: 1, failingSince: 100, needs_review: { red: 2, yellow: 0 }, calibrating: true, okAt: 1 });
    const s2 = await pollService('http://x', s1, 200, 1000, down);
    expect(s2).toMatchObject({ failures: 2, failingSince: 100, needs_review: { red: 2, yellow: 0 } });
    const up = await pollService('http://x', s2, 300, 1000, fakeFetch({ '/v1/health': H, '/v1/status': () => json(example('status.fresh-install.json')) }).f);
    expect(up).toMatchObject({ ok: true, reachable: true, failures: 0, needs_review: { red: 0, yellow: 0 } });
    expect(up.failingSince).toBeUndefined();
  });
  it('health answers but /status is 500, HTML or schema-invalid: reachable, counts kept, failures reset', async () => {
    const prev: ServiceStatus = { ok: true, reachable: true, failures: 0, statusFailures: 0, at: 1, needs_review: { red: 3, yellow: 1 } };
    for (const r of [() => new Response('oops', { status: 500 }), () => new Response('<html>', { status: 200 }), () => json({ needs_review: {} })]) {
      const s = await pollService('http://x', prev, 2, 1000, fakeFetch({ '/v1/health': H, '/v1/status': r }).f);
      expect(s).toMatchObject({ ok: false, reachable: true, failures: 0, needs_review: { red: 3, yellow: 1 } });
      expect(s.error).toMatch(/\/status/);
    }
  });
  it('review N1: /status failures while /health answers are counted; a good /status resets; an unreachable poll leaves them', async () => {
    const H2 = () => json({ ok: true, calibrating: true });
    const broken = fakeFetch({ '/v1/health': H2, '/v1/status': () => new Response('err', { status: 500 }) }).f;
    let s: ServiceStatus | undefined;
    for (let i = 1; i <= 3; i++) {
      s = await pollService('http://x', s, i * 30_000, 1000, broken);
      expect(s).toMatchObject({ ok: false, reachable: true, statusFailures: i, failures: 0 });
    }
    const down = await pollService('http://x', s, 120_000, 1000, fakeFetch({}).f);
    expect(down).toMatchObject({ reachable: false, statusFailures: 3, failures: 1 });
    const good = await pollService('http://x', down, 150_000, 1000, fakeFetch({ '/v1/health': H2, '/v1/status': () => json(example('status.fresh-install.json')) }).f);
    expect(good).toMatchObject({ ok: true, statusFailures: 0, failures: 0 });
  });
  it('/health 503 counts as unreachable', async () => {
    const s = await pollService('http://x', undefined, 1, 1000, fakeFetch({ '/v1/health': () => new Response('', { status: 503 }) }).f);
    expect(s).toMatchObject({ reachable: false, failures: 1 });
  });
  it('F9-B13 a hung /health or /status times out; a slow /status keeps the counts (review B2)', async () => {
    const hang = ((_u: string, init: RequestInit) =>
      new Promise((_r, rej) => init.signal!.addEventListener('abort', () => rej(init.signal!.reason)))) as unknown as typeof fetch;
    const t0 = Date.now();
    const s = await pollService('http://x', undefined, 1, 30, hang);
    expect(s).toMatchObject({ ok: false, reachable: false, failures: 1 });
    expect(s.error).toMatch(/timeout/);
    expect(Date.now() - t0).toBeLessThan(1000);
    const slowStatus = (async (u: string, init: RequestInit) =>
      u.endsWith('/health') ? H() : hang(u, init)) as unknown as typeof fetch;
    const prev: ServiceStatus = { ok: true, reachable: true, failures: 0, statusFailures: 0, at: 1, needs_review: { red: 2, yellow: 0 } };
    expect(await pollService('http://x', prev, 2, 30, slowStatus)).toMatchObject({ ok: false, reachable: true, needs_review: { red: 2, yellow: 0 } });
  });
});

describe('validServiceBase (F9-U54)', () => {
  it('accepts http://127.0.0.1 only (the host permission) and normalises', () => {
    expect(validServiceBase('http://127.0.0.1:47823/')).toBe('http://127.0.0.1:47823');
    expect(validServiceBase(' http://127.0.0.1:5000 ')).toBe('http://127.0.0.1:5000');
    for (const bad of ['http://localhost:47823', 'http://evil.com', 'https://127.0.0.1:47823', 'http://127.0.0.2', 'http://127.0.0.1:1/x', 'ftp://localhost', 'nonsense', 'http://u:p@localhost'])
      expect(validServiceBase(bad), bad).toBeUndefined();
  });
});

describe('listReviews (F9-P23)', () => {
  it('maps capture/1 + result/1 to name, level and reasons', async () => {
    const cap = { ...example('capture.inserted.json'), result: example('result.t3-yellow-octave.json') };
    const { f, calls } = fakeFetch({ '/v1/captures': () => json({ captures: [cap] }) });
    const items = await listReviews('http://x', 20, f);
    expect(calls[0]).toBe('http://x/v1/captures?needs_review=true&limit=20');
    expect(items[0]).toMatchObject({ capture_id: cap.capture_id, level: 'yellow', name: 'Artist B – Song B · 174 BPM? (87) · C maj' });
    expect(items[0].reasons).toEqual(expect.arrayContaining(['EST_OCTAVE', 'META_OCTAVE']));
  });
  it('F9-P24 throws when the service does not answer (the popup says unreachable, not empty)', async () => {
    await expect(listReviews('http://x', 20, fakeFetch({}).f)).rejects.toThrow();
  });
});
