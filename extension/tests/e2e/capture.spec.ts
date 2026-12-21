// S3 e2e: real Chromium + unpacked extension; capture a known test loop and verify the WAV.
import { chromium, expect, test, type BrowserContext, type Worker } from '@playwright/test';
import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { decodeWav, encodeWav } from '../../lib/wav';
import { compare, makeSource } from './signal';

const EXT = resolve(import.meta.dirname, '../../.output/chrome-mv3');
const EXT_ID = 'kgbhjcpfldnmldjocipmbjbfhdpebhef';
const HEADLESS = process.env.HEADED !== '1';
const SRC_RATE = Number(process.env.SRC_RATE ?? 44100);
const MARK_SECONDS = Number(process.env.MARK_SECONDS ?? 4);
// No <audio loop>: the element's loop seam is not sample-continuous, so play one long, unique source.
const SRC_SECONDS = MARK_SECONDS + 10;
const OUT = resolve(import.meta.dirname, '../../test-results/s3');

const source = makeSource(SRC_RATE, SRC_SECONDS);
const sourceWav = Buffer.from(encodeWav(source, SRC_RATE, 24));
const ingested: { path: string; headers: Record<string, unknown>; body: Buffer }[] = [];

let server: Server;
let base = '';

test.beforeAll(async () => {
  mkdirSync(OUT, { recursive: true });
  server = createServer((req, res) => {
    if (req.method === 'POST' || req.method === 'OPTIONS') {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        ingested.push({ path: req.url!, headers: req.headers, body: Buffer.concat(chunks) });
        // Echo the private-network preflight header in case Chrome sends one.
        res.writeHead(200, {
          'access-control-allow-origin': '*',
          'access-control-allow-headers': '*',
          'access-control-allow-private-network': 'true',
          'content-type': 'text/plain',
        });
        res.end(`got ${Buffer.concat(chunks).length} bytes`);
      });
      return;
    }
    if (req.url === '/source.wav') {
      res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': sourceWav.length });
      return res.end(sourceWav);
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><title>S3 test tone</title>
      <audio id="a" src="/source.wav"></audio>
      <script>
        const a = document.getElementById('a');
        a.addEventListener('playing', () => { window.playing = true; });
        a.play().catch(e => { window.playError = String(e); });
      </script>`);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});

test.afterAll(() => server?.close());

async function launch(allowlist: boolean): Promise<{ ctx: BrowserContext; sw: Worker; downloads: string }> {
  const userDir = mkdtempSync(join(tmpdir(), 's3-profile-'));
  const downloads = join(userDir, 'Downloads');
  const args = [
    `--disable-extensions-except=${EXT}`,
    `--load-extension=${EXT}`,
    '--autoplay-policy=no-user-gesture-required',
  ];
  if (allowlist) args.push(`--allowlisted-extension-id=${EXT_ID}`);
  const ctx = await chromium.launchPersistentContext(userDir, {
    channel: 'chromium', // full Chromium (new headless supports extensions)
    headless: HEADLESS,
    // Playwright adds --mute-audio in headless mode; a muted tab captures pure silence.
    ignoreDefaultArgs: ['--mute-audio'],
    args,
    acceptDownloads: true,
    downloadsPath: downloads,
  });
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  expect(sw.url()).toContain(EXT_ID);
  return { ctx, sw, downloads };
}

async function openTonePage(ctx: BrowserContext, sw: Worker) {
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  await page.goto(`${base}/`);
  await page.waitForFunction(() => (window as any).playing === true || (window as any).playError, null, { timeout: 10_000 });
  expect(await page.evaluate(() => (window as any).playError)).toBeUndefined();
  const tabId = await sw.evaluate(async (url) => (await chrome.tabs.query({ url: url + '/*' }))[0]?.id, base);
  expect(tabId).toBeGreaterThan(0);
  return { page, tabId: tabId as number };
}

test('without allowlist, capture without a user gesture is refused', async () => {
  const { ctx, sw } = await launch(false);
  try {
    const { tabId } = await openTonePage(ctx, sw);
    const r = await sw.evaluate((id) => (globalThis as any).__s3.arm(id), tabId);
    writeFileSync(join(OUT, 'no-gesture.json'), JSON.stringify(r, null, 2));
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/invoked/i);
  } finally {
    await ctx.close();
  }
});

test('captures a marked region as lossless PCM WAV', async () => {
  test.setTimeout(90_000 + MARK_SECONDS * 2000);
  const { ctx, sw, downloads } = await launch(true);
  try {
    const { page, tabId } = await openTonePage(ctx, sw);
    const arm = await sw.evaluate((id) => (globalThis as any).__s3.arm(id), tabId);
    expect(arm.ok, JSON.stringify(arm)).toBe(true);
    await sw.evaluate((u) => (globalThis as any).__s3.toOffscreen({ type: 'setIngest', url: u }), `${base}/ingest`);

    // Local-network probe from the service worker (the offscreen doc POSTs the WAV on mark out).
    const probe = await sw.evaluate((u) => (globalThis as any).__s3.postProbe(u), `${base}/probe`);

    // Is the tab still audible? Chrome reports audible tabs via chrome.tabs (audible flag).
    await page.waitForTimeout(1000);
    const audible = await sw.evaluate(async (id) => (await chrome.tabs.get(id)).audible, tabId);

    const srcTimeAtIn = await page.evaluate(() => (document.getElementById('a') as HTMLAudioElement).currentTime);
    const markIn = await sw.evaluate(() => (globalThis as any).__s3.mark());
    expect(markIn.phase).toBe('in');
    await page.waitForTimeout(MARK_SECONDS * 1000);
    const out = await sw.evaluate(() => (globalThis as any).__s3.mark());
    expect(out.phase).toBe('out');

    // 1) duration: WAV length vs wall-clock span between the two marks (in the SW)
    const wavMs = (out.frames / out.sampleRate) * 1000;

    // 2) the POSTed (24-bit) WAV, and the two downloaded files
    const posted = ingested.find((x) => x.path === '/ingest');
    expect(posted, 'offscreen POST reached the local server').toBeTruthy();
    const dl = await sw.evaluate(async (ids: Record<string, number>) => {
      const res: Record<string, any> = {};
      for (const [bits, id] of Object.entries(ids)) {
        for (let i = 0; i < 50; i++) {
          const [item] = await chrome.downloads.search({ id });
          if (item?.state === 'complete' || item?.state === 'interrupted') {
            res[bits] = { state: item.state, filename: item.filename, error: item.error, bytes: item.fileSize };
            break;
          }
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      return res;
    }, out.downloads);

    const results: Record<string, unknown> = {
      chromium: ctx.browser()?.version() ?? (await page.evaluate(() => navigator.userAgent)),
      headless: HEADLESS,
      sourceRate: SRC_RATE,
      srcTimeAtIn,
      arm,
      audibleWhileCaptured: audible,
      probe,
      ingest: out.ingest,
      markOut: { ...out, urls: undefined },
      wavMs,
      swSpanMs: out.swSpanMs,
      durationErrorMs: wavMs - out.swSpanMs,
      downloads: dl,
      lnaHeaders: ingested.map((x) => ({ path: x.path, origin: x.headers.origin, pna: x.headers['access-control-request-private-network'] })),
      channels: {} as Record<string, unknown>,
    };

    // Source time of the first captured frame (approx.): shifted when the ring clamped the start.
    const hint = srcTimeAtIn + (out.clampedStart ? (out.swSpanMs - wavMs) / 1000 : 0);
    const files: Record<string, Buffer> = { posted24: posted!.body };
    for (const [bits, d] of Object.entries(dl)) if (d.state === 'complete') files[`download${bits}`] = readFileSync(d.filename);
    for (const [name, buf] of Object.entries(files)) {
      const wav = decodeWav(buf);
      writeFileSync(join(OUT, `${name}.wav`), buf);
      (results.channels as any)[name] = {
        sampleRate: wav.sampleRate,
        bitDepth: wav.bitDepth,
        seconds: wav.channels[0].length / wav.sampleRate,
        L: compare(wav.channels[0], wav.sampleRate, source[0], SRC_RATE, hint),
        R: compare(wav.channels[1], wav.sampleRate, source[1], SRC_RATE, hint),
      };
    }
    writeFileSync(join(OUT, `capture-${SRC_RATE}.json`), JSON.stringify(results, null, 2));
    console.log(JSON.stringify(results, null, 2));

    if (MARK_SECONDS < 180) {
      expect(Math.abs(wavMs - out.swSpanMs)).toBeLessThanOrEqual(50);
      expect(Math.abs(wavMs - MARK_SECONDS * 1000)).toBeLessThanOrEqual(250); // sanity vs requested span
    } else {
      // Span longer than the ring: region is clamped to the last 180 s.
      expect(out.clampedStart).toBe(true);
      expect(out.frames).toBe(180 * out.sampleRate);
    }
    expect(out.ingest?.ok).toBe(true);
    for (const [name, c] of Object.entries(results.channels as Record<string, any>)) {
      expect(c.seconds * 1000, name).toBeCloseTo(wavMs, -1);
      for (const ch of [c.L, c.R]) {
        expect(ch.rms, `${name} not silent`).toBeGreaterThan(0.05);
        expect(ch.correlation, `${name} correlates with source`).toBeGreaterThan(0.999);
        expect(ch.snrDb, `${name} SNR (lossless, not Opus)`).toBeGreaterThan(35);
      }
    }
    expect(Object.keys(files)).toEqual(expect.arrayContaining(['download16', 'download24']));
  } finally {
    await ctx.close();
  }
});
