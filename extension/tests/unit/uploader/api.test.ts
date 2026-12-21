// F9 api: /status validation (R05), poll failure bookkeeping, timeouts (B13), unreachable-by-poll alert (D3),
// service URL validation (U54), contract examples (I02).
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { listReviews, parseStatus, pollAlertAction, pollService, POLL_UNREACHABLE_MS, validServiceBase, type ServiceStatus } from '../../../lib/api';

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
  it('good poll: counts + calibrating from /health', async () => {
    const { f, calls } = fakeFetch({
      '/v1/status': () => json({ ...example('status.typical.json'), needs_review: { red: 1, yellow: 2 } }),
      '/v1/health': () => json({ ok: true, version: '0.1.0', calibrating: true }),
    });
    const s = await pollService('http://127.0.0.1:47823', undefined, 5000, 1000, f);
    expect(s).toMatchObject({ ok: true, at: 5000, okAt: 5000, needs_review: { red: 1, yellow: 2 }, calibrating: true });
    expect(calls).toEqual(['http://127.0.0.1:47823/v1/status', 'http://127.0.0.1:47823/v1/health']);
  });
  it('F9-P21 /health failing → calibrating unknown, never false', async () => {
    const { f } = fakeFetch({ '/v1/status': () => json(example('status.fresh-install.json')) });
    expect((await pollService('http://x', undefined, 1, 1000, f)).calibrating).toBeUndefined();
  });
  it('failure keeps last known counts (flagged !ok) and the start of the failure run', async () => {
    const prev: ServiceStatus = { ok: true, at: 1, okAt: 1, needs_review: { red: 2, yellow: 0 }, calibrating: true };
    const down = fakeFetch({}).f;
    const s1 = await pollService('http://x', prev, 100, 1000, down);
    expect(s1).toMatchObject({ ok: false, failingSince: 100, needs_review: { red: 2, yellow: 0 }, okAt: 1 });
    const s2 = await pollService('http://x', s1, 200, 1000, down);
    expect(s2.failingSince).toBe(100);
  });
  it('HTTP 500, HTML body and schema-invalid body all count as failures', async () => {
    for (const r of [() => new Response('oops', { status: 500 }), () => new Response('<html>', { status: 200 }), () => json({ needs_review: {} })]) {
      const s = await pollService('http://x', undefined, 1, 1000, fakeFetch({ '/v1/status': r }).f);
      expect(s.ok).toBe(false);
    }
  });
  it('F9-B13 a hung /status times out', async () => {
    const hang = ((_u: string, init: RequestInit) =>
      new Promise((_r, rej) => init.signal!.addEventListener('abort', () => rej(init.signal!.reason)))) as unknown as typeof fetch;
    const t0 = Date.now();
    const s = await pollService('http://x', undefined, 1, 30, hang);
    expect(s.ok).toBe(false);
    expect(s.error).toMatch(/timeout/);
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});

describe('pollAlertAction (D3)', () => {
  const failing = (ms: number): ServiceStatus => ({ ok: false, at: 1_000_000 + ms, failingSince: 1_000_000 });
  it('alerts once after 3 min of failed polls, clears on the next good poll', () => {
    expect(pollAlertAction(failing(POLL_UNREACHABLE_MS - 1), false)).toEqual({ action: null, alerted: false });
    expect(pollAlertAction(failing(POLL_UNREACHABLE_MS), false)).toEqual({ action: 'alert', alerted: true });
    expect(pollAlertAction(failing(POLL_UNREACHABLE_MS * 3), true)).toEqual({ action: null, alerted: true });
    expect(pollAlertAction({ ok: true, at: 1 }, true)).toEqual({ action: 'clear', alerted: false });
    expect(pollAlertAction({ ok: true, at: 1 }, false)).toEqual({ action: null, alerted: false });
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
