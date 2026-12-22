// F3 e2e: real Chromium + the built extension. A local server plays known signals AND stands in for
// the crate-capture service (POST /v1/captures). Covers R2 capture and the R1 SILENT_CAPTURE rule.
import { chromium, expect, test, type BrowserContext, type Page, type Worker } from '@playwright/test';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { decodeWav, encodeWav, readHeader, sliceWav } from '../../lib/wav';
import { compare, makeSine, makeSource, peakFrequency, rms } from './signal';

const EXT = resolve(import.meta.dirname, '../../.output/chrome-mv3');
const EXT_ID = 'kgbhjcpfldnmldjocipmbjbfhdpebhef';
const HEADLESS = process.env.HEADED !== '1';
const SRC_RATE = Number(process.env.SRC_RATE ?? 44100);
const MARK_SECONDS = Number(process.env.MARK_SECONDS ?? 4);
const SRC_SECONDS = MARK_SECONDS + 10; // one long unique source: <audio loop> is not sample-continuous
const OUT = resolve(import.meta.dirname, '../../test-results/f3');
const SPA_FREQS = [330, 440, 550, 660];
// Exact-audio assertions (correlation, SNR) only hold when nothing resamples or mixes the output.
// CI (ubuntu, PulseAudio) does: those tests carry @local-only and also skip unless CI_AUDIO_EXACT=1.
const EXACT = process.env.CI_AUDIO_EXACT === '1';
const ONSET_S = 2.0; // /onset: silence, then a 440 Hz tone starting exactly here

const source = makeSource(SRC_RATE, SRC_SECONDS);
const wavs: Record<string, Buffer> = {
  '/source.wav': Buffer.from(encodeWav(source, SRC_RATE, 24)),
  '/silence.wav': Buffer.from(encodeWav([new Float32Array(SRC_RATE * 20), new Float32Array(SRC_RATE * 20)], SRC_RATE, 16)),
};
{
  const [l, rr] = makeSine(SRC_RATE, 8, 440);
  const n0 = Math.round(ONSET_S * SRC_RATE);
  l.fill(0, 0, n0);
  rr.fill(0, 0, n0);
  wavs['/onset.wav'] = Buffer.from(encodeWav([l, rr], SRC_RATE, 16));
}
{
  // 1 s silence, 1 s 440 Hz, repeated: onsets at 1, 3, 5, … s (relative offset test, one session).
  const [l, rr] = makeSine(SRC_RATE, 14, 440);
  for (let k = 0; k < 14; k += 2) {
    l.fill(0, k * SRC_RATE, (k + 1) * SRC_RATE);
    rr.fill(0, k * SRC_RATE, (k + 1) * SRC_RATE);
  }
  wavs['/bursts.wav'] = Buffer.from(encodeWav([l, rr], SRC_RATE, 16));
}
for (const f of SPA_FREQS) wavs[`/tone/${f}.wav`] = Buffer.from(encodeWav(makeSine(SRC_RATE, 30, f), SRC_RATE, 16));

interface Received {
  origin?: string;
  meta: any;
  audio: Buffer;
  filename?: string;
  audioType?: string;
}
const received: Received[] = [];
let serviceUp = true;
let server: Server;
let base = '';

const page = (src: string, extra = '') => `<!doctype html><title>crate-capture test</title>
  <audio id="a" src="${src}"></audio>
  <script>
    const a = document.getElementById('a');
    a.addEventListener('playing', () => { window.playing = true; });
    a.play().catch(e => { window.playError = String(e); });
    ${extra}
  </script>`;

// A fake SPA "next sample" button: pushState + swap the audio source, no page load.
const spaScript = `
  window.track = 0;
  document.body.insertAdjacentHTML('beforeend', '<button id="next">Next sample</button>');
  document.getElementById('next').onclick = () => {
    window.track++;
    history.pushState({}, '', '/sample/' + window.track);
    a.src = '/tone/' + ${JSON.stringify(SPA_FREQS)}[window.track] + '.wav';
    a.play();
  };`;

test.beforeAll(async () => {
  mkdirSync(OUT, { recursive: true });
  server = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/captures') {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', async () => {
        if (!serviceUp) {
          res.writeHead(503, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ error: { code: 'NOT_READY', message: 'test: down', retryable: true } }));
        }
        const form = await new Request('http://x/', {
          method: 'POST',
          headers: req.headers as Record<string, string>,
          body: Buffer.concat(chunks),
        }).formData();
        const meta = JSON.parse(String(form.get('meta')));
        const audio = form.get('audio') as File;
        received.push({
          origin: req.headers.origin,
          meta,
          audio: Buffer.from(await audio.arrayBuffer()),
          filename: audio.name,
          audioType: audio.type,
        });
        res.writeHead(202, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ capture_id: meta.capture_id, state: 'received' }));
      });
      return;
    }
    const wav = wavs[req.url!];
    if (wav) {
      res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': wav.length });
      return res.end(wav);
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    if (req.url === '/tone440') return res.end(page('/tone/440.wav'));
    // F3b: the audio plays inside a cross-site iframe (localhost vs 127.0.0.1 = an out-of-process frame),
    // like Samplette's YouTube embed.
    if (req.url === '/iframe') {
      const port = (server.address() as any).port;
      return res.end(`<!doctype html><title>crate-capture iframe test</title>
        <iframe id="f" allow="autoplay" src="http://localhost:${port}/tone440"></iframe>`);
    }
    if (req.url === '/silent') return res.end(page('/silence.wav'));
    if (req.url === '/onset') return res.end(page('/onset.wav'));
    if (req.url === '/bursts') return res.end(page('/bursts.wav'));
    if (req.url?.startsWith('/spa') || req.url?.startsWith('/sample/')) return res.end(page(`/tone/${SPA_FREQS[0]}.wav`, spaScript));
    res.end(page('/source.wav'));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});

test.afterAll(() => server?.close());
test.beforeEach(() => {
  received.length = 0;
  serviceUp = true;
});

async function launch(allowlist = true, muteAudio = false): Promise<{ ctx: BrowserContext; sw: Worker }> {
  const userDir = mkdtempSync(join(tmpdir(), 'f3-profile-'));
  const args = [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--autoplay-policy=no-user-gesture-required'];
  if (allowlist) args.push(`--allowlisted-extension-id=${EXT_ID}`);
  const ctx = await chromium.launchPersistentContext(userDir, {
    channel: 'chromium',
    headless: HEADLESS,
    // Playwright's default --mute-audio makes every capture silent (S3 trap; F3-R02 uses it on purpose).
    ignoreDefaultArgs: muteAudio ? [] : ['--mute-audio'],
    args,
    acceptDownloads: true,
    downloadsPath: join(userDir, 'Downloads'),
  });
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  expect(sw.url()).toContain(EXT_ID);
  await sw.evaluate((u) => (globalThis as any).__cc.setService(u), base);
  return { ctx, sw };
}

async function open(ctx: BrowserContext, sw: Worker, path: string): Promise<{ page: Page; tabId: number }> {
  const p = ctx.pages()[0] ?? (await ctx.newPage());
  await p.goto(`${base}${path}`);
  await p.waitForFunction(() => (window as any).playing === true || (window as any).playError, null, { timeout: 10_000 });
  expect(await p.evaluate(() => (window as any).playError)).toBeUndefined();
  const tabId = await sw.evaluate(async (url) => (await chrome.tabs.query({ url: url + '/*' }))[0]?.id, base);
  expect(tabId).toBeGreaterThan(0);
  return { page: p, tabId: tabId as number };
}

const cc = <T = any>(sw: Worker, fn: string, ...args: unknown[]): Promise<T> =>
  sw.evaluate(([f, a]) => (globalThis as any).__cc[f as string](...(a as unknown[])), [fn, args] as const);

async function waitFor<T>(fn: () => Promise<T | undefined>, ms = 10_000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Region channels of an uploaded whole-buffer WAV. */
function regionOf(r: Received) {
  const buf = decodeWav(r.audio);
  const { in_frame, out_frame } = r.meta.region;
  return { buf, sr: buf.sampleRate, ch: buf.channels.map((c) => c.subarray(in_frame, out_frame)) };
}

test('without allowlist, arming without a user gesture is refused', async () => {
  const { ctx, sw } = await launch(false);
  try {
    const { tabId } = await open(ctx, sw, '/');
    const r = await cc(sw, 'arm', tabId);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/invoked/i);
  } finally {
    await ctx.close();
  }
});

test('region length, outbox written before upload, whole buffer + meta uploaded once (#13, #14, #84)', async () => {
  test.setTimeout(90_000 + MARK_SECONDS * 2000);
  const { ctx, sw } = await launch();
  try {
    const { page: p, tabId } = await open(ctx, sw, '/');
    const arm = await cc(sw, 'arm', tabId);
    expect(arm.ok, JSON.stringify(arm)).toBe(true);
    await p.waitForTimeout(1000);
    const audible = await sw.evaluate(async (id) => (await chrome.tabs.get(id)).audible, tabId);
    // M2: durability measured at arm (persisted() + estimate()) and recorded; the branches are unit-tested.
    const persisted: any = (await sw.evaluate(async () => chrome.storage.local.get('durability'))).durability;

    serviceUp = false; // the service is down at mark out: the record must still be durable
    const srcTimeAtIn = await p.evaluate(() => (document.getElementById('a') as HTMLAudioElement).currentTime);
    expect((await cc(sw, 'mark', 'hotkey')).phase).toBe('in');
    await p.waitForTimeout(MARK_SECONDS * 1000);
    const out = await cc(sw, 'mark', 'hotkey');
    expect(out.phase, JSON.stringify(out)).toBe('out');
    expect(out.state).toBe('pending');

    const pendingRec = await waitFor(async () => {
      const recs = await cc<any[]>(sw, 'outbox');
      const r = recs.find((x) => x.capture_id === out.capture_id);
      return r && r.state === 'pending' && r.attempts >= 1 ? r : undefined;
    });
    expect(received).toHaveLength(0);

    serviceUp = true;
    await cc(sw, 'drain');
    const doneRec = (await cc<any[]>(sw, 'outbox')).find((x) => x.capture_id === out.capture_id);
    expect(doneRec.state).toBe('done');
    await cc(sw, 'drain'); // nothing left: no second POST
    expect(received).toHaveLength(1);
    const got = received[0];

    // Contract checks (capture-meta/1, spec §3.2; assumptions in plan.md)
    const m = got.meta;
    const h = readHeader(got.audio);
    expect(got.origin).toBe(`chrome-extension://${EXT_ID}`);
    expect([got.filename, got.audioType]).toEqual(['buffer.wav', 'audio/wav']);
    expect(m.schema).toBe('capture-meta/1');
    expect(m.capture_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    expect(m.audio).toEqual({
      sha256: createHash('sha256').update(got.audio).digest('hex'),
      sample_rate: out.sampleRate,
      channels: 2,
      format: 'pcm_s24le',
      frames: h.frames,
    });
    expect([h.bitDepth, h.sampleRate]).toEqual([24, out.sampleRate]);
    expect(m.region.marked_with).toBe('hotkey');
    expect(m.region.out_frame).toBe(h.frames); // the buffer ends at the out mark
    expect(m.region.out_frame - m.region.in_frame).toBe(out.frames);
    expect(m).not.toHaveProperty('samplette'); // non-Samplette tab (#84)
    expect(m.timeline).toEqual([]);
    expect(m.capture_health.dropped_quanta).toBe(0);
    expect(m.capture_health.mark_latency_ms).toBeCloseTo(out.latencyMs, 0);

    // Region length vs the SW wall clock (± 50 ms) and lossless content (correlation, SNR)
    const wavMs = (out.frames / out.sampleRate) * 1000;
    const { ch, sr } = regionOf(got);
    // Source time of the region's first frame: shifted when the in mark fell out of the ring.
    const hint = srcTimeAtIn + (out.clampedStart ? (out.swSpanMs - wavMs) / 1000 : 0);
    const L = compare(ch[0], sr, source[0], SRC_RATE, hint);
    const R = compare(ch[1], sr, source[1], SRC_RATE, hint);

    // Download WAV (popup path): byte-exact slice of the stored buffer
    const dl = await cc(sw, 'download', out.capture_id);
    expect(dl.ok, JSON.stringify(dl)).toBe(true);
    const item = await waitFor(() =>
      sw.evaluate(async (id) => {
        const [x] = await chrome.downloads.search({ id });
        return x?.state === 'complete' ? x : undefined;
      }, dl.downloadId),
    );
    const downloaded = readFileSync(item.filename);
    expect(downloaded.equals(Buffer.from(sliceWav(got.audio, m.region.in_frame, m.region.out_frame)))).toBe(true);

    const results = {
      chromium: ctx.browser()?.version(),
      arm,
      audibleWhileCaptured: audible,
      out: { ...out },
      wavMs,
      swSpanMs: out.swSpanMs,
      durationErrorMs: wavMs - out.swSpanMs,
      pendingAttempts: pendingRec.attempts,
      pendingError: pendingRec.last_error,
      L,
      R,
      meta: { ...m, timeline: m.timeline.length },
    };
    writeFileSync(join(OUT, `lossless-${MARK_SECONDS}s.json`), JSON.stringify(results, null, 2));
    console.log(JSON.stringify({ wavMs, swSpanMs: out.swSpanMs, latencyMs: out.latencyMs, persisted, timing: out.timing, L: L.correlation, R: R.correlation }));

    expect(audible).toBe(true);
    expect(typeof persisted.persisted).toBe('boolean');
    expect(persisted.quota).toBeGreaterThan(0);
    expect(persisted.durable).toBe(persisted.persisted === true || persisted.headroom >= 2 * 1024 ** 3);
    if (MARK_SECONDS < 180) {
      expect(Math.abs(wavMs - out.swSpanMs)).toBeLessThanOrEqual(50);
    } else {
      expect(out.clampedStart).toBe(true);
      expect(out.frames).toBe(180 * out.sampleRate);
    }
    for (const c of [L, R]) expect(c.rms).toBeGreaterThan(0.05); // audio present; exactness is @local-only
  } finally {
    await ctx.close();
  }
});

test('lossless PCM: correlation > 0.999 and SNR > 35 dB vs the source @local-only', async () => {
  test.skip(!EXACT, 'exact audio needs CI_AUDIO_EXACT=1 (local machine, no resampling/mixing): docs/test-local.md');
  test.setTimeout(90_000 + MARK_SECONDS * 2000);
  const { ctx, sw } = await launch();
  try {
    const { page: p, tabId } = await open(ctx, sw, '/');
    expect((await cc(sw, 'arm', tabId)).ok).toBe(true);
    await p.waitForTimeout(500);
    const srcTimeAtIn = await p.evaluate(() => (document.getElementById('a') as HTMLAudioElement).currentTime);
    expect((await cc(sw, 'mark', 'hotkey')).phase).toBe('in');
    await p.waitForTimeout(MARK_SECONDS * 1000);
    const out = await cc(sw, 'mark', 'hotkey');
    expect(out.phase).toBe('out');
    await waitFor(async () => (received.length ? true : undefined), 30_000);
    const { ch, sr } = regionOf(received[0]);
    const wavMs = (out.frames / out.sampleRate) * 1000;
    const hint = srcTimeAtIn + (out.clampedStart ? (out.swSpanMs - wavMs) / 1000 : 0);
    const L = compare(ch[0], sr, source[0], SRC_RATE, hint);
    const R = compare(ch[1], sr, source[1], SRC_RATE, hint);
    writeFileSync(join(OUT, `exact-${MARK_SECONDS}s.json`), JSON.stringify({ out, L, R }, null, 2));
    console.log(JSON.stringify({ L: [L.correlation, L.snrDb], R: [R.correlation, R.snrDb] }));
    for (const c of [L, R]) {
      expect(c.rms).toBeGreaterThan(0.05);
      expect(c.correlation).toBeGreaterThan(0.999);
      expect(c.snrDb).toBeGreaterThan(35);
    }
  } finally {
    await ctx.close();
  }
});

/**
 * Where the region starts relative to the media clock. Returns errorMs = (onset position in the region)
 * − (ONSET_S − media time at mark in). Positive = the region starts earlier than the media clock.
 */
async function onsetRun(offsetMs: number) {
  received.length = 0;
  const { ctx, sw } = await launch();
  try {
    await cc(sw, 'setMarkOffset', offsetMs);
    const { page: p, tabId } = await open(ctx, sw, '/onset');
    expect((await cc(sw, 'arm', tabId)).ok).toBe(true);
    const now = () => p.evaluate(() => (document.getElementById('a') as HTMLAudioElement).currentTime);
    await p.waitForFunction((t) => (document.getElementById('a') as HTMLAudioElement).currentTime >= t, ONSET_S - 0.6);
    const t0 = await now();
    const inR = await cc(sw, 'mark', 'hotkey');
    const t1 = await now();
    expect(inR.phase).toBe('in');
    await p.waitForTimeout(1500);
    expect((await cc(sw, 'mark', 'hotkey')).phase).toBe('out');
    await waitFor(async () => (received.length ? true : undefined));
    const { ch, sr } = regionOf(received[0]);
    let onset = -1;
    for (let i = 0; i < ch[0].length; i++)
      if (Math.abs(ch[0][i]) > 0.05) {
        onset = i;
        break;
      }
    expect(onset).toBeGreaterThan(0);
    const tIn = (t0 + t1) / 2; // media time at mark in (midpoint of the two reads)
    const expectedMs = (ONSET_S - tIn) * 1000;
    const gotMs = (onset / sr) * 1000;
    return { offsetMs, tIn, readSpreadMs: (t1 - t0) * 1000, expectedMs, gotMs, errorMs: gotMs - expectedMs, latencyMs: inR.latencyMs as number, mark_latency_ms: received[0].meta.capture_health.mark_latency_ms };
  } finally {
    await ctx.close();
  }
}

test('mark latency (M3, CI): mark_latency_ms recorded; mark_offset_ms moves the region start by exactly that much', async () => {
  // One armed session (the runner's capture delay varies between launches but not within one):
  // capture the onset at 3 s with offset 0, then the onset at 7 s with offset 200 ms.
  test.setTimeout(60_000);
  const { ctx, sw } = await launch();
  try {
    const { page: p, tabId } = await open(ctx, sw, '/bursts');
    expect((await cc(sw, 'arm', tabId)).ok).toBe(true);
    const now = () => p.evaluate(() => (document.getElementById('a') as HTMLAudioElement).currentTime);
    const until = (t: number) => p.waitForFunction((x) => (document.getElementById('a') as HTMLAudioElement).currentTime >= x, t, { timeout: 15_000 });
    const runs: any[] = [];
    for (const [onsetS, offsetMs] of [
      [3, 0],
      [7, 200],
    ]) {
      await cc(sw, 'setMarkOffset', offsetMs);
      await until(onsetS - 0.6);
      const t0 = await now();
      const inR = await cc(sw, 'mark', 'hotkey');
      const t1 = await now();
      expect(inR.phase).toBe('in');
      await until(onsetS + 0.6);
      expect((await cc(sw, 'mark', 'hotkey')).phase).toBe('out');
      await waitFor(async () => (received.length >= runs.length + 1 ? true : undefined));
      const got = received[runs.length];
      const { ch, sr } = regionOf(got);
      let onset = -1;
      for (let i = 0; i < ch[0].length; i++)
        if (Math.abs(ch[0][i]) > 0.05) {
          onset = i;
          break;
        }
      expect(onset).toBeGreaterThan(0);
      const tIn = (t0 + t1) / 2;
      runs.push({ offsetMs, latencyMs: inR.latencyMs, mark_latency_ms: got.meta.capture_health.mark_latency_ms, errorMs: (onset / sr) * 1000 - (onsetS - tIn) * 1000 });
    }
    writeFileSync(join(OUT, 'onset-relative.json'), JSON.stringify(runs, null, 2));
    console.log(JSON.stringify(runs));
    const [a, b] = runs;
    // The device part of the latency (outputLatency) can drift a few ms between marks on the runner,
    // so compare the measured shift with the applied shift, and the applied shift with the 200 ms setting.
    for (const r of runs) expect(Math.abs(r.mark_latency_ms - r.latencyMs)).toBeLessThanOrEqual(20); // meta records the out mark's value
    expect(Math.abs(b.latencyMs - a.latencyMs - 200)).toBeLessThanOrEqual(20);
    expect(Math.abs(b.errorMs - a.errorMs - (b.latencyMs - a.latencyMs))).toBeLessThanOrEqual(25);
  } finally {
    await ctx.close();
  }
});

test('mark latency (M3, absolute): region start = media time − applied latency, ± 50 ms @local-only', async () => {
  test.skip(!EXACT, 'absolute offset needs a real output device (CI_AUDIO_EXACT=1): docs/test-local.md');
  const a = await onsetRun(0);
  writeFileSync(join(OUT, 'onset-abs.json'), JSON.stringify(a, null, 2));
  // The ring is what the user hears minus the output latency; what remains is the tab-capture
  // pipeline delay (S3: 24–33 ms on the Mac), inside the ± 50 ms budget.
  expect(Math.abs(a.errorMs - a.latencyMs)).toBeLessThanOrEqual(50);
});

test('failed save is loud, keeps the in mark, and a retry succeeds; double press is ignored (M1, minor 5)', async () => {
  const { ctx, sw } = await launch();
  try {
    const { page: p, tabId } = await open(ctx, sw, '/tone440');
    expect((await cc(sw, 'arm', tabId)).ok).toBe(true);
    // Double press: two marks sent at once → in, then an out < 100 ms later is ignored.
    const [a, b] = await sw.evaluate(() => Promise.all([(globalThis as any).__cc.mark('hotkey'), (globalThis as any).__cc.mark('hotkey')]));
    expect([a.phase, b.phase]).toEqual(['in', 'ignored']);
    await p.waitForTimeout(1500);
    await cc(sw, 'failNextPut');
    const failed = await cc(sw, 'mark', 'hotkey');
    expect(failed.phase).toBe('failed');
    expect(failed.code).toBe('STORAGE_QUOTA');
    expect(await sw.evaluate(() => chrome.action.getBadgeText({}))).toBe('ERR');
    const alert: any = await sw.evaluate(async () => (await chrome.storage.local.get('lastAlert')).lastAlert);
    expect(alert.code).toBe('STORAGE_QUOTA');
    expect((await cc(sw, 'status')).inMark).toBeTruthy(); // not consumed
    await p.waitForTimeout(500);
    const retry = await cc(sw, 'mark', 'hotkey');
    expect(retry.phase).toBe('out');
    expect(retry.seconds).toBeGreaterThan(1.8); // still from the original in mark
    await waitFor(async () => (received.length ? true : undefined));
    expect(received).toHaveLength(1);
    expect(await sw.evaluate(async () => (await chrome.storage.local.get('lastAlert')).lastAlert)).toBeUndefined();
  } finally {
    await ctx.close();
  }
});

test('capture stream ends → red alert CAPTURE_STREAM_ENDED and disarmed (M4)', async () => {
  const { ctx, sw } = await launch(true, true); // --mute-audio: needs no audible sound
  try {
    const { tabId } = await open(ctx, sw, '/tone440');
    expect((await cc(sw, 'arm', tabId)).ok).toBe(true);
    // R1 badge race (CI once read "?" here): a slow desktop notification must not delay the red badge.
    await cc(sw, 'slowNotify', 3000);
    await cc(sw, 'endTrack');
    const alert: any = await waitFor(() => sw.evaluate(async () => (await chrome.storage.local.get('lastAlert')).lastAlert), 8000);
    expect(alert.code).toBe('CAPTURE_STREAM_ENDED');
    const t0 = Date.now();
    await waitFor(async () => ((await sw.evaluate(() => chrome.action.getBadgeText({}))) === 'ERR' ? true : undefined), 3000);
    expect(Date.now() - t0).toBeLessThan(1000); // not after the 3 s notification
    // ...and it stays red: no lower state ('?', ON, REC) replaces it while the condition holds.
    for (let i = 0; i < 20; i++) {
      await cc(sw, 'renderBadge');
      expect(await sw.evaluate(() => chrome.action.getBadgeText({}))).toBe('ERR');
      await new Promise((r) => setTimeout(r, 100));
    }
    expect((await cc(sw, 'status')).armed).toBe(false);
  } finally {
    await ctx.close();
  }
});

test('hotkey alone arms + marks in; 440 Hz peak ± 1 Hz; out with no in = last 30 s (#12, #13)', async () => {
  const { ctx, sw } = await launch();
  try {
    const { page: p, tabId } = await open(ctx, sw, '/tone440');
    const inR = await cc(sw, 'hotkey', tabId); // unarmed: arms this tab and marks in
    expect(inR.phase, JSON.stringify(inR)).toBe('in');
    await p.waitForTimeout(3000);
    const out = await cc(sw, 'hotkey', tabId);
    expect(out.phase).toBe('out');
    await waitFor(async () => (received.length >= 1 ? true : undefined));
    const { ch, sr } = regionOf(received[0]);
    const f = peakFrequency(ch[0], sr);
    const f2 = peakFrequency(ch[1], sr);

    // Out with no in: Save last 30 s (the ring holds ~4 s here, so it takes all of it)
    await p.waitForTimeout(500);
    const l30 = await cc(sw, 'last30');
    expect(l30.phase).toBe('out');
    await waitFor(async () => (received.length >= 2 ? true : undefined));
    const m2 = received[1].meta;
    const res = { f, f2, regionSeconds: out.seconds, last30: { seconds: l30.seconds, marked_with: m2.region.marked_with, region: m2.region, frames: m2.audio.frames } };
    writeFileSync(join(OUT, 'tone440.json'), JSON.stringify(res, null, 2));
    console.log(JSON.stringify(res));
    expect(Math.abs(f - 440)).toBeLessThanOrEqual(1);
    expect(Math.abs(f2 - 440)).toBeLessThanOrEqual(1);
    expect(m2.region.marked_with).toBe('last30');
    expect(m2.region.in_frame).toBe(0);
    expect(m2.region.out_frame).toBe(m2.audio.frames);
    expect(l30.seconds).toBeGreaterThan(3);
    expect(l30.seconds).toBeLessThanOrEqual(30);
  } finally {
    await ctx.close();
  }
});

test('capture survives 3 SPA next-sample clicks; timeline frames line up with the audio (#14)', async () => {
  const { ctx, sw } = await launch();
  try {
    const { page: p, tabId } = await open(ctx, sw, '/spa');
    const trackMsg = (i: number) => ({
      type: 'timeline',
      event: { kind: 'track', youtube_id: `yt${i}`, title: `Tone ${SPA_FREQS[i]}`, artist: 'Test' },
      samplette: {
        page_url: `${base}/sample/${i}`,
        title: `Tone ${SPA_FREQS[i]}`,
        artist: 'Test',
        year: 2026,
        youtube_id: `yt${i}`,
        key: null,
        tempo: null,
        scraper_version: 1,
        warnings: ['test'],
      },
    });
    await cc(sw, 'timeline', tabId, trackMsg(0)); // reported before arming: stamped at frame 0 on arm
    expect((await cc(sw, 'arm', tabId)).ok).toBe(true);
    await p.waitForTimeout(500);
    expect((await cc(sw, 'mark', 'hotkey')).phase).toBe('in');
    await p.waitForTimeout(1500);
    for (let i = 1; i <= 3; i++) {
      await p.click('#next');
      await cc(sw, 'timeline', tabId, trackMsg(i));
      await p.waitForTimeout(1500);
    }
    expect(p.url()).toBe(`${base}/sample/3`);
    const out = await cc(sw, 'mark', 'hotkey');
    expect(out.phase).toBe('out');
    await waitFor(async () => (received.length ? true : undefined));
    const got = received[0];
    const m = got.meta;
    const buf = decodeWav(got.audio);
    const sr = buf.sampleRate;
    expect(m.timeline.map((e: any) => e.youtube_id)).toEqual(['yt0', 'yt1', 'yt2', 'yt3']);
    expect(m.timeline[0].frame).toBe(0);
    expect(m.samplette.youtube_id).toBe('yt3'); // the latest page metadata
    // Each track's span (from its event + 0.4 s to the next event − 0.1 s) is that track's tone.
    // Timeline frames are absolute since arming; the buffer starts at capture_health.buffer_start_frame.
    const b0 = m.capture_health.buffer_start_frame;
    const spans = m.timeline.map((e: any, i: number) => {
      const from = Math.max(0, e.frame - b0) + Math.round((i === 0 ? 0.6 : 0.4) * sr);
      const to = (m.timeline[i + 1] ? m.timeline[i + 1].frame - b0 : m.audio.frames) - Math.round(0.1 * sr);
      return { i, from, to, f: peakFrequency(buf.channels[0], sr, from, to - from), rms: rms(buf.channels[0], from, to) };
    });
    writeFileSync(join(OUT, 'spa.json'), JSON.stringify({ timeline: m.timeline, spans, region: m.region }, null, 2));
    console.log(JSON.stringify(spans));
    spans.forEach((s: any) => {
      expect(s.rms, `track ${s.i} audible`).toBeGreaterThan(0.1);
      expect(Math.abs(s.f - SPA_FREQS[s.i]), `track ${s.i} is ${SPA_FREQS[s.i]} Hz`).toBeLessThanOrEqual(2);
    });
  } finally {
    await ctx.close();
  }
});

/** Shared R1 assertions: red locally, uploaded once WITH the silent flags (service goes red, no analysis). */
// ---- F3b: silent capture on samplette.io (R1: a dead input must be red BEFORE the user marks) ----

async function badgeAndAlerts(sw: Worker) {
  return sw.evaluate(async () => ({
    badge: await chrome.action.getBadgeText({}),
    alerts: Object.keys(((await chrome.storage.local.get('alerts')).alerts as Record<string, unknown>) ?? {}),
  }));
}

test('F3b: audio inside a cross-site iframe (Samplette YouTube embed) is captured, not silent', async () => {
  const { ctx, sw } = await launch();
  try {
    const p = ctx.pages()[0] ?? (await ctx.newPage());
    await p.goto(`${base}/iframe`);
    const fr = await waitFor(async () => p.frames().find((f) => f.url().includes('localhost')));
    await fr.waitForFunction(() => (window as any).playing === true || (window as any).playError, null, { timeout: 10_000 });
    const tabId = (await sw.evaluate(async (url) => (await chrome.tabs.query({ url: url + '/*' }))[0]?.id, base)) as number;
    const arm = await cc(sw, 'arm', tabId);
    expect(arm.ok, JSON.stringify(arm)).toBe(true);
    expect((await cc(sw, 'mark', 'hotkey')).phase).toBe('in');
    await p.waitForTimeout(1500);
    const out = await cc(sw, 'mark', 'hotkey');
    expect(out.alert).toBeUndefined();
    expect(out.peak).toBeGreaterThan(0.1);
    expect(out.emptyQuanta).toBe(0);
    await cc(sw, 'drain');
    expect(received[0].meta.capture_health.input).toMatchObject({ no_input: false, empty_quanta: 0, track_ready_state: 'live', track_muted: false });
    expect(received[0].meta.capture_health.input.sound_s).toBeGreaterThan(1);
  } finally {
    await ctx.close();
  }
});

test('F3b: armed tab plays but the capture input is silent → red CAPTURE_NO_INPUT before any mark; cleared when audio returns', async () => {
  const { ctx, sw } = await launch();
  try {
    const { tabId } = await open(ctx, sw, '/tone440');
    expect((await cc(sw, 'arm', tabId)).ok).toBe(true);
    const st0 = await cc(sw, 'status');
    expect(st0.input).toMatchObject({ no_input: false });
    expect(st0.tab.label).toMatch(/"crate-capture test" \(127\.0\.0\.1:\d+\)/); // review B1: the armed tab is named
    // Recording is visible: badge REC while the in mark is open.
    expect((await cc(sw, 'mark', 'hotkey')).phase).toBe('in');
    await waitFor(async () => ((await badgeAndAlerts(sw)).badge === 'REC' ? true : undefined), 3000);
    const popup = await ctx.newPage();
    await popup.goto(`chrome-extension://${EXT_ID}/popup.html`);
    await expect(popup.locator('#status')).toContainText(/● Recording: "crate-capture test" \(127\.0\.0\.1:\d+\)/);
    await popup.close();
    await cc(sw, 'testInput', 'silent'); // the tab still plays (audible), the input gets exact zeros
    const t0 = Date.now();
    await waitFor(async () => {
      const a = await badgeAndAlerts(sw);
      return a.alerts.includes('CAPTURE_NO_INPUT') && a.badge === 'ERR' ? a : undefined; // errors beat REC
    }, 8000);
    const ms = Date.now() - t0;
    expect(ms).toBeLessThan(5000); // 3 s rule + 0.5 s poll + messaging
    // Race (review S2): Chrome's audible flag and the 'lastAlert' mirror (newest condition of ANY code) can lag
    // the first report; the offscreen re-reports every 2 s and raise() updates the message. Read the
    // CAPTURE_NO_INPUT condition itself and wait for the precise message.
    const pop: any = await waitFor(async () => {
      const a: any = await sw.evaluate(async () => ((await chrome.storage.local.get('alerts')).alerts as any)?.CAPTURE_NO_INPUT);
      return /"crate-capture test" \(127\.0\.0\.1:\d+\) is playing/.test(a?.message ?? '') ? a : undefined;
    }, 6000);
    const ih: any = await sw.evaluate(async () => (await chrome.storage.local.get('inputHealth')).inputHealth);
    expect(ih).toMatchObject({ tabId, no_input: true, reason: 'SILENT', audible: { armedTab: true } });
    await cc(sw, 'testInput', 'restore');
    await waitFor(async () => ((await badgeAndAlerts(sw)).alerts.includes('CAPTURE_NO_INPUT') ? undefined : true), 5000);
    writeFileSync(join(OUT, 'f3b-no-input.json'), JSON.stringify({ msToRed: ms, inputHealth: ih, alert: pop }, null, 2));
  } finally {
    await ctx.close();
  }
});

test('F3b: worklet input loses its channels for 3 s → CAPTURE_NO_INPUT (EMPTY_INPUT); recovery clears it', async () => {
  const { ctx, sw } = await launch();
  try {
    const { page: p, tabId } = await open(ctx, sw, '/tone440');
    expect((await cc(sw, 'arm', tabId)).ok).toBe(true);
    await cc(sw, 'testInput', 'empty');
    const t0 = Date.now();
    await p.waitForTimeout(1500);
    expect((await badgeAndAlerts(sw)).alerts).not.toContain('CAPTURE_NO_INPUT'); // review B2: not on a short gap
    await waitFor(async () => ((await badgeAndAlerts(sw)).alerts.includes('CAPTURE_NO_INPUT') ? true : undefined), 5000);
    expect(Date.now() - t0).toBeLessThan(5000);
    await waitFor(async () => ((await badgeAndAlerts(sw)).badge === 'ERR' ? true : undefined), 2000);
    const ih: any = await sw.evaluate(async () => (await chrome.storage.local.get('inputHealth')).inputHealth);
    expect(ih.reason).toBe('EMPTY_INPUT');
    expect(ih.empty_quanta_since_start).toBeGreaterThan(0);
    // Real recovery clears it (not latched), and a capture with audio afterwards is clean.
    await cc(sw, 'testInput', 'restore');
    await waitFor(async () => {
      const a = await badgeAndAlerts(sw);
      return !a.alerts.includes('CAPTURE_NO_INPUT') && a.badge !== 'ERR' ? true : undefined;
    }, 5000);
    expect((await cc(sw, 'mark', 'hotkey')).phase).toBe('in');
    await p.waitForTimeout(1000);
    const out = await cc(sw, 'mark', 'hotkey');
    expect(out.peak).toBeGreaterThan(0.1);
    await cc(sw, 'drain');
    expect(received[0].meta.capture_health.input).toMatchObject({ no_input: false, reason: null });
  } finally {
    await ctx.close();
  }
});

test('F3b: wrong tab armed (silent tab armed, music in another tab) → CAPTURE_NO_INPUT; nothing playing anywhere → no alert', async () => {
  const { ctx, sw } = await launch();
  try {
    const { page: quiet, tabId } = await open(ctx, sw, '/silent');
    expect((await cc(sw, 'arm', tabId)).ok).toBe(true);
    await quiet.waitForTimeout(4500); // silent > 3 s, but nothing in Chrome is audible: a paused sample is fine
    expect((await badgeAndAlerts(sw)).alerts).not.toContain('CAPTURE_NO_INPUT');
    expect((await cc(sw, 'status')).input).toMatchObject({ no_input: true, reason: 'SILENT' });
    const music = await ctx.newPage();
    await music.goto(`${base}/tone440`);
    await quiet.bringToFront();
    await waitFor(async () => ((await badgeAndAlerts(sw)).alerts.includes('CAPTURE_NO_INPUT') ? true : undefined), 8000);
    const pop: any = await waitFor(async () => {
      const a: any = await sw.evaluate(async () => ((await chrome.storage.local.get('alerts')).alerts as any)?.CAPTURE_NO_INPUT);
      return /Sound is playing in "crate-capture test" \(127\.0\.0\.1:\d+\)/.test(a?.message ?? '') ? a : undefined;
    }, 6000);
    expect(pop.message).toMatch(/the armed tab "crate-capture test"/);
    // Re-arming the tab that plays clears it.
    const musicTab = (await sw.evaluate(async (u) => (await chrome.tabs.query({ url: u + '/tone440' }))[0]?.id, base)) as number;
    expect((await cc(sw, 'arm', musicTab)).ok).toBe(true);
    expect((await badgeAndAlerts(sw)).alerts).not.toContain('CAPTURE_NO_INPUT');
  } finally {
    await ctx.close();
  }
});

test('F3b: ⌃⇧S on a tab that cannot be captured → red CAPTURE_FAILED, the armed tab stays armed', async () => {
  const { ctx, sw } = await launch();
  try {
    const { page: p, tabId } = await open(ctx, sw, '/tone440');
    expect((await cc(sw, 'arm', tabId)).ok).toBe(true);
    const other = await ctx.newPage();
    await other.goto('chrome://version');
    const otherId = (await sw.evaluate(async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id)) as number;
    expect(otherId).not.toBe(tabId);
    // Real Chrome refuses chrome:// pages (and any tab the extension was not invoked on); the allowlist used
    // by these tests does not, so the refusal is injected with Chrome's own message.
    await cc(sw, 'failNextArm', 'Extension has not been invoked for the current page (see activeTab permission). Chrome pages cannot be captured.');
    const r = await cc(sw, 'hotkey', otherId);
    expect(r.ok).toBe(false);
    const st = await cc(sw, 'status');
    expect([st.armed, st.tabId]).toEqual([true, tabId]);
    const a = await waitFor(async () => {
      const x = await badgeAndAlerts(sw);
      return x.alerts.includes('CAPTURE_FAILED') && x.badge === 'ERR' ? x : undefined;
    }, 3000);
    expect(a.badge).toBe('ERR');
    const failed: any = await sw.evaluate(async () => ((await chrome.storage.local.get('alerts')).alerts as any)?.CAPTURE_FAILED);
    expect(failed.message).toMatch(/"crate-capture test" \(127\.0\.0\.1:\d+\) is still armed/);
    // The original tab still captures.
    await p.bringToFront();
    expect((await cc(sw, 'mark', 'hotkey')).phase).toBe('in');
    await p.waitForTimeout(1000);
    const out = await cc(sw, 'mark', 'hotkey');
    expect(out.phase).toBe('out');
    expect(out.peak).toBeGreaterThan(0.1);
  } finally {
    await ctx.close();
  }
});

async function expectSilent(sw: Worker, out: any, muted: boolean) {
  await cc(sw, 'drain');
  const badge = await sw.evaluate(() => chrome.action.getBadgeText({}));
  const last: any = await sw.evaluate(async () => (await chrome.storage.local.get('lastCapture')).lastCapture);
  expect(out.alert?.code, JSON.stringify(out)).toBe('SILENT_CAPTURE');
  expect(out.tabMuted).toBe(muted);
  expect(badge).toBe('SIL');
  expect(last.alert.code).toBe('SILENT_CAPTURE');
  expect(received).toHaveLength(1);
  const h = received[0].meta.capture_health;
  expect(h.peak).toBe(0);
  expect(h.tab_muted).toBe(muted);
  return { badge, health: h };
}

test('muted tab is still recorded: NOT silent, uploaded normally, tab_muted recorded (peak-only rule)', async () => {
  const { ctx, sw } = await launch();
  try {
    const { page: p, tabId } = await open(ctx, sw, '/tone440');
    expect((await cc(sw, 'arm', tabId)).ok).toBe(true);
    await cc(sw, 'setMuted', tabId, true);
    await waitFor(async () => ((await cc(sw, 'status')).tabMuted ? true : undefined));
    expect((await cc(sw, 'mark', 'hotkey')).phase).toBe('in');
    await p.waitForTimeout(1500);
    const out = await cc(sw, 'mark', 'hotkey');
    await cc(sw, 'drain');
    const badge = await sw.evaluate(() => chrome.action.getBadgeText({}));
    writeFileSync(join(OUT, 'muted.json'), JSON.stringify({ out, badge }, null, 2));
    expect(out.peak).toBeGreaterThan(0.1); // tab mute does not silence tab capture (F3 bench)
    expect(out.tabMuted).toBe(true);
    expect(out.alert).toBeUndefined();
    expect(badge).not.toBe('SIL');
    expect(received).toHaveLength(1);
    expect(received[0].meta.capture_health.tab_muted).toBe(true);
    const { ch, sr } = regionOf(received[0]);
    expect(Math.abs(peakFrequency(ch[0], sr) - 440)).toBeLessThanOrEqual(1);
  } finally {
    await ctx.close();
  }
});

test('digital silence (peak 0, tab not muted) → SILENT_CAPTURE (R1, F3-E33)', async () => {
  const { ctx, sw } = await launch();
  try {
    const { page: p, tabId } = await open(ctx, sw, '/silent');
    expect((await cc(sw, 'arm', tabId)).ok).toBe(true);
    expect((await cc(sw, 'mark', 'hotkey')).phase).toBe('in');
    await p.waitForTimeout(1500);
    const out = await cc(sw, 'mark', 'hotkey');
    expect(out.peak).toBe(0);
    const r = await expectSilent(sw, out, false);
    expect(r.health.input).toMatchObject({ empty_quanta: 0, sound_s: 0, track_ready_state: 'live' });
    writeFileSync(join(OUT, 'silent.json'), JSON.stringify({ out, ...r }, null, 2));
  } finally {
    await ctx.close();
  }
});

test('browser-wide --mute-audio: SILENT_CAPTURE iff the region peak is 0 (peak-only rule)', async () => {
  // Locally --mute-audio gives peak 0 (S3 trap); on CI under PulseAudio it does not (peak 0.5).
  // Either way the alert must follow the peak, and the capture is uploaded once.
  const { ctx, sw } = await launch(true, true);
  try {
    const { page: p, tabId } = await open(ctx, sw, '/tone440');
    expect((await cc(sw, 'arm', tabId)).ok).toBe(true);
    expect((await cc(sw, 'mark', 'hotkey')).phase).toBe('in');
    await p.waitForTimeout(1500);
    const out = await cc(sw, 'mark', 'hotkey');
    await cc(sw, 'drain');
    expect(out.alert?.code === 'SILENT_CAPTURE').toBe(out.peak === 0);
    expect(received).toHaveLength(1);
    expect(received[0].meta.capture_health.peak).toBe(out.peak);
  } finally {
    await ctx.close();
  }
});

test('F3b follow-up: extension restart ends the session silently: no stale red (stream ended, last silent capture) @muted', async () => {
  const { ctx, sw } = await launch(true, true); // --mute-audio: no sound
  try {
    const { page: p, tabId } = await open(ctx, sw, '/tone440');
    expect((await cc(sw, 'arm', tabId)).ok).toBe(true);
    await cc(sw, 'endTrack'); // what a reload does to the capture
    await waitFor(async () => ((await badgeAndAlerts(sw)).alerts.includes('CAPTURE_STREAM_ENDED') ? true : undefined), 8000);
    const msg: any = await sw.evaluate(async () => ((await chrome.storage.local.get('alerts')).alerts as any).CAPTURE_STREAM_ENDED.message);
    expect(msg).not.toMatch(/⌥⇧S/); // the bound shortcut (or "set one"), never a hardcoded key
    const bound = await sw.evaluate(async () => (await chrome.commands.getAll()).find((c) => c.name === 'mark')?.shortcut ?? '');
    if (bound) expect(msg).toContain(`Re-arm with ${bound}.`);
    else expect(msg).toMatch(/none set/);
    // Yesterday's silent capture, as the user had it.
    const at = Date.now() - 21 * 3600_000;
    await sw.evaluate(
      (t) => chrome.storage.local.set({ lastCapture: { capture_id: 'x', state: 'done', seconds: 3, peak: 0, marked_with: 'hotkey', at: t, alert: { code: 'SILENT_CAPTURE', message: 'silence' } } }),
      at,
    );
    // Extension restart: the offscreen document is gone and the worker starts fresh.
    await sw.evaluate(() => chrome.offscreen.closeDocument());
    const cdp = await ctx.newCDPSession(p);
    await cdp.send('ServiceWorker.enable');
    await cdp.send('ServiceWorker.stopAllWorkers');
    const popup = await ctx.newPage();
    const woke = ctx.waitForEvent('serviceworker', { timeout: 10_000 }).catch(() => undefined);
    await popup.goto(`chrome-extension://${EXT_ID}/popup.html`);
    const sw2 = (await woke) ?? ctx.serviceWorkers()[0];
    const st = await waitFor(async () => {
      const a = await badgeAndAlerts(sw2).catch(() => undefined);
      return a && !a.alerts.includes('CAPTURE_STREAM_ENDED') && a.badge !== 'ERR' && a.badge !== 'SIL' ? a : undefined;
    }, 10_000);
    expect(st.alerts).toEqual([]);
    const hist = (await sw2.evaluate(async () => (await chrome.storage.local.get('alertHistory')).alertHistory)) as any[];
    expect(hist[0]).toMatchObject({ code: 'CAPTURE_STREAM_ENDED' });
    const last: any = await sw2.evaluate(async () => (await chrome.storage.local.get('lastCapture')).lastCapture);
    expect(last.alertStale).toBe(true);
    // The popup: no red box, the past problems are grey history with their time.
    await popup.reload();
    await expect(popup.locator('#status')).toContainText('Not armed');
    await expect(popup.locator('.bad')).toHaveCount(0);
    await expect(popup.locator('#last')).toContainText(/yesterday: silent|: silent/);
    await expect(popup.locator('#history')).toContainText('capture stopped');
  } finally {
    await ctx.close();
  }
});

test('service worker killed while armed with an in mark: state survives in the offscreen doc (F3-U45)', async () => {
  const { ctx, sw } = await launch();
  try {
    const { page: p, tabId } = await open(ctx, sw, '/tone440');
    expect((await cc(sw, 'arm', tabId)).ok).toBe(true);
    expect((await cc(sw, 'mark', 'hotkey')).phase).toBe('in');
    await sw.evaluate(() => ((globalThis as any).__marker = 'before-kill'));
    const cdp = await ctx.newCDPSession(p);
    await cdp.send('ServiceWorker.enable');
    await cdp.send('ServiceWorker.stopAllWorkers');
    // Wake the worker the way the popup does (a runtime message from an extension page).
    const popup = await ctx.newPage();
    const woke = ctx.waitForEvent('serviceworker', { timeout: 10_000 }).catch(() => undefined);
    await popup.goto(`chrome-extension://${EXT_ID}/popup.html`);
    const sw2 = (await woke) ?? ctx.serviceWorkers()[0];
    const st = await waitFor(() => sw2.evaluate(() => (globalThis as any).__cc?.status()));
    expect(await sw2.evaluate(() => (globalThis as any).__marker)).toBeUndefined(); // really a fresh worker
    expect(st.armed).toBe(true);
    expect(st.inMark).toBeTruthy();
    await popup.close();
    await p.waitForTimeout(1000);
    const out = await cc(sw2, 'mark', 'hotkey'); // still the out of the original in mark
    expect(out.phase).toBe('out');
    expect(out.seconds).toBeGreaterThan(1);
    await waitFor(async () => (received.length ? true : undefined));
    expect(received).toHaveLength(1);
  } finally {
    await ctx.close();
  }
});

test('mark while the ring worklet is stalled → red CAPTURE_STALLED, in mark kept; re-arm → marking works', async () => {
  const { ctx, sw } = await launch();
  try {
    const { page: p, tabId } = await open(ctx, sw, '/tone440');
    expect((await cc(sw, 'arm', tabId)).ok).toBe(true);
    expect((await cc(sw, 'mark', 'hotkey')).phase).toBe('in');
    await cc(sw, 'stallRing');
    const r = await cc(sw, 'mark', 'hotkey'); // times out after 1 s instead of hanging
    expect(r).toMatchObject({ ok: false, phase: 'failed', code: 'CAPTURE_STALLED' });
    expect(await sw.evaluate(() => chrome.action.getBadgeText({}))).toBe('ERR');
    const alert: any = await sw.evaluate(async () => (await chrome.storage.local.get('lastAlert')).lastAlert);
    expect(['CAPTURE_STALLED', 'CAPTURE_STREAM_ENDED']).toContain(alert.code); // the watchdog may disarm right after
    // Re-arm: marks work again without reloading the extension.
    expect((await cc(sw, 'arm', tabId)).ok).toBe(true);
    expect((await cc(sw, 'mark', 'hotkey')).phase).toBe('in');
    await p.waitForTimeout(1000);
    expect((await cc(sw, 'mark', 'hotkey')).phase).toBe('out');
    await waitFor(async () => (received.length ? true : undefined));
    expect(received).toHaveLength(1);
  } finally {
    await ctx.close();
  }
});

test('service down for 3 upload attempts → red SERVICE_UNREACHABLE; cleared on the next success (assurance M2)', async () => {
  const { ctx, sw } = await launch();
  try {
    const { page: p, tabId } = await open(ctx, sw, '/tone440');
    expect((await cc(sw, 'arm', tabId)).ok).toBe(true);
    serviceUp = false;
    expect((await cc(sw, 'mark', 'hotkey')).phase).toBe('in');
    await p.waitForTimeout(1000);
    expect((await cc(sw, 'mark', 'hotkey')).phase).toBe('out'); // upload attempt 1 (drain after capture)
    const alertCode = () => sw.evaluate(async () => ((await chrome.storage.local.get('lastAlert')).lastAlert as any)?.code);
    const failures = () => sw.evaluate(async () => ((await chrome.storage.local.get('uploadHealth')).uploadHealth as any)?.failures ?? 0);
    await waitFor(async () => ((await failures()) === 1 ? true : undefined)); // the post-capture drain finished
    expect(await alertCode()).toBeUndefined();
    await cc(sw, 'drain'); // attempt 2
    expect(await alertCode()).toBeUndefined();
    await cc(sw, 'drain'); // attempt 3
    expect(await alertCode()).toBe('SERVICE_UNREACHABLE');
    expect(await sw.evaluate(() => chrome.action.getBadgeText({}))).toBe('ERR');
    serviceUp = true;
    await cc(sw, 'drain');
    expect(received).toHaveLength(1);
    expect(await alertCode()).toBeUndefined();
    expect(await sw.evaluate(() => chrome.action.getBadgeText({}))).toBe('ON');
  } finally {
    await ctx.close();
  }
});
