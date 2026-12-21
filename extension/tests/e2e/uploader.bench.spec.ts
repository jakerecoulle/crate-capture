// F9 bench (real time, real alarms; ~20 min). Skipped unless BENCH=1:  BENCH=1 npx playwright test uploader.bench
// Captures are injected with the test hook and one drain (what afterOut does); every later upload is driven
// by the worker's own alarms only. Results go to test-results/f9-bench.json.
import { chromium, expect, test, type BrowserContext, type Worker } from '@playwright/test';
import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const EXT = resolve(import.meta.dirname, '../../.output/chrome-mv3');
const OUT = resolve(import.meta.dirname, '../../test-results');
const BENCH = process.env.BENCH === '1';
const OUTAGE_MIN = Number(process.env.OUTAGE_MIN ?? 10);
const TRIALS = Number(process.env.TRIALS ?? 10);

const svc = { up: true, stored: [] as { id: string; t: number }[], posts: [] as string[], red: 0 };
let server: Server;
let base = '';
const results: Record<string, unknown> = {};

test.skip(!BENCH, 'bench only (BENCH=1)');
test.describe.configure({ timeout: 40 * 60_000 });

test.beforeAll(async () => {
  server = createServer(async (req, res) => {
    if (!svc.up) return req.socket.destroy();
    if (req.url === '/v1/health') return res.end(JSON.stringify({ ok: true, calibrating: true }));
    if (req.url === '/v1/status')
      return res.end(JSON.stringify({ needs_review: { red: svc.red, yellow: 0 }, counts: {}, audit: { n: 0, wrong_green: 0 } }));
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const form = await new Request('http://x/', { method: 'POST', headers: req.headers as Record<string, string>, body: Buffer.concat(chunks) }).formData();
    const id = JSON.parse(String(form.get('meta'))).capture_id;
    svc.posts.push(id);
    const dup = svc.stored.some((s) => s.id === id);
    if (!dup) svc.stored.push({ id, t: Date.now() });
    res.writeHead(dup ? 200 : 202, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ capture_id: id, duplicate: dup }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});
test.afterAll(() => {
  server?.close();
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, 'f9-bench.json'), JSON.stringify(results, null, 2));
});

async function launch(): Promise<{ ctx: BrowserContext; sw: Worker }> {
  const ctx = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), 'f9-bench-')), {
    channel: 'chromium',
    headless: true,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  });
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  await sw.evaluate((u) => (globalThis as any).__cc.setService(u), base);
  return { ctx, sw };
}
const cc = <T = any>(sw: () => Worker, fn: string, ...args: unknown[]): Promise<T> =>
  sw().evaluate(([f, a]) => (globalThis as any).__cc[f as string](...(a as unknown[])), [fn, args] as const);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => Promise<boolean>, ms: number, step = 250) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn().catch(() => false)) return Date.now() - t0;
    await sleep(step);
  }
  return -1;
}

test(`outage of ${OUTAGE_MIN} min with 3 captures; alert latency; recovery to delivery`, async () => {
  const { ctx, sw: sw0 } = await launch();
  const cur = () => ctx.serviceWorkers()[0] ?? sw0;
  try {
    svc.up = false;
    const t0 = Date.now();
    const ids: string[] = [];
    const alertAt: number[] = [];
    const watch = setInterval(async () => {
      const a: any = await cur().evaluate(async () => (await chrome.storage.local.get('lastAlert')).lastAlert).catch(() => undefined);
      if (a?.code === 'SERVICE_UNREACHABLE' && !alertAt.length) alertAt.push(Date.now() - t0);
    }, 1000);
    for (let i = 0; i < 3; i++) {
      ids.push(await cc(cur, 'injectCapture'));
      void cc(cur, 'drain').catch(() => undefined);
      await sleep(((OUTAGE_MIN * 60_000) / 3) | 0);
    }
    const badgeDuring = await cur().evaluate(() => chrome.action.getBadgeText({}));
    const postsDuring = svc.posts.length;
    svc.up = true;
    const tUp = Date.now();
    const recoverMs = await until(async () => svc.stored.length === 3, 5 * 60_000);
    clearInterval(watch);
    await sleep(2000);
    const badgeAfter = await cur().evaluate(() => chrome.action.getBadgeText({}));
    results.outage = {
      outage_min: OUTAGE_MIN,
      captures: ids.length,
      alert_latency_s: alertAt[0] / 1000,
      badge_during: badgeDuring,
      posts_during_outage: postsDuring,
      recovery_to_all_delivered_s: recoverMs / 1000,
      stored_in_order: svc.stored.map((s) => s.id).join() === ids.join(),
      stored: svc.stored.length,
      posts_after: svc.posts.length - postsDuring,
      duplicates: svc.posts.length - new Set(svc.posts).size,
      badge_after: badgeAfter,
      first_delivery_after_up_s: (svc.stored[0].t - tUp) / 1000,
    };
    console.log(JSON.stringify(results.outage));
    expect(svc.stored.map((s) => s.id)).toEqual(ids);
  } finally {
    await ctx.close();
  }
});

test(`recovery latency over ${TRIALS} trials (alarms only)`, async () => {
  const { ctx, sw: sw0 } = await launch();
  const cur = () => ctx.serviceWorkers()[0] ?? sw0;
  const lat: number[] = [];
  try {
    for (let i = 0; i < TRIALS; i++) {
      svc.up = false;
      svc.stored = [];
      await cc(cur, 'injectCapture');
      await cc(cur, 'drain');
      await sleep(Math.random() * 30_000); // service comes back at a random phase of the alarms
      svc.up = true;
      lat.push(await until(async () => svc.stored.length === 1, 120_000, 100));
    }
    const s = [...lat].sort((a, b) => a - b);
    results.recovery = { trials: lat.map((x) => x / 1000), p50_s: s[Math.floor(s.length / 2)] / 1000, p95_s: s[Math.ceil(s.length * 0.95) - 1] / 1000, max_s: s.at(-1)! / 1000 };
    console.log(JSON.stringify(results.recovery));
  } finally {
    await ctx.close();
  }
});

test('badge latency: /status change → badge (3 trials) and 50 MB upload', async () => {
  const { ctx, sw: sw0 } = await launch();
  const cur = () => ctx.serviceWorkers()[0] ?? sw0;
  try {
    svc.up = true;
    const lat: number[] = [];
    for (let i = 0; i < 3; i++) {
      await sleep(Math.random() * 30_000);
      svc.red = i + 1;
      lat.push(await until(async () => (await cur().evaluate(() => chrome.action.getBadgeText({}))) === String(i + 1), 90_000, 100));
    }
    svc.red = 0;
    // ~50 MB: 8 kHz stereo s24 = 48 kB/s → 1050 s.
    svc.stored = [];
    const id = await cc(cur, 'injectCapture', { seconds: 1050 });
    const rec = ((await cc(cur, 'outbox')) as any[]).find((r) => r.capture_id === id);
    const t = Date.now();
    await cc(cur, 'drain');
    const uploadMs = Date.now() - t;
    const mem = await cur().evaluate(() => (performance as any).memory ?? null);
    results.badge = { status_to_badge_s: lat.map((x) => x / 1000), upload_50mb: { bytes: rec.bytes, ms: uploadMs, stored: svc.stored.length, sw_memory: mem } };
    console.log(JSON.stringify(results.badge));
  } finally {
    await ctx.close();
  }
});
