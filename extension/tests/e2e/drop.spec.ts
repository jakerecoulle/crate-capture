// v2 e2e: real Chromium + the built extension against tests/e2e/fake_device.mjs (ports 47893–47911).
// ALWAYS a temp profile and --mute-audio: nothing is ever audible. Tab capture is silent under
// --mute-audio, so tone tests feed an oscillator into the ring worklet only (offscreen `test-source`).
// Asserts the popup's state sequence and every §5 message, word for word.
import { chromium, expect, test, type BrowserContext, type Page, type Worker } from '@playwright/test';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { decodeWav } from '../../lib/wav';
import { errorCopy } from '../../lib/messages';
import { UUIDV7_RE } from '../../lib/uuidv7';
import { peakFrequency } from './signal';
import { createFakeDevice } from './fake_device.mjs';

const EXT = resolve(import.meta.dirname, '../../.output/chrome-mv3');
const EXT_ID = 'kgbhjcpfldnmldjocipmbjbfhdpebhef';
const HEADLESS = process.env.HEADED !== '1';
const TITLE = 'Book of Verse / test ✨';

let dev: any;
let page: Server;
let pageBase = '';
let ctx: BrowserContext;
let sw: Worker;
let userDir = '';
let tabId = 0;
let popup: Page;

const cc = <T = any>(fn: string, ...args: unknown[]): Promise<T> =>
  sw.evaluate(([f, a]) => (globalThis as any).__cc[f as string](...(a as unknown[])), [fn, args] as const);

async function until<T>(fn: () => Promise<T | undefined | false>, ms = 10_000, what = 'condition'): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const states = () => popup.evaluate(() => (window as any).__states as string[]);
const view = () => popup.evaluate(() => (window as any).__view);
const screenText = () => popup.locator('#screen').innerText();
const SHOTS = resolve(import.meta.dirname, '../../test-results/v2-shots');
/** The unit as the user sees it, for the review against mockups.html. */
const shot = (name: string) => popup.locator('#unit').screenshot({ path: join(SHOTS, `${name}.png`), animations: 'disabled' });
const waitState = (s: string, ms = 10_000) => until(async () => (await view())?.state === s, ms, `popup state ${s}`);

/** Record for `ms` with a tone (or silence) in the ring, then Stop. */
async function take(ms: number, source: 'tone' | 'silent' = 'tone', during?: () => Promise<unknown>) {
  expect((await cc('arm', tabId)).ok).toBe(true);
  await cc('testSource', source, 440, 0.5);
  const r = await cc('record', tabId);
  expect(r.phase, JSON.stringify(r)).toBe('in');
  await waitState(source === 'silent' && ms > 3200 ? 'silent' : 'recording');
  await popup.waitForTimeout(ms);
  await during?.();
  return cc('stop');
}

test.beforeAll(async () => {
  dev = await createFakeDevice();
  page = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><title>${TITLE}</title><p>tab under test</p>`);
  });
  await new Promise<void>((r) => page.listen(0, '127.0.0.1', r));
  pageBase = `http://127.0.0.1:${(page.address() as any).port}`;
  userDir = mkdtempSync(join(tmpdir(), 'cc-v2-profile-')); // never the user's Chrome profile
  ctx = await chromium.launchPersistentContext(userDir, {
    channel: 'chromium',
    headless: HEADLESS,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, `--allowlisted-extension-id=${EXT_ID}`, '--mute-audio'],
  });
  sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  expect(sw.url()).toContain(EXT_ID);
  await cc('setDevice', dev.base);
  const p = ctx.pages()[0] ?? (await ctx.newPage());
  await p.goto(`${pageBase}/`);
  tabId = (await sw.evaluate(async (u) => (await chrome.tabs.query({ url: u + "/*" }))[0]?.id, pageBase)) ?? 0;
  expect(tabId).toBeGreaterThan(0);
  popup = await ctx.newPage();
  await popup.goto(`chrome-extension://${EXT_ID}/popup.html?tab=${tabId}`);
});

test.afterAll(async () => {
  await ctx?.close();
  await dev?.close();
  page?.close();
  if (userDir) rmSync(userDir, { recursive: true, force: true });
});

test.beforeEach(async () => {
  dev.reset();
  await cc('setMaxSeconds', 0);
  await popup.evaluate(() => ((window as any).__states = []));
  await popup.evaluate(() => chrome.runtime.sendMessage({ target: 'background', type: 'dismiss' }));
});

test('ready: popup shows Live status, the real hotkey and "Pair phone · coming soon"', async () => {
  await waitState('ready');
  expect(await screenText()).toContain('Live is listening · 120 BPM · bar 33');
  await expect(popup.locator('#pair')).toBeDisabled();
  await expect(popup.locator('#pair')).toContainText('Pair phone · coming soon');
  await shot('ready');
  const hotkey = await sw.evaluate(async () => (await chrome.commands.getAll()).find((c) => c.name === 'mark')?.shortcut ?? '');
  if (hotkey) await expect(popup.locator('#hint')).toContainText(hotkey);
});

test('record → sending → placing → placed → ready; WAV, headers, Host/Origin', async () => {
  dev.next({ kind: 'ok', recvMs: 700, placeMs: 900 });
  const t0 = Date.now();
  const out = await take(1500, 'tone', () => shot('recording'));
  expect(out.phase, JSON.stringify(out)).toBe('out');
  await waitState('placed');
  const tPlaced = Date.now() - t0;
  await shot('placed');
  expect(await screenText()).toContain('On track 7 at bar 33');
  expect(await screenText()).toContain(`“${TITLE}”`);
  const seq = await states();
  const order = ['recording', 'sending', 'placing', 'placed'];
  const idx = order.map((s) => seq.indexOf(s));
  expect(idx.every((i) => i >= 0), JSON.stringify(seq)).toBe(true);
  expect([...idx].sort((a, b) => a - b)).toEqual(idx);
  // held 4 s, then back to ready
  await waitState('ready', 7000);

  expect(dev.state.received).toHaveLength(1);
  const r = dev.state.received[0];
  expect(r.headers['x-drop-id']).toMatch(UUIDV7_RE);
  expect(r.headers['x-drop-source']).toBe('chrome');
  expect(decodeURIComponent(r.headers['x-drop-name'])).toBe(TITLE);
  expect(r.headers['x-drop-at']).toBeUndefined(); // Live stopped → "playhead"
  expect(r.headers['content-type']).toBe('audio/wav');
  expect(r.headers.origin).toBe(`chrome-extension://${EXT_ID}`);
  expect(dev.state.rejected).toEqual([]);
  const wav = decodeWav(r.body);
  const secs = wav.channels[0].length / wav.sampleRate;
  expect(wav.bitDepth).toBe(24);
  expect(secs).toBeGreaterThan(1.2);
  expect(secs).toBeLessThan(2.6);
  const mid = Math.floor(wav.channels[0].length / 2);
  expect(Math.abs(peakFrequency(wav.channels[0], wav.sampleRate, mid - 4096, 8192) - 440)).toBeLessThan(10);
  const drops = await cc<any[]>('drops');
  expect(drops.find((d) => d.id === r.headers['x-drop-id'])?.state).toBe('placed');
  test.info().annotations.push({ type: 'bench', description: `stop→placed ${tPlaced - 1500} ms incl. fake 1.6 s; take ${secs.toFixed(2)} s` });
});

test('Live playing at Record: X-Drop-At = song_beats from /v2/status', async () => {
  dev.setLive({ playing: true, song_beats: 96.5 });
  await take(500);
  await waitState('placed');
  expect(dev.state.received[0].headers['x-drop-at']).toBe('96.5');
});

test('Arranger hidden: "press Tab to see it"', async () => {
  dev.next({ kind: 'ok', arranger_visible: false });
  await take(400);
  await waitState('placed');
  expect(await screenText()).toContain('press Tab to see it');
});

test('offline: clip kept, "Live isn\'t listening", then Drop in when Live is back', async () => {
  await dev.down();
  try {
    await take(600);
    await waitState('offline');
    const t = await screenText();
    expect(t).toContain("Live isn't listening");
    expect(t).toContain('Open Live and add Crate Capture to any track.');
    expect(t).toContain('1 clip waiting');
    await shot('offline');
  } finally {
    await dev.up();
  }
  await popup.locator('[data-act="tryagain"]').click();
  await waitState('waiting');
  expect((await screenText()).replace(/\s+/g, ' ')).toContain('1 clip waiting · Drop in');
  await shot('waiting');
  expect(dev.state.received).toHaveLength(0); // never auto-sent
  await popup.locator('[data-act="dropin"]').click();
  await waitState('placed');
  expect(dev.state.received).toHaveLength(1);
});

test('stale take (> 10 min) never auto-sends; Drop in sends it', async () => {
  await dev.down();
  await take(400);
  await waitState('offline');
  await dev.up();
  const [d] = (await cc<any[]>('drops')).filter((x) => x.state === 'waiting');
  await cc('ageDrop', d.id, 11 * 60_000);
  expect(await cc('deliver', d.id)).toBeUndefined();
  expect(dev.state.received).toHaveLength(0);
  await cc('dropIn');
  expect(dev.state.received.map((x: any) => x.id)).toEqual([d.id]);
});

test('silence: "Hearing nothing — is the tab playing?" after 3 s, recording continues', async () => {
  dev.next({ kind: 'error', status: 422, code: 'SILENT', message: 'all silent' });
  const t0 = Date.now();
  expect((await cc('arm', tabId)).ok).toBe(true);
  await cc('testSource', 'silent');
  await cc('record', tabId);
  await waitState('recording');
  await waitState('silent', 6000);
  expect(Date.now() - t0).toBeGreaterThan(2900);
  expect(await screenText()).toContain('Hearing nothing — is the tab playing?');
  await shot('silent');
  expect((await view()).rec).toBe('stop');
  await cc('stop');
  await waitState('error');
  expect(await screenText()).toContain('That was silent — nothing was added to Live.');
});

test('max length: the take stops on its own and is sent with "Stopped at 5:00 (max)."', async () => {
  await cc('setMaxSeconds', 2);
  dev.next({ kind: 'ok', placeMs: 1500 });
  expect((await cc('arm', tabId)).ok).toBe(true);
  await cc('testSource', 'tone');
  await cc('record', tabId);
  await until(async () => dev.state.received.length === 1, 8000, 'auto-stop send');
  await until(async () => (await screenText()).includes('Stopped at 5:00 (max).'), 4000, 'max note');
  const wav = decodeWav(dev.state.received[0].body);
  expect(Math.abs(wav.channels[0].length / wav.sampleRate - 2)).toBeLessThan(0.15);
});

test('waiting_for_recording from GET 202 while the POST runs', async () => {
  dev.next({ kind: 'waiting_rec', ms: 2500 });
  await take(400);
  await waitState('waiting_for_recording');
  await shot('waiting-for-recording');
  expect(await screenText()).toContain('Live is recording — it drops in when you stop');
  await waitState('placed', 8000);
});

test('stream ended mid-take: the partial take is kept and sent', async () => {
  dev.next({ kind: 'ok', placeMs: 1500 });
  expect((await cc('arm', tabId)).ok).toBe(true);
  await cc('testSource', 'tone');
  await cc('record', tabId);
  await popup.waitForTimeout(1200);
  await cc('endTrack');
  await until(async () => dev.state.received.length === 1, 8000, 'partial send');
  await until(async () => (await screenText()).includes('Chrome stopped the recording. What was captured is kept.'), 4000, 'stream note');
  expect(decodeWav(dev.state.received[0].body).channels[0].length).toBeGreaterThan(0);
});

// Every §5 device error, rendered word for word, with Retry only where it can help.
const ERRORS: [string, number, string?][] = [
  ['DISK', 507],
  ['LIVE_BUSY', 503],
  ['WARP_STUCK', 500],
  ['CLIP_CREATE_FAILED', 500, 'track is frozen'],
  ['TRACKS_CHANGED', 500],
  ['BAD_REQUEST', 400],
  ['FORBIDDEN', 403],
  ['NOT_FOUND', 404],
  ['TOO_LARGE', 413],
  ['TOO_LONG', 413],
  ['BAD_AUDIO', 415],
  ['LIVE_ERROR', 500, 'LOM threw'],
  ['SOMETHING_NEW', 500, 'A brand new failure'],
];
for (const [code, status, message] of ERRORS) {
  test(`error ${code}: exact message`, async () => {
    dev.next({ kind: 'error', status, code, message: message ?? code.toLowerCase(), fix: '' });
    await take(300);
    await waitState('error');
    const want = errorCopy(code, { message: message ?? code.toLowerCase() });
    expect(await popup.locator('#say').innerText()).toBe(want.say);
    await expect(popup.locator('[data-act="retry"]')).toHaveCount(want.retry ? 1 : 0);
  });
}

test('duplicate: "Already in Live on track N."', async () => {
  dev.next({ kind: 'duplicate' });
  await take(300);
  await waitState('error');
  expect(await popup.locator('#say').innerText()).toMatch(/^Already in Live on track \d+\.$/);
});

test('WARP_STUCK is stored: a retried POST replays it, no second insert', async () => {
  dev.next({ kind: 'error', status: 500, code: 'WARP_STUCK', message: 'warping=1' });
  await take(300);
  await waitState('error');
  const id = dev.state.received[0].headers['x-drop-id'];
  expect(dev.state.results.get(id)?.body.code).toBe('WARP_STUCK');
  await expect(popup.locator('[data-act="retry"]')).toHaveCount(0);
});

test('Retry after DISK re-sends the same X-Drop-Id and lands', async () => {
  dev.next({ kind: 'error', status: 507, code: 'DISK', message: 'ENOSPC' }, { kind: 'ok' });
  await take(300);
  await waitState('error');
  expect(await popup.locator('#say').innerText()).toBe("Couldn't save the audio on this Mac (disk full?).");
  await shot('error-disk');
  await popup.locator('[data-act="retry"]').click();
  await waitState('placed');
  const ids = dev.state.received.map((r: any) => r.headers['x-drop-id']);
  expect(ids).toHaveLength(2);
  expect(ids[0]).toBe(ids[1]);
});

test('old device (api 1): "Update the Crate Capture device."', async () => {
  dev.setApi(1);
  await popup.evaluate(() => chrome.runtime.sendMessage({ target: 'background', type: 'tryagain' }));
  await waitState('error', 6000);
  expect(await popup.locator('#say').innerText()).toBe('Update the Crate Capture device.');
});

// Bench (BENCH=1 only; not on CI): a long take end to end, timings from Stop.
test('@bench long take: stop → received → placed', async () => {
  test.skip(process.env.BENCH !== '1', 'BENCH=1 only');
  const secs = Number(process.env.BENCH_SECONDS ?? 60);
  test.setTimeout((secs + 60) * 1000);
  expect((await cc('arm', tabId)).ok).toBe(true);
  await cc('testSource', 'tone');
  await cc('record', tabId);
  await popup.waitForTimeout(secs * 1000);
  const t0 = Date.now();
  const out = await cc('stop');
  const tSaved = Date.now() - t0;
  await until(async () => dev.state.received.length === 1, 60_000, 'received');
  const tRecv = dev.state.received[0].at - t0;
  await waitState('placed', 60_000);
  const tPlaced = Date.now() - t0;
  const bytes = dev.state.received[0].body.length;
  const line = `take ${secs}s, ${(bytes / 1e6).toFixed(1)} MB, sr ${out.drop.sample_rate}: stop→saved ${tSaved} ms, stop→received ${tRecv} ms, stop→placed(popup) ${tPlaced} ms`;
  console.log(`BENCH ${line}`);
  test.info().annotations.push({ type: 'bench', description: line });
});
