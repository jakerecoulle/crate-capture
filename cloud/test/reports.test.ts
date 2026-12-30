// POST /v1/reports (contracts/relay-v1.md "Reports", #183) against a fake GitHub API: the Worker's outbound
// fetch is stubbed, so nothing leaves the test. Tokens and paths are built at run time.
import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { issueBody, issueTitle, clean } from '../src/reports';
import { BASE, freshIp } from './helpers';

const FAKE_GH = 'https://fake-github.test';
const ghToken = () => 'x'.repeat(40);
const home = `/${'Users'}/${'zed'}test`;
const DAY = 24 * 3600_000;

type Sent = { url: string; auth: string | null; body: { title: string; body: string; labels?: string[] } };
let sent: Sent[];
let ghStatus: number[];

beforeEach(() => {
  sent = [];
  ghStatus = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    if (!req.url.startsWith(FAKE_GH)) throw new Error(`unexpected outbound fetch ${req.url}`);
    sent.push({ url: req.url, auth: req.headers.get('Authorization'), body: await req.json() });
    const status = ghStatus.shift() ?? 201;
    return Response.json(status === 201 ? { number: 7, html_url: `${FAKE_GH}/issues/7` } : { message: 'nope' }, { status });
  });
});
afterEach(() => vi.restoreAllMocks());

const envWith = (over: Record<string, unknown> = {}) =>
  ({ ...env, GITHUB_REPORTS_TOKEN: ghToken(), GITHUB_API: FAKE_GH, REPORTS_REPO: 'owner/reports', ...over }) as never;

function post(body: unknown, { ip = freshIp(), e = envWith(), raw }: { ip?: string; e?: never; raw?: string } = {}) {
  return worker.fetch(new Request(`${BASE}/v1/reports`, {
    method: 'POST', body: raw ?? JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip },
  }), e);
}

const report = (over: Record<string, unknown> = {}) => ({
  source: 'device',
  versions: { app: '2.1.0', node: 'v22.12.0' },
  os: { platform: 'darwin', release: '25.5.0' },
  note: `It broke when I dropped. My file was ${home}/Music/a.wav, mail me at someone@example.com`,
  errors: [{ code: 'LIVE_BUSY', at: '2026-12-29T10:00:00.000Z', source: 'chrome', ms: 1200, title: 'Secret Song' }],
  log_tail: [`ERROR open ${home}/Library/x failed`, `INFO Bearer ${'Ab1'.repeat(12)}`, 'INFO 203.0.113.7 said hi'],
  ...over,
});

async function seedCounter(bucket: string, n: number) {
  const end = Math.floor(Date.now() / DAY) * DAY + DAY;
  await runInDurableObject(env.DIRECTORY.get(env.DIRECTORY.idFromName(bucket)), async (_i, s) => {
    s.storage.sql.exec("INSERT INTO kv (k, v) VALUES ('end', ?), ('n', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", String(end), String(n));
  });
}

describe('POST /v1/reports', () => {
  it('files one issue: title, labels, scrubbed body with a collapsed JSON block; returns {report_id}', async () => {
    const r = await post(report());
    expect(r.status).toBe(201);
    const { report_id } = (await r.json()) as { report_id: string };
    expect(report_id).toMatch(/^r-[A-Za-z0-9]{8}$/);
    expect(sent).toHaveLength(1);
    const g = sent[0];
    expect(g.url).toBe(`${FAKE_GH}/repos/owner/reports/issues`);
    expect(g.auth).toBe(`Bearer ${ghToken()}`);
    expect(g.body.title).toBe('[report] device LIVE_BUSY v2.1.0');
    expect(g.body.labels).toEqual(['report', 'area:device']);
    const b = g.body.body;
    expect(b).toContain('## In plain words');
    expect(b).toContain(report_id);
    expect(b).toContain('<details><summary>Report JSON</summary>');
    expect(b).toContain('| LIVE_BUSY |');
    // belt and braces: the relay scrubbed it again
    for (const bad of ['zedtest', 'example.com', '203.0.113.7', 'Ab1Ab1', 'Secret Song']) expect(b).not.toContain(bad);
    expect(b).toContain('<path>');
    expect(b).toContain('title#');
    expect(r.headers.get('Cache-Control')).toBe('no-store');
  });

  it('no error, other sources, missing version: the title says so', async () => {
    expect((await post(report({ source: 'phone', errors: [], versions: {} }))).status).toBe(201);
    expect(sent[0].body.title).toBe('[report] phone no error v?');
    expect(sent[0].body.labels).toEqual(['report', 'area:phone']);
    expect((await post(report({ source: 'extension', errors: [{ code: 'not a code' }, { code: 'OFFLINE' }] }))).status).toBe(201);
    expect(sent[1].body.title).toBe('[report] extension OFFLINE v2.1.0');
  });

  it('503 REPORTS_OFF when the token secret is missing, and nothing is sent or counted', async () => {
    const r = await post(report(), { e: envWith({ GITHUB_REPORTS_TOKEN: undefined }) });
    expect(r.status).toBe(503);
    expect(await r.json()).toMatchObject({ code: 'REPORTS_OFF', message: 'Reports are turned off on this relay' });
    expect(r.headers.get('Retry-After')).toBe('3600');
    expect(sent).toHaveLength(0);
  });

  it('validates the body: source, JSON, types', async () => {
    for (const [body, raw] of [
      [{ ...report(), source: 'toaster' }, undefined], [null, 'not json'], [null, '[1,2]'],
      [{ ...report(), errors: 'x' }, undefined], [{ ...report(), errors: [1] }, undefined], [{ ...report(), note: 5 }, undefined],
      [{ ...report(), log_tail: [1] }, undefined], [{ ...report(), versions: [] }, undefined],
    ] as [unknown, string | undefined][]) {
      const r = await post(body, { raw });
      expect(r.status, JSON.stringify(body ?? raw)).toBe(400);
      expect(((await r.json()) as { code: string }).code).toBe('BAD_REQUEST');
    }
    expect(sent).toHaveLength(0);
  });

  it('413 over 256 KB, by Content-Length or by streamed size', async () => {
    const big = JSON.stringify(report({ log_tail: ['z'.repeat(300 * 1024)] }));
    const r = await post(null, { raw: big });
    expect(r.status).toBe(413);
    const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(big)); c.close(); } });
    const r2 = await worker.fetch(new Request(`${BASE}/v1/reports`, { method: 'POST', body: stream, headers: { 'CF-Connecting-IP': freshIp() }, duplex: 'half' } as RequestInit), envWith());
    expect(r2.status).toBe(413);
    expect(sent).toHaveLength(0);
  });

  it('a 250 KB report fits: the issue body stays under GitHub\'s limit and keeps the newest log lines', async () => {
    const lines = Array.from({ length: 300 }, (_, i) => `line ${i} ${'q'.repeat(450)}`);
    const r = await post(report({ log_tail: lines }));
    expect(r.status).toBe(201);
    const b = sent[0].body.body;
    expect(b.length).toBeLessThan(65_536);
    expect(b).toContain('line 299');
  });

  it('5 per day per network, then 429 RATE_LIMITED until midnight; another network is fine', async () => {
    const ip = freshIp();
    for (let k = 0; k < 5; k++) expect((await post(report(), { ip })).status).toBe(201);
    const r = await post(report(), { ip });
    expect(r.status).toBe(429);
    const j = (await r.json()) as { code: string; retry_after: number };
    expect(j.code).toBe('RATE_LIMITED');
    expect(j.retry_after).toBeGreaterThan(0);
    expect(j.retry_after).toBeLessThanOrEqual(24 * 3600);
    expect(sent).toHaveLength(5);
    expect((await post(report())).status).toBe(201);
  });

  it('500 per day for the whole relay', async () => {
    const bucket = `rl:reports-all:${new Date().toISOString().slice(0, 10)}`;
    await seedCounter(bucket, 500);
    try {
      const r = await post(report());
      expect(r.status).toBe(429);
      expect(((await r.json()) as { code: string }).code).toBe('RATE_LIMITED');
    } finally {
      await seedCounter(bucket, 0);
    }
  });

  it('GitHub refusing labels (422) is retried without them; other GitHub errors are 502 REPORTS_FAILED', async () => {
    ghStatus = [422, 201];
    expect((await post(report())).status).toBe(201);
    expect(sent).toHaveLength(2);
    expect(sent[1].body.labels).toBeUndefined();
    ghStatus = [401];
    const r = await post(report());
    expect(r.status).toBe(502);
    expect(((await r.json()) as { code: string }).code).toBe('REPORTS_FAILED');
    vi.mocked(globalThis.fetch).mockRejectedValueOnce(new Error('down'));
    expect((await post(report())).status).toBe(502);
  });

  it('RELAY_MODE: off answers 503 RELAY_PAUSED and sends nothing; paused still takes reports', async () => {
    const off = await post(report(), { e: envWith({ RELAY_MODE: 'off' }) });
    expect(off.status).toBe(503);
    expect(((await off.json()) as { code: string }).code).toBe('RELAY_PAUSED');
    expect(sent).toHaveLength(0);
    expect((await post(report(), { e: envWith({ RELAY_MODE: 'paused' }) })).status).toBe(201);
  });

  it('a bad REPORTS_REPO falls back to the default repo; the note cannot break out of its block or ping', async () => {
    const r = await post(report({ note: '~~~\n```\n@someone </details> # Title' }), { e: envWith({ REPORTS_REPO: '../../evil' }) });
    expect(r.status).toBe(201);
    expect(sent[0].url).toBe(`${FAKE_GH}/repos/jakerecoulle/crate-capture-private/issues`);
    const b = sent[0].body.body;
    expect(b).not.toContain('@someone');
    expect(b.split('<details>')).toHaveLength(2);
    expect(b.match(/^~~~/gm)).toHaveLength(2);
  });

  it('the wrangler.toml default repo var is set, and no token is', () => {
    expect(env.REPORTS_REPO).toBe('jakerecoulle/crate-capture-private');
    expect(env.GITHUB_REPORTS_TOKEN).toBeUndefined();
  });
});

describe('issue rendering', () => {
  it('title and body from a cleaned report', () => {
    const c = clean(report() as Record<string, unknown>);
    expect(issueTitle(c)).toBe('[report] device LIVE_BUSY v2.1.0');
    const b = issueBody(c, 'r-abc', '2026-12-29T00:00:00.000Z');
    expect(b).toContain('- **OS:** darwin 25.5.0');
    expect(b).toContain('- **Versions:** app 2.1.0, node v22.12.0');
  });
});
