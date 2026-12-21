// F9 × F6 bench (local only): the built extension against the REAL F6 service (stub pipeline).
// Skipped unless F6_SERVICE_DIR (a checkout's service/) and F6_PYTHON are set, e.g.
//   F6_SERVICE_DIR=…/service F6_PYTHON=…/.venv/bin/python npx playwright test uploader.f6
// Covers test-plan F9-I01 (service stop/start), F9-I04 (stub red → badge) and bench item 6
// (kill -9 the service mid-POST: retried, one row).
import { chromium, expect, test, type BrowserContext, type Worker } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const EXT = resolve(import.meta.dirname, '../../.output/chrome-mv3');
const DIR = process.env.F6_SERVICE_DIR;
const PY = process.env.F6_PYTHON;
const PORT = Number(process.env.F6_PORT ?? 47999);
const BASE = `http://127.0.0.1:${PORT}`;
const home = mkdtempSync(join(tmpdir(), 'f9-f6-'));

test.skip(!DIR || !PY, 'needs F6_SERVICE_DIR and F6_PYTHON');
test.describe.configure({ timeout: 10 * 60_000 });

let proc: ChildProcess | undefined;
async function startService() {
  proc = spawn(PY!, ['-m', 'crate_capture.cli', 'serve'], {
    cwd: DIR,
    env: {
      ...process.env,
      PYTHONPATH: 'src',
      HOME: home,
      CRATE_CAPTURE_HOME: join(home, 'state'),
      CRATE_CAPTURE_LIBRARY: join(home, 'lib'),
      CRATE_CAPTURE_LOG_DIR: join(home, 'log'),
      CRATE_CAPTURE_PORT: String(PORT),
    },
    stdio: 'ignore',
  });
  for (let i = 0; i < 100; i++) {
    if (await fetch(`${BASE}/v1/health`).then((r) => r.ok).catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('service did not start');
}
const status = async () => (await fetch(`${BASE}/v1/status`)).json() as Promise<any>;
const rows = async () => Object.values((await status()).counts as Record<string, number>).reduce((a, b) => a + b, 0);

test.afterAll(() => proc?.kill('SIGKILL'));

async function launch(): Promise<{ ctx: BrowserContext; sw: Worker }> {
  const ctx = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), 'f9-f6-profile-')), {
    channel: 'chromium',
    headless: true,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  });
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  await sw.evaluate((u) => (globalThis as any).__cc.setService(u), BASE);
  return { ctx, sw };
}
const cc = <T = any>(sw: Worker, fn: string, ...args: unknown[]): Promise<T> =>
  sw.evaluate(([f, a]) => (globalThis as any).__cc[f as string](...(a as unknown[])), [fn, args] as const);
const states = async (sw: Worker) => ((await cc(sw, 'outbox')) as any[]).map((r) => r.state);
async function until(fn: () => Promise<boolean>, ms: number) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn().catch(() => false)) return Date.now() - t0;
    await new Promise((r) => setTimeout(r, 200));
  }
  return -1;
}

test('real F6: upload → stub red → badge 1; service stopped/started; kill -9 mid-POST → one row each', async () => {
  await startService();
  const { ctx, sw } = await launch();
  const out: Record<string, unknown> = {};
  try {
    // 1. One capture, accepted; the stub inserts it red → needs_review.red = 1 → badge "1" (F9-I04).
    const a = await cc(sw, 'injectCapture', { seconds: 3 });
    await cc(sw, 'drain');
    expect(await states(sw)).toEqual(['done']);
    out.red_visible_ms = await until(async () => (await status()).needs_review.red === 1, 30_000);
    await cc(sw, 'poll', true);
    out.badge_after_stub_red = await sw.evaluate(() => chrome.action.getBadgeText({}));
    expect(out.badge_after_stub_red).toBe('1');

    // 2. Service stopped: 2 captures wait; started again: delivered once each, in order (F9-I01).
    proc!.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 1000));
    const b = await cc(sw, 'injectCapture', { seconds: 3 });
    const c = await cc(sw, 'injectCapture', { seconds: 3 });
    await cc(sw, 'drain');
    out.while_down = await states(sw);
    await startService();
    await cc(sw, 'poll', true); // what the 30 s status alarm does
    out.stop_start_delivered_ms = await until(async () => (await states(sw)).every((s) => s === 'done'), 60_000);
    expect(await rows()).toBe(3);

    // 3. kill -9 the service mid-POST of a ~50 MB capture, restart: retried, exactly one row (bench item 6).
    //    A local 50 MB POST takes ~100 ms, so several kill delays are tried; each run records what happened.
    const kills: unknown[] = [];
    let expected = 3;
    for (const delay of [5, 15, 30, 60]) {
      const big = await cc(sw, 'injectCapture', { seconds: 1050 });
      expected++;
      const drainP = cc(sw, 'drain').catch(() => undefined);
      await new Promise((r) => setTimeout(r, delay));
      proc!.kill('SIGKILL');
      await drainP;
      const k = ((await cc(sw, 'outbox')) as any[]).find((r) => r.capture_id === big);
      await startService();
      await cc(sw, 'poll', true);
      const ms = await until(async () => (await states(sw)).every((s) => s === 'done'), 120_000);
      const fin = ((await cc(sw, 'outbox')) as any[]).find((r) => r.capture_id === big);
      kills.push({ delay_ms: delay, after_kill: k.state, error: k.last_error?.code, redelivered_ms: ms, attempts: fin.attempts, rows: await rows() });
      expect(await rows()).toBe(expected);
    }
    out.kills = kills;
    out.rows = await rows();
    out.counts = (await status()).counts;
    out.ids = { a, b, c };
    expect(out.rows).toBe(expected);
  } finally {
    mkdirSync(resolve(import.meta.dirname, '../../test-results'), { recursive: true });
    writeFileSync(resolve(import.meta.dirname, '../../test-results/f9-f6-bench.json'), JSON.stringify(out, null, 2));
    console.log(JSON.stringify(out));
    await ctx.close();
  }
});
