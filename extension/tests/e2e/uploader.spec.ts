// F9 e2e: real Chromium + the built extension against a fake crate-capture service. Captures are injected
// into the outbox through a test hook, so no tab audio is needed and every test runs on CI (capture-e2e).
import { chromium, expect, test, type BrowserContext, type Worker } from '@playwright/test';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { readHeader } from '../../lib/wav';

const EXT = resolve(import.meta.dirname, '../../.output/chrome-mv3');
const EXT_ID = 'kgbhjcpfldnmldjocipmbjbfhdpebhef';
const HEADLESS = process.env.HEADED !== '1';

/** Fake service: dedupes by capture_id like F6 (same id → 200 duplicate). */
const svc = {
  mode: 'up' as 'up' | 'down' | 'reject' | 'slow',
  rejectStatus: 413,
  slowMs: 4000,
  stored: [] as string[],
  posts: [] as string[],
  needsReview: { red: 0, yellow: 0 },
  calibrating: true,
  statusUp: true,
  statusSlowMs: 0, // delay /v1/status only (health stays fast)
  statusBroken: false, // /v1/status answers 500 while /v1/health is fine
};
let server: Server;
let base = '';

async function readBody(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

test.beforeAll(async () => {
  server = createServer(async (req, res) => {
    if (req.url === '/v1/status' || req.url === '/v1/health') {
      if (!svc.statusUp || svc.mode === 'down') return req.socket.destroy();
      if (req.url === '/v1/health') return send(res, 200, { ok: true, version: 'fake', calibrating: svc.calibrating });
      if (svc.statusSlowMs) await new Promise((r) => setTimeout(r, svc.statusSlowMs));
      if (svc.statusBroken) return send(res, 500, { error: { code: 'INTERNAL', message: 'test: status broken', retryable: true } });
      return send(res, 200, {
        counts: {},
        oldest_non_final_age_s: null,
        inserter: null,
        unacked_events: 0,
        sync_backlog: 0,
        last_errors: [],
        audit: { n: 0, wrong_green: 0 },
        needs_review: svc.needsReview,
      });
    }
    if (req.method === 'POST' && req.url === '/v1/captures') {
      if (svc.mode === 'down') return req.socket.destroy();
      const body = await readBody(req);
      const form = await new Request('http://x/', { method: 'POST', headers: req.headers as Record<string, string>, body }).formData();
      const id = JSON.parse(String(form.get('meta'))).capture_id as string;
      svc.posts.push(id);
      if (svc.mode === 'reject') return send(res, svc.rejectStatus, { error: { code: 'TOO_LARGE', message: 'test: too large', retryable: false } });
      const dup = svc.stored.includes(id);
      if (!dup) svc.stored.push(id);
      if (svc.mode === 'slow') await new Promise((r) => setTimeout(r, svc.slowMs));
      return send(res, dup ? 200 : 202, { capture_id: id, state: 'received', ...(dup ? { duplicate: true } : {}) });
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><title>crate-capture f9 test tab</title><p>tab</p>');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});
test.afterAll(() => server?.close());
test.beforeEach(() => {
  Object.assign(svc, { mode: 'up', rejectStatus: 413, stored: [], posts: [], needsReview: { red: 0, yellow: 0 }, calibrating: true, statusUp: true, statusSlowMs: 0, statusBroken: false });
});

async function launch(userDir = mkdtempSync(join(tmpdir(), 'f9-profile-'))): Promise<{ ctx: BrowserContext; sw: Worker; userDir: string }> {
  const ctx = await chromium.launchPersistentContext(userDir, {
    channel: 'chromium',
    headless: HEADLESS,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, `--allowlisted-extension-id=${EXT_ID}`],
    acceptDownloads: true,
  });
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  expect(sw.url()).toContain(EXT_ID);
  await sw.evaluate((u) => (globalThis as any).__cc.setService(u), base);
  // The worker's start-up poll ran against the default URL; poll the fake now, as the 30 s alarm would.
  await sw.evaluate(() => (globalThis as any).__cc.poll(true));
  return { ctx, sw, userDir };
}

const cc = <T = any>(sw: Worker, fn: string, ...args: unknown[]): Promise<T> =>
  sw.evaluate(([f, a]) => (globalThis as any).__cc[f as string](...(a as unknown[])), [fn, args] as const);

async function waitFor<T>(fn: () => Promise<T | undefined | false>, ms = 15_000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn().catch(() => undefined);
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 100));
  }
}

const badge = (sw: Worker) =>
  sw.evaluate(async () => ({ text: await chrome.action.getBadgeText({}), color: await chrome.action.getBadgeBackgroundColor({}) }));
const states = async (sw: Worker) => ((await cc(sw, 'outbox')) as any[]).map((r) => r.state);

test('F9-E01 service down: 3 captures kept, red alert after 3 tries; on recovery the status poll delivers each once, in order', async () => {
  const { ctx, sw } = await launch();
  try {
    svc.mode = 'down';
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push(await cc(sw, 'injectCapture', { created_at: Date.now() + i }));
    for (let i = 0; i < 3; i++) await cc(sw, 'drain'); // three 1-min alarm ticks
    expect(await states(sw)).toEqual(['pending', 'pending', 'pending']);
    const b = await badge(sw);
    expect(b.text).toBe('ERR');
    expect(b.color).toEqual([255, 54, 54, 255]);
    const alert: any = await sw.evaluate(async () => (await chrome.storage.local.get('lastAlert')).lastAlert);
    expect(alert.code).toBe('SERVICE_UNREACHABLE');
    expect(svc.posts).toEqual([]);
    svc.mode = 'up';
    await cc(sw, 'poll', true); // the 30 s status alarm: service answers → drain at once (plan D2)
    await waitFor(async () => ((await states(sw)).every((s) => s === 'done') ? true : undefined));
    expect(svc.stored).toEqual(ids);
    expect(svc.posts).toEqual(ids);
    expect(await sw.evaluate(async () => (await chrome.storage.local.get('lastAlert')).lastAlert)).toBeUndefined();
    await waitFor(async () => ((await badge(sw)).text === 'OFF•' ? true : undefined)); // disarmed, calibrating, nothing else
  } finally {
    await ctx.close();
  }
});

test('F9-E02 browser closed with pending captures → delivered on the next start, once each', async () => {
  const first = await launch();
  svc.mode = 'down';
  const ids = [await cc(first.sw, 'injectCapture'), await cc(first.sw, 'injectCapture', { created_at: Date.now() + 1 })];
  await cc(first.sw, 'drain');
  await first.ctx.close();
  expect(svc.stored).toEqual([]);
  svc.mode = 'up';
  const second = await launch(first.userDir);
  try {
    // No test hook is called: the worker's own start-up drain delivers them.
    await waitFor(async () => (svc.stored.length === 2 ? true : undefined), 30_000);
    expect(svc.stored).toEqual(ids);
    expect(new Set(svc.posts).size).toBe(svc.posts.length);
    await waitFor(async () => ((await states(second.sw)).every((s) => s === 'done') ? true : undefined));
  } finally {
    await second.ctx.close();
  }
});

test('F9-E03 service worker killed mid-upload → re-POST answered 200 duplicate → one stored capture, record done', async () => {
  const { ctx, sw } = await launch();
  try {
    svc.mode = 'slow';
    const id = await cc(sw, 'injectCapture');
    void cc(sw, 'drain').catch(() => undefined);
    await waitFor(async () => (svc.posts.length === 1 ? true : undefined));
    const page = await ctx.newPage();
    const cdp = await ctx.newCDPSession(page);
    await cdp.send('ServiceWorker.enable');
    await cdp.send('ServiceWorker.stopAllWorkers');
    svc.mode = 'up';
    const woke = ctx.waitForEvent('serviceworker', { timeout: 10_000 }).catch(() => undefined);
    await page.goto(`chrome-extension://${EXT_ID}/popup.html`); // wakes a fresh worker
    const sw2 = (await woke) ?? ctx.serviceWorkers()[0];
    await waitFor(async () => ((await states(sw2))[0] === 'done' ? true : undefined));
    expect(svc.posts).toEqual([id, id]);
    expect(svc.stored).toEqual([id]);
    const log = (await sw2.evaluate(async () => (await chrome.storage.local.get('log')).log)) as any[];
    expect(log.some((l) => l.msg === 'orphaned upload reset to pending' && l.capture_id === id)).toBe(true);
    expect(await sw2.evaluate(async () => (await chrome.storage.local.get('lastAlert')).lastAlert)).toBeUndefined();
  } finally {
    await ctx.close();
  }
});

test('F9-E04 413 → dead: popup lists it with Download WAV (a valid WAV) and Retry; Retry delivers it', async () => {
  const { ctx, sw } = await launch();
  try {
    svc.mode = 'reject';
    const id = await cc(sw, 'injectCapture', { seconds: 2 });
    await cc(sw, 'drain');
    expect(await states(sw)).toEqual(['dead']);
    expect((await badge(sw)).text).toBe('1!'); // review S5: a dead letter is N!, not a second alert to dismiss
    const popup = await ctx.newPage();
    await popup.goto(`chrome-extension://${EXT_ID}/popup.html`);
    const row = popup.locator(`.dead[data-id="${id}"]`);
    await expect(row).toContainText('TOO_LARGE');
    await expect(row.getByRole('button', { name: 'Download WAV' })).toBeVisible();
    await expect(row.getByRole('button', { name: 'Retry' })).toBeVisible();
    // Download WAV: the region of the stored buffer.
    // chrome.downloads runs in the worker, so read the finished item there (no page 'download' event).
    await row.getByRole('button', { name: 'Download WAV' }).click();
    const item: any = await waitFor(async () => {
      const [d] = await sw.evaluate(() => chrome.downloads.search({}));
      return d?.state === 'complete' ? d : undefined;
    });
    // Playwright stores the bytes under its own artifact name; the bytes are what matter.
    const h = readHeader(readFileSync(item.filename));
    expect(h.sampleRate).toBe(8000);
    expect(h.frames).toBe(16000);
    // Dismiss the letter from the badge → idle (the record and its WAV stay).
    await row.getByRole('button', { name: 'Dismiss from badge' }).click();
    await waitFor(async () => ((await badge(sw)).text === 'OFF•' ? true : undefined));
    // Retry once the service accepts it.
    svc.mode = 'up';
    await popup.locator(`.dead[data-id="${id}"]`).getByRole('button', { name: 'Retry' }).click();
    await waitFor(async () => ((await states(sw))[0] === 'done' ? true : undefined));
    expect(svc.stored).toEqual([id]);
    await expect(popup.locator('.dead')).toHaveCount(0);
  } finally {
    await ctx.close();
  }
});

test('F9-E05 badge follows /v1/status: red count, amber count, calibrating dot; status down never shows zero', async () => {
  const { ctx, sw } = await launch();
  try {
    const check = async (text: string, color?: number[]) => {
      await cc(sw, 'poll', true);
      const b = await badge(sw);
      expect(b.text).toBe(text);
      if (color) expect(b.color).toEqual(color);
    };
    svc.needsReview = { red: 2, yellow: 5 };
    await check('2', [255, 54, 54, 255]);
    svc.needsReview = { red: 0, yellow: 3 };
    await check('3', [245, 166, 35, 255]);
    svc.needsReview = { red: 0, yellow: 0 };
    await check('OFF•', [85, 85, 85, 255]);
    svc.calibrating = false;
    await check('OFF');
    svc.needsReview = { red: 4, yellow: 0 };
    await check('4', [255, 54, 54, 255]);
    // Review B2: the service stops answering. The last known count stays (never OFF) …
    svc.statusUp = false;
    await check('4', [255, 54, 54, 255]);
    expect(await sw.evaluate(() => chrome.action.getTitle({}))).toMatch(/last known/);
    await check('4');
    // … and the third failed poll in a row turns it into a red SERVICE_UNREACHABLE.
    await check('ERR', [255, 54, 54, 255]);
    const popup = await ctx.newPage();
    await popup.goto(`chrome-extension://${EXT_ID}/popup.html`);
    await expect(popup.locator('#service')).toContainText('last known 4 red');
    await expect(popup.locator('#alert')).toContainText('SERVICE_UNREACHABLE');
    await expect(popup.locator('#reviews')).toContainText('unreachable');
  } finally {
    await ctx.close();
  }
});

test('F9-R09 alarms are recreated at every worker start', async () => {
  const { ctx, sw } = await launch();
  try {
    const alarms = async (w: Worker) => (await w.evaluate(() => chrome.alarms.getAll())).map((a: any) => [a.name, a.periodInMinutes]).sort();
    expect(await waitFor(async () => ((await alarms(sw)).length === 2 ? alarms(sw) : undefined))).toEqual([
      ['outbox', 1],
      ['status', 0.5],
    ]);
    await sw.evaluate(() => chrome.alarms.clearAll());
    const page = await ctx.newPage();
    const cdp = await ctx.newCDPSession(page);
    await cdp.send('ServiceWorker.enable');
    await cdp.send('ServiceWorker.stopAllWorkers');
    const woke = ctx.waitForEvent('serviceworker', { timeout: 10_000 }).catch(() => undefined);
    await page.goto(`chrome-extension://${EXT_ID}/popup.html`);
    const sw2 = (await woke) ?? ctx.serviceWorkers()[0];
    expect(await waitFor(async () => ((await alarms(sw2)).length === 2 ? alarms(sw2) : undefined))).toHaveLength(2);
  } finally {
    await ctx.close();
  }
});

// ---- Review B3: how the poll and upload alerts interact in background.ts (real worker, real storage) ----

const alertsOf = async (sw: Worker) =>
  ((await sw.evaluate(async () => (await chrome.storage.local.get('alerts')).alerts)) ?? {}) as Record<string, any>;
const logCount = async (sw: Worker, msg: string) =>
  (((await sw.evaluate(async () => (await chrome.storage.local.get('log')).log)) ?? []) as any[]).filter((l) => l.msg === msg).length;

async function outage(sw: Worker) {
  svc.mode = 'down';
  for (let i = 0; i < 3; i++) await cc(sw, 'poll', true);
  await waitFor(async () => ((await badge(sw)).text === 'ERR' ? true : undefined));
  expect(Object.keys(await alertsOf(sw))).toEqual(['SERVICE_UNREACHABLE']);
}

test('B3-1 outage, then the tab capture ends, then re-arm: still red SERVICE_UNREACHABLE', async () => {
  const { ctx, sw } = await launch();
  try {
    const page = await ctx.newPage();
    await page.goto(`${base}/tab`);
    const tabId = (await sw.evaluate(async (u) => (await chrome.tabs.query({ url: u + '/*' }))[0]?.id, base)) as number;
    expect((await cc(sw, 'arm', tabId)).ok).toBe(true);
    await outage(sw);
    // The offscreen document reports the end of the stream (same message as F3's M4 path).
    const popup = await ctx.newPage();
    await popup.goto(`chrome-extension://${EXT_ID}/popup.html`);
    await popup.evaluate(() => chrome.runtime.sendMessage({ target: 'background', type: 'stream-ended', reason: 'test' }));
    await waitFor(async () => ('CAPTURE_STREAM_ENDED' in (await alertsOf(sw)) ? true : undefined));
    expect((await badge(sw)).text).toBe('ERR');
    // Re-arm resolves the capture alert only.
    expect((await cc(sw, 'arm', tabId)).ok).toBe(true);
    expect(Object.keys(await alertsOf(sw))).toEqual(['SERVICE_UNREACHABLE']);
    expect((await badge(sw)).text).toBe('ERR');
    const last: any = await sw.evaluate(async () => (await chrome.storage.local.get('lastAlert')).lastAlert);
    expect(last.code).toBe('SERVICE_UNREACHABLE');
    await cc(sw, 'poll', true); // still down: re-asserted, not re-notified
    expect((await badge(sw)).text).toBe('ERR');
    expect(await logCount(sw, 'notify SERVICE_UNREACHABLE')).toBe(1);
  } finally {
    await ctx.close();
  }
});

test('B3-2 dismiss during the outage: notification gone, badge still red, no re-notify', async () => {
  const { ctx, sw } = await launch();
  try {
    await outage(sw);
    expect(Object.keys(await sw.evaluate(() => chrome.notifications.getAll()))).toContain('alert-SERVICE_UNREACHABLE');
    const popup = await ctx.newPage();
    await popup.goto(`chrome-extension://${EXT_ID}/popup.html`);
    await popup.getByRole('button', { name: 'Dismiss notification' }).click();
    await waitFor(async () => ((await alertsOf(sw)).SERVICE_UNREACHABLE?.dismissed ? true : undefined));
    await expect(popup.locator('#alert')).toContainText('stays red until it is fixed');
    expect(Object.keys(await sw.evaluate(() => chrome.notifications.getAll()))).not.toContain('alert-SERVICE_UNREACHABLE');
    await cc(sw, 'poll', true);
    expect((await badge(sw)).text).toBe('ERR');
    expect(await logCount(sw, 'notify SERVICE_UNREACHABLE')).toBe(1);
  } finally {
    await ctx.close();
  }
});

test('B3-3 a slow /status (beyond the 5 s timeout) while there is a red count: still red', async () => {
  const { ctx, sw } = await launch();
  try {
    svc.needsReview = { red: 2, yellow: 0 };
    await cc(sw, 'poll', true);
    expect((await badge(sw)).text).toBe('2');
    svc.statusSlowMs = 6000;
    await cc(sw, 'poll', true);
    const b = await badge(sw);
    expect(b).toEqual({ text: '2', color: [255, 54, 54, 255] });
    expect(await alertsOf(sw)).toEqual({}); // /health answered: slow, not unreachable
  } finally {
    svc.statusSlowMs = 0;
    await ctx.close();
  }
});

test('B3-4 upload and poll both fail, then recovery: one notification, cleared exactly once', async () => {
  const { ctx, sw } = await launch();
  try {
    svc.mode = 'down';
    const id = await cc(sw, 'injectCapture');
    for (let i = 0; i < 3; i++) {
      await cc(sw, 'drain');
      await cc(sw, 'poll', true);
    }
    expect((await alertsOf(sw)).SERVICE_UNREACHABLE.sources.sort()).toEqual(['poll', 'upload']);
    expect(await logCount(sw, 'notify SERVICE_UNREACHABLE')).toBe(1);
    svc.mode = 'up';
    await cc(sw, 'poll', true); // /health answers → poll source resolved, drain → upload source resolved
    await waitFor(async () => (svc.stored.length === 1 ? true : undefined));
    await waitFor(async () => (Object.keys(await alertsOf(sw)).length === 0 ? true : undefined));
    expect(svc.stored).toEqual([id]);
    await cc(sw, 'poll', true);
    await cc(sw, 'drain');
    expect(await logCount(sw, 'alert cleared SERVICE_UNREACHABLE')).toBe(1);
    expect(await sw.evaluate(async () => (await chrome.storage.local.get('lastAlert')).lastAlert)).toBeUndefined();
    await waitFor(async () => ((await badge(sw)).text === 'OFF•' ? true : undefined));
  } finally {
    await ctx.close();
  }
});

test('N1 /status keeps failing while /health answers: red STATUS_UNAVAILABLE after 3, one notification, stale counts; cleared by a good /status', async () => {
  const { ctx, sw } = await launch();
  try {
    svc.needsReview = { red: 0, yellow: 0 };
    await cc(sw, 'poll', true);
    expect((await badge(sw)).text).toBe('OFF•');
    svc.statusBroken = true;
    svc.needsReview = { red: 5, yellow: 0 }; // new reds the badge cannot see
    await cc(sw, 'poll', true);
    await cc(sw, 'poll', true);
    expect((await badge(sw)).text).toBe('OFF•'); // two failures: stale but not yet an alert
    await cc(sw, 'poll', true);
    expect(await badge(sw)).toEqual({ text: 'ERR', color: [255, 54, 54, 255] });
    expect(Object.keys(await alertsOf(sw))).toEqual(['STATUS_UNAVAILABLE']);
    await cc(sw, 'poll', true);
    expect(await logCount(sw, 'notify STATUS_UNAVAILABLE')).toBe(1);
    const popup = await ctx.newPage();
    await popup.goto(`chrome-extension://${EXT_ID}/popup.html`);
    await expect(popup.locator('#service')).toContainText(/last updated (less than a minute|\d+ min) ago/);
    await expect(popup.locator('#alert')).toContainText('STATUS_UNAVAILABLE');
    // A good /health alone never clears it; a good /status does, exactly once.
    svc.statusBroken = false;
    await cc(sw, 'poll', true);
    expect(await alertsOf(sw)).toEqual({});
    expect((await badge(sw)).text).toBe('5');
    await cc(sw, 'poll', true);
    expect(await logCount(sw, 'alert cleared STATUS_UNAVAILABLE')).toBe(1);
  } finally {
    await ctx.close();
  }
});

test('F9-R10 chrome.notifications.create throws: badge still red, ALERT_FAILED logged and shown, nothing crashes', async () => {
  const { ctx, sw } = await launch();
  try {
    await sw.evaluate(() => {
      (chrome.notifications as any).create = () => {
        throw new Error('test: notifications blocked');
      };
    });
    svc.mode = 'down';
    for (let i = 0; i < 3; i++) await cc(sw, 'poll', true);
    await waitFor(async () => ((await badge(sw)).text === 'ERR' ? true : undefined));
    expect((await badge(sw)).color).toEqual([255, 54, 54, 255]);
    const a = await alertsOf(sw);
    expect(Object.keys(a).sort()).toEqual(['ALERT_FAILED', 'SERVICE_UNREACHABLE']);
    expect(a.ALERT_FAILED.message).toMatch(/notifications blocked/);
    expect(await logCount(sw, 'ALERT_FAILED')).toBe(1);
    expect(await logCount(sw, 'notify SERVICE_UNREACHABLE')).toBe(0); // not claimed as delivered
    // A rejected promise is handled the same way, and the worker keeps working.
    await sw.evaluate(() => {
      (chrome.notifications as any).create = () => Promise.reject(new Error('test: rejected'));
    });
    await cc(sw, 'injectCapture');
    svc.mode = 'reject'; // a dead letter needs a notification too
    await cc(sw, 'drain');
    expect(await logCount(sw, 'ALERT_FAILED')).toBe(2);
    expect((await badge(sw)).text).toBe('ERR');
    const popup = await ctx.newPage();
    await popup.goto(`chrome-extension://${EXT_ID}/popup.html`);
    await expect(popup.locator('#alert')).toContainText('ALERT_FAILED');
    await expect(popup.locator('#alert')).toContainText('SERVICE_UNREACHABLE');
  } finally {
    await ctx.close();
  }
});
