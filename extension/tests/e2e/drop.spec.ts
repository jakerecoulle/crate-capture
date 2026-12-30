// v2 e2e: real Chromium + the built extension against tests/e2e/fake_device.mjs (ports 47893–47911).
// ALWAYS a temp profile and --mute-audio: nothing is ever audible. Tab capture is silent under
// --mute-audio, so tone tests feed an oscillator into the ring worklet only (offscreen `test-source`).
// Asserts the popup's state sequence and every §5 message, word for word.
import { chromium, expect, test, type BrowserContext, type Page, type Worker } from '@playwright/test';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { decodeWav } from '../../lib/wav';
import { unpackedId } from './ext-id';
import { UUIDV7_RE } from '../../lib/uuidv7';
import { peakFrequency } from './signal';
import { createFakeDevice } from './fake_device.mjs';

const EXT = resolve(import.meta.dirname, '../../.output/chrome-mv3');
let EXT_ID = ''; // no manifest key: computed from the build path, checked against the worker URL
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
  EXT_ID = unpackedId(EXT);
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
  await cc('clearDrops'); // each test starts with an empty outbox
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
  expect(wav.bitDepth).toBe(16); // v2 takes are Int16 (review M4, leader ruling)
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

test('readback_mismatch: placed with the amber note "Placed — check the clip in Live"', async () => {
  dev.next({ kind: 'ok', readback_mismatch: 'start_beat 132 != 128' });
  await take(300);
  await waitState('placed');
  expect(await popup.locator('#warn').innerText()).toBe('Placed — check the clip in Live');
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
    // Retrying asserts (#148): the popup can be "offline" from the status poll before Stop has stored the take.
    const screen = popup.locator('#screen');
    await expect(screen).toContainText("Live isn't listening");
    await expect(screen).toContainText('Open Live and add Crate Capture to any track.');
    await expect(screen).toContainText('1 clip waiting');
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
  const d = await until(async () => (await cc<any[]>('drops')).find((x) => x.state === 'waiting'), 5000, 'take waiting');
  await dev.up();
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

// Every device error from the contract table, with the exact §5 copy written HERE (never imported from the
// code under test, review M3) and the contract's fix sent by the device.
//          code                  HTTP  device message                 device fix                                       say (screen)                                                         sub (screen)                                                         retry
const ERRORS: [string, number, string, string, string, string, boolean][] = [
  ['SILENT', 422, 'all silent', 'Check the tab is playing, then record again.', 'That was silent — nothing was added to Live.', 'Check the tab is playing, then record again.', false],
  ['DISK', 507, 'ENOSPC', 'Free some disk space, then Retry.', "Couldn't save the audio on this Mac (disk full?).", 'Free some disk space, then Retry.', true],
  ['LIVE_BUSY', 503, "Live didn't answer.", 'Close any open dialog in Live, then Retry.', "Live didn't answer — close any open dialog in Live, then Retry.", '', true],
  ['WARP_STUCK', 500, 'Placed, but Live warped it.', 'Turn Warp off in the clip.', 'Placed, but Live warped it — turn Warp off in the clip.', '', false],
  ['CLIP_CREATE_FAILED', 500, 'track is frozen', 'The empty track is flagged "? capture failed"; delete it, then Retry.', "Live couldn't place the clip: track is frozen.", 'The empty track is flagged "? capture failed"; delete it, then Retry.', true],
  ['TRACKS_CHANGED', 500, 'Something unexpected changed in your set.', 'Check Undo in Live.', 'Something unexpected changed — check Undo.', '', false],
  ['BAD_REQUEST', 400, 'Missing or bad X-Drop-Id / headers.', 'Update the extension.', "The device didn't understand this take.", 'Update the extension.', false],
  ['FORBIDDEN', 403, 'Wrong Host or Origin.', 'Only the Crate Capture extension can send.', "Crate Capture in Live didn't accept this browser — reload the extension.", 'Only the Crate Capture extension can send.', false],
  ['NOT_FOUND', 404, 'Unknown drop id.', 'Send the drop again.', 'Live lost track of this take.', 'Send the drop again.', true],
  ['TOO_LARGE', 413, 'The body is over 200 MB.', 'Record a shorter clip.', 'That take is too big for Live (over 200 MB).', 'Record a shorter clip.', false],
  ['TOO_LONG', 413, 'Longer than 5:00 — nothing was added.', 'Record a shorter clip.', 'Longer than 5:00 — nothing was added to Live.', 'Record a shorter clip.', false],
  ['BAD_AUDIO', 415, "Couldn't read that audio.", 'Record again; if it repeats, report it.', "Live couldn't read that audio.", 'Record again; if it repeats, report it.', false],
  ['LIVE_ERROR', 500, 'LOM threw', 'Retry; if it repeats, report it.', 'Live refused the insert: LOM threw.', 'Retry; if it repeats, report it.', true],
  ['RECORDING_TOO_LONG', 503, 'Live was recording for over an hour — nothing was added.', 'Stop recording in Live, then Retry.', 'Live was recording for over an hour — nothing was added.', 'Stop recording in Live, then Retry.', true],
  ['SOMETHING_NEW', 500, 'A brand new failure', 'Do the new thing.', 'A brand new failure', 'Do the new thing.', true],
];
for (const [code, status, message, fix, say, sub, retry] of ERRORS) {
  test(`error ${code}: exact copy and fix`, async () => {
    dev.next({ kind: 'error', status, code, message, fix });
    await take(300);
    await waitState('error');
    expect(await popup.locator('#say').innerText()).toBe(say);
    // §5's one-line copies (LIVE_BUSY, WARP_STUCK, TRACKS_CHANGED) already hold the fix: no sub line.
    if (sub) expect(await popup.locator('#sub').innerText()).toBe(sub);
    else await expect(popup.locator('#sub')).toHaveCount(0);
    await expect(popup.locator('[data-act="retry"]')).toHaveCount(retry ? 1 : 0);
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

test('B1: a take that never reached Live is kept: Save WAV / Discard, and "Review" after a new take', async () => {
  dev.next({ kind: 'error', status: 415, code: 'BAD_AUDIO', message: 'bad', fix: '' }, { kind: 'ok' });
  await take(300);
  await waitState('error');
  await expect(popup.locator('[data-act="save"]')).toHaveCount(1);
  await expect(popup.locator('[data-act="discard"]')).toHaveCount(1);
  const bad = dev.state.received[0].headers['x-drop-id'];
  await take(300); // a new take must not strand the first one
  await waitState('placed');
  await waitState('ready', 7000);
  expect(await screenText()).toContain("1 take didn't reach Live");
  expect((await cc<any[]>('drops')).find((d) => d.id === bad)?.state).toBe('final');
  await popup.locator('[data-act="review"]').click();
  await waitState('error');
  expect(await popup.locator('#say').innerText()).toBe("Live couldn't read that audio.");
  await popup.locator('[data-act="discard"]').click();
  await until(async () => !(await cc<any[]>('drops')).some((d) => d.id === bad), 4000, 'discard');
  await waitState('ready');
  expect(await screenText()).not.toContain("didn't reach Live");
});

test('B2: a failed take is not stranded by a new recording: counted, Drop in sends it', async () => {
  dev.next({ kind: 'error', status: 503, code: 'LIVE_BUSY', message: 'busy', fix: '' }, { kind: 'ok' }, { kind: 'ok' });
  await take(300);
  await waitState('error');
  const failed = dev.state.received[0].headers['x-drop-id'];
  await take(300);
  await waitState('placed');
  await waitState('waiting', 7000);
  expect((await screenText()).replace(/\s+/g, ' ')).toContain('1 clip waiting · Drop in');
  expect(await sw.evaluate(() => chrome.action.getBadgeText({}))).toBe('1');
  await popup.locator('[data-act="dropin"]').click();
  await waitState('placed');
  expect(dev.state.received.map((r: any) => r.headers['x-drop-id'])).toContain(failed);
  expect((await cc<any[]>('drops')).find((d) => d.id === failed)?.state).toBe('placed');
});

test('M5: a device that refuses this browser (403 on status) does not say "open Live"', async () => {
  dev.state.forbid = true;
  try {
    await popup.evaluate(() => chrome.runtime.sendMessage({ target: 'background', type: 'tryagain' }));
    await waitState('error', 6000);
    expect(await popup.locator('#say').innerText()).toBe("Crate Capture in Live didn't accept this browser — reload the extension.");
  } finally {
    dev.state.forbid = false;
  }
});

test('#193: the device reports a newer release -> "Update available (v<x>) — Download" banner with How to update', async () => {
  await waitState('ready');
  await expect(popup.locator('#update')).toBeHidden();
  const url = 'https://github.com/jakerecoulle/crate-capture/releases/tag/v9.9.9';
  dev.setUpdate({ latest: '9.9.9', url });
  await expect(popup.locator('#update')).toBeVisible({ timeout: 6000 });
  await expect(popup.locator('#update .upd-row')).toHaveText('Update available (v9.9.9) — Download');
  await expect(popup.locator('#update-link')).toHaveAttribute('href', url);
  await popup.locator('#update-how summary').click();
  await expect(popup.locator('#update-how li')).toHaveCount(4);
  await shot('update-available');
  dev.setUpdate(null);
  await expect(popup.locator('#update')).toBeHidden({ timeout: 6000 });
});

test('old device (api 1): "Update the Crate Capture device."', async () => {
  dev.setApi(1);
  await popup.evaluate(() => chrome.runtime.sendMessage({ target: 'background', type: 'tryagain' }));
  await until(async () => (await view())?.say === 'Update the Crate Capture device.', 6000, 'api mismatch copy');
  expect((await view()).state).toBe('error');
});

// Contract drift (leader ruling): the REAL device server + ingest + lom.js on FakeLive, from Dev B's
// device/test/fake_device.mjs. Found at <repo>/device once the branches are merged (repo-relative default),
// or at CC_DEVICE_DIR (a device/ checkout) before that.
const REAL_DEVICE = [process.env.CC_DEVICE_DIR, resolve(import.meta.dirname, '../../../device')]
  .filter(Boolean)
  .map((d) => join(d as string, 'test/fake_device.mjs'))
  .find((f) => existsSync(f));
test('contract: a take lands through the real device (server + ingest + lom.js on FakeLive)', async () => {
  test.skip(!REAL_DEVICE, 'no device/ checkout (set CC_DEVICE_DIR)');
  const { startFakeDevice } = await import(pathToFileURL(REAL_DEVICE!).href);
  let real: any;
  for (let port = 47900; port <= 47911 && !real; port++) real = await startFakeDevice({ port }).catch(() => undefined);
  expect(real, 'no free port for the real device').toBeTruthy();
  try {
    await cc('setDevice', `http://127.0.0.1:${real.port}`);
    await popup.evaluate(() => chrome.runtime.sendMessage({ target: 'background', type: 'tryagain' }));
    await waitState('ready');
    const before = real.fake.tracks?.length;
    await take(800);
    await waitState('placed', 15_000);
    expect(await popup.locator('#say').innerText()).toMatch(/On track \d+ at bar \d+$/);
    if (before !== undefined) expect(real.fake.tracks.length).toBe(before + 1);
  } finally {
    await cc('setDevice', dev.base);
    await real?.stop();
  }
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
