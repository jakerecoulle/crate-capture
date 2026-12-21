// F10 integration test (assurance): real Chromium + the built extension (F3 + F10 on merged main).
// samplette.io is MAPPED to the local fixture server with --host-resolver-rules; every other host resolves to
// nothing (~NOTFOUND), so no real samplette.io or YouTube traffic is possible. Fixtures are synthetic.
import { chromium, expect, test, type BrowserContext, type Page, type Worker } from '@playwright/test';
import Ajv2020 from 'ajv/dist/2020.js';
import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { decodeWav, encodeWav } from '../../lib/wav';
import { makeSine, peakFrequency } from './signal';

const EXT = resolve(import.meta.dirname, '../../.output/chrome-mv3');
const EXT_ID = 'kgbhjcpfldnmldjocipmbjbfhdpebhef';
const OUT = resolve(import.meta.dirname, '../../test-results/f10it');
const SCHEMAS = resolve(import.meta.dirname, '../../../contracts/schemas');
const FREQS = [330, 440, 550, 660, 770, 880];
const SR = 44100;
const TRACKS = FREQS.map((f, i) => ({ id: `aB3dE5gH7j${i}`, title: `Track ${i} ${f}Hz`, artist: `Artist ${i}`, freq: f }));
const TOPOLOGY = JSON.stringify(TRACKS);

const ajv = new Ajv2020({ allErrors: true, strict: false });
ajv.addSchema(JSON.parse(readFileSync(join(SCHEMAS, 'common.v1.json'), 'utf8')));
const validateMeta = ajv.compile(JSON.parse(readFileSync(join(SCHEMAS, 'capture-meta.v1.json'), 'utf8')));

const wavs: Record<string, Buffer> = {};
for (const f of FREQS) wavs[`/tone/${f}.wav`] = Buffer.from(encodeWav(makeSine(SR, 40, f), SR, 16));

const player = (i: number, iframe = true) => `
<section class="sample-player" data-testid="sample-player">
  ${iframe ? `<iframe class="yt-embed" src="https://www.youtube.com/watch?v=VIDEO_ID].id}?autoplay=1&start=10"></iframe>` : ''}
  <div class="sample-info"><h2 class="sample-title">${TRACKS[i].title}</h2><p class="sample-artist">${TRACKS[i].artist}</p>
  <ul><li class="sample-year">1972</li></ul></div>
  <button id="next">Next</button>
</section>`;

const SCRIPT = `
const TRACKS = ${TOPOLOGY}; let cur = 0; window.swaps = [];
const a = document.getElementById('a');
a.addEventListener('playing', () => { window.playing = true; });
a.play().catch(e => { window.playError = String(e); });
function setAudio(i) { a.src = '/tone/' + TRACKS[i].freq + '.wav'; a.play(); window.swaps.push({ i, t: Date.now() }); }
function setTitle(i) { document.querySelector('.sample-title').textContent = TRACKS[i].title; document.querySelector('.sample-artist').textContent = TRACKS[i].artist; }
function setSrc(i) { const f = document.querySelector('iframe.yt-embed'); if (f) f.src = 'https://www.youtube.com/watch?v=VIDEO_ID' + TRACKS[i].id + '?autoplay=1&start=10'; }
// mode: swap (all at once) | idfirst (iframe, then title after lag) | titlefirst | load (loadVideoById: same iframe src)
window.go = (i, mode = 'swap', lag = 300) => {
  cur = i; history.pushState({}, '', '/sample/' + i);
  if (mode === 'swap') { setSrc(i); setTitle(i); setAudio(i); }
  else if (mode === 'idfirst') { setSrc(i); setAudio(i); setTimeout(() => setTitle(i), lag); }
  else if (mode === 'titlefirst') { setTitle(i); setAudio(i); setTimeout(() => setSrc(i), lag); }
  else if (mode === 'load') { setTitle(i); setAudio(i); }
};
window.leaveToSearch = () => { history.pushState({}, '', '/search'); document.querySelector('main').innerHTML = '<h1>Search results</h1>'; };
const nb = document.getElementById('next'); if (nb) nb.onclick = () => window.go((cur + 1) % TRACKS.length);
`;

function samplettePage(path: string): string {
  const aside = `<aside class="history"><h3>Recently played</h3><a href="https://www.youtube.com/watch?v=VIDEO_ID">old one</a>
    <span class="sample-title">Old Sidebar Title</span></aside>`;
  const head = `<!doctype html><title>Samplette fixture</title><audio id="a" src="/tone/${FREQS[0]}.wav"></audio>`;
  if (path.startsWith('/noplayer')) return `${head}<main><h1>Search results</h1></main><script>${SCRIPT}</script>`;
  if (path.startsWith('/loading'))
    return `${head}<main><div id="slot"></div>${aside}</main><script>${SCRIPT}
      setTimeout(() => { document.getElementById('slot').innerHTML = ${JSON.stringify(player(0))}; document.getElementById('next').onclick = () => window.go((cur + 1) % TRACKS.length); }, 600);</script>`;
  if (path.startsWith('/framed')) return `${head}<main>${player(0)}${aside}<iframe id="inner" src="/inner"></iframe></main><script>${SCRIPT}</script>`;
  if (path.startsWith('/inner')) return `${head}<main>${player(3)}</main><script>${SCRIPT}</script>`;
  return `${head}<main>${player(0)}${aside}</main><script>${SCRIPT}</script>`;
}

interface Received { meta: any; audio: Buffer }
const received: Received[] = [];
const hostsSeen = new Set<string>();
let server: Server;
let port = 0;
let base = '';

test.beforeAll(async () => {
  mkdirSync(OUT, { recursive: true });
  server = createServer((req, res) => {
    const host = (req.headers.host ?? '').split(':')[0];
    hostsSeen.add(host);
    if (req.method === 'POST' && req.url === '/v1/captures') {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', async () => {
        const form = await new Request('http://x/', { method: 'POST', headers: req.headers as Record<string, string>, body: Buffer.concat(chunks) }).formData();
        received.push({ meta: JSON.parse(String(form.get('meta'))), audio: Buffer.from(await (form.get('audio') as File).arrayBuffer()) });
        res.writeHead(202, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ state: 'received' }));
      });
      return;
    }
    const wav = wavs[req.url!];
    if (wav) {
      res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': wav.length });
      return res.end(wav);
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    if (req.url?.startsWith('/wrap')) {
      const src = new URL(req.url, 'http://x').searchParams.get('src')!;
      return res.end(`<!doctype html><audio id="a" src="/tone/330.wav"></audio><iframe src="${src}"></iframe><script>${SCRIPT}</script>`);
    }
    // Same page markup on every host. The extension must only act on samplette hosts.
    res.end(samplettePage(req.url ?? '/'));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as any).port;
  base = `http://127.0.0.1:${port}`;
});
test.afterAll(() => server?.close());
test.beforeEach(() => {
  received.length = 0;
});

const u = (host: string, path = '/') => `http://${host}:${port}${path}`;

async function launch(): Promise<{ ctx: BrowserContext; sw: Worker }> {
  const userDir = mkdtempSync(join(tmpdir(), 'f10-profile-'));
  const mapped = ['samplette.io', 'www.samplette.io', 'notsamplette.io', 'samplette.io.evil.test', 'evil-top.test'].map((h) => `MAP ${h} 127.0.0.1`).join(',');
  const ctx = await chromium.launchPersistentContext(userDir, {
    channel: 'chromium',
    headless: process.env.HEADED !== '1',
    ignoreDefaultArgs: ['--mute-audio'],
    args: [
      `--disable-extensions-except=${EXT}`,
      `--load-extension=${EXT}`,
      '--autoplay-policy=no-user-gesture-required',
      `--allowlisted-extension-id=${EXT_ID}`,
      `--host-resolver-rules=${mapped},MAP * ~NOTFOUND,EXCLUDE 127.0.0.1`,
    ],
  });
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  await sw.evaluate((b) => (globalThis as any).__cc.setService(b), base);
  // Spy on every timeline message the service worker receives (arrival order, sender, seq).
  await sw.evaluate(() => {
    (globalThis as any).__seen = [];
    chrome.runtime.onMessage.addListener((m, s) => {
      if (m?.type === 'timeline') (globalThis as any).__seen.push({ t: Date.now(), seq: m.seq, ev: m.event, sm: m.samplette, tab: s.tab?.id, frameId: s.frameId, url: s.url });
      return undefined;
    });
  });
  return { ctx, sw };
}

const cc = <T = any>(sw: Worker, fn: string, ...args: unknown[]): Promise<T> =>
  sw.evaluate(([f, a]) => (globalThis as any).__cc[f as string](...(a as unknown[])), [fn, args] as const);
const seen = (sw: Worker): Promise<any[]> => sw.evaluate(() => (globalThis as any).__seen);
// tab.url is hidden without host permission for samplette.io, so pick the active tab.
const tabIdOf = (sw: Worker, _prefix: string) => sw.evaluate(async () => (await chrome.tabs.query({ active: true }))[0]?.id as number);

async function waitFor<T>(fn: () => Promise<T | undefined>, ms = 10_000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function open(ctx: BrowserContext, sw: Worker, url: string): Promise<{ page: Page; tabId: number }> {
  const p = ctx.pages()[0] ?? (await ctx.newPage());
  await p.goto(url);
  await p.waitForFunction(() => (window as any).playing === true || (window as any).playError, null, { timeout: 10_000 });
  await p.waitForTimeout(400); // document_idle content script + first scrape (50 + 100 ms)
  return { page: p, tabId: await tabIdOf(sw, url.split('/').slice(0, 3).join('/')) };
}

function schemaOk(meta: any) {
  const ok = validateMeta(meta);
  return { ok, errors: ok ? [] : validateMeta.errors };
}

/** Capture: arm, mark in, run `drive`, mark out, return the uploaded record. */
async function captureAround(sw: Worker, tabId: number, p: Page, drive: () => Promise<void>) {
  const armR = await cc(sw, 'arm', tabId); expect(armR.ok, JSON.stringify(armR)).toBe(true);
  await p.waitForTimeout(600);
  expect((await cc(sw, 'mark', 'hotkey')).phase).toBe('in');
  await drive();
  const out = await cc(sw, 'mark', 'hotkey');
  expect(out.phase, JSON.stringify(out)).toBe('out');
  await waitFor(async () => (received.length ? true : undefined), 30_000);
  return received[received.length - 1];
}

/** Buffer frame (window centre) where each tone in `order` first holds for 4 consecutive windows. */
function audioBoundaries(wav: Buffer, order: number[]) {
  const buf = decodeWav(wav);
  const x = buf.channels[0];
  const sr = buf.sampleRate;
  const win = 2048;
  const hop = 256;
  const cls: (number | null)[] = [];
  for (let s = 0; s + win <= x.length; s += hop) {
    let e = 0;
    for (let i = s; i < s + win; i++) e += x[i] * x[i];
    if (Math.sqrt(e / win) < 0.05) { cls.push(null); continue; }
    const f = peakFrequency(x, sr, s, win);
    const k = FREQS.findIndex((t) => Math.abs(t - f) < 12);
    cls.push(k < 0 ? null : k);
  }
  const out: number[] = [];
  let from = 0;
  for (const t of order) {
    let j = from;
    for (; j < cls.length - 4; j++) if (cls.slice(j, j + 4).every((c) => c === t)) break;
    out.push(j >= cls.length - 4 ? -1 : j * hop + win / 2);
    from = Math.max(from, j);
  }
  return { sr, frames: out };
}

const idTitleOk = (id: string | null, title: string | null) => {
  if (id == null || title == null) return true;
  const t = TRACKS.find((x) => x.id === id);
  return !!t && t.title === title;
};

function assertNoStale(label: string, timeline: any[], blocks: any[]) {
  for (const e of timeline) expect(idTitleOk(e.youtube_id, e.title), `${label}: timeline ${JSON.stringify(e)}`).toBe(true);
  for (const b of blocks.filter(Boolean)) expect(idTitleOk(b.youtube_id, b.title), `${label}: block ${JSON.stringify(b)}`).toBe(true);
}

// ------------------------------------------------------------------------------------------------------------

test('E1 SPA next-sample x5 with F3 armed: ordered, newest-seq wins, boundaries within +/-250 ms, schema valid', async () => {
  test.setTimeout(120_000);
  const { ctx, sw } = await launch();
  try {
    const { page: p, tabId } = await open(ctx, sw, u('samplette.io', '/'));
    const got = await captureAround(sw, tabId, p, async () => {
      await p.waitForTimeout(800);
      for (let i = 1; i <= 5; i++) {
        await p.click('#next');
        await p.waitForTimeout(1400);
      }
    });
    const m = got.meta;
    const msgs = (await seen(sw)).filter((x) => x.tab === tabId);
    const swaps: { i: number; t: number }[] = await p.evaluate(() => (window as any).swaps);
    const stored = await sw.evaluate(async (k) => (await chrome.storage.session.get(k))[k], `track:${tabId}`);
    const bnd = audioBoundaries(got.audio, [0, 1, 2, 3, 4, 5]);
    const b0 = m.capture_health.buffer_start_frame;
    const diffs = [1, 2, 3, 4, 5].map((i) => ({ track: i, evMs: ((m.timeline[i].frame - b0) / bnd.sr) * 1000, audioMs: (bnd.frames[i] / bnd.sr) * 1000 }));
    const lagMs = swaps.map((s) => { const a = msgs.filter((x) => x.ev.youtube_id === TRACKS[s.i].id).sort((x, y) => x.t - y.t)[0]; return a ? a.t - s.t : null; });
    writeFileSync(join(OUT, 'e1.json'), JSON.stringify({ schema: schemaOk(m), timeline: m.timeline, b0, region: m.region, samplette: m.samplette, diffs, lagMs, msgs: msgs.map((x) => ({ seq: x.seq, id: x.ev.youtube_id, smId: x.sm?.youtube_id, warn: x.sm?.warnings })), storedSeq: stored?.seq, bnd }, null, 2));
    console.log('E1', JSON.stringify({ diffs, lagMs }));

    expect(schemaOk(m)).toEqual({ ok: true, errors: [] });
    expect(m.timeline.map((e: any) => e.youtube_id)).toEqual(TRACKS.map((t) => t.id));
    assertNoStale('E1', m.timeline, [m.samplette]);
    expect(m.samplette.youtube_id).toBe(TRACKS[5].id);
    expect(m.samplette.title).toBe(TRACKS[5].title);
    expect(m.samplette.warnings).toEqual(['no_key', 'no_tempo']); // fixture has no Metadata dialog or button
    const seqs = msgs.map((x) => x.seq);
    expect(seqs.every((s, i) => i === 0 || s > seqs[i - 1])).toBe(true);
    expect(stored.seq).toBe(Math.max(...seqs));
    for (const d of diffs) expect(Math.abs(d.evMs - d.audioMs), JSON.stringify(d)).toBeLessThanOrEqual(250);
    for (let i = 0; i < m.timeline.length - 1; i++) expect(m.timeline[i].frame).toBeLessThan(m.timeline[i + 1].frame);
  } finally {
    await ctx.close();
  }
});

test('E2 rapid skip A->B->C (120 ms apart) then D: final track wins, no stale pairing', async () => {
  test.setTimeout(90_000);
  const { ctx, sw } = await launch();
  try {
    const { page: p, tabId } = await open(ctx, sw, u('samplette.io', '/'));
    const got = await captureAround(sw, tabId, p, async () => {
      await p.waitForTimeout(800);
      await p.evaluate(() => (window as any).go(1));
      await p.waitForTimeout(120);
      await p.evaluate(() => (window as any).go(2));
      await p.waitForTimeout(1500);
      await p.evaluate(() => (window as any).go(3));
      await p.waitForTimeout(1500);
    });
    const m = got.meta;
    writeFileSync(join(OUT, 'e2.json'), JSON.stringify({ timeline: m.timeline, samplette: m.samplette }, null, 2));
    console.log('E2', JSON.stringify(m.timeline.map((e: any) => e.youtube_id)));
    expect(schemaOk(m).ok).toBe(true);
    const ids = m.timeline.map((e: any) => e.youtube_id);
    expect(ids[ids.length - 1]).toBe(TRACKS[3].id);
    expect(ids).toContain(TRACKS[2].id);
    assertNoStale('E2', m.timeline, [m.samplette]);
    expect(m.samplette.youtube_id).toBe(TRACKS[3].id);
  } finally {
    await ctx.close();
  }
});

test('E3 DOM lags the iframe (id first, title 300 ms later) and the reverse: never old title + new id', async () => {
  test.setTimeout(90_000);
  const { ctx, sw } = await launch();
  try {
    const { page: p, tabId } = await open(ctx, sw, u('samplette.io', '/'));
    const got = await captureAround(sw, tabId, p, async () => {
      await p.waitForTimeout(800);
      await p.evaluate(() => (window as any).go(1, 'idfirst', 300));
      await p.waitForTimeout(1500);
      await p.evaluate(() => (window as any).go(2, 'titlefirst', 300));
      await p.waitForTimeout(1500);
    });
    const m = got.meta;
    const msgs = (await seen(sw)).filter((x) => x.tab === tabId);
    writeFileSync(join(OUT, 'e3.json'), JSON.stringify({ timeline: m.timeline, samplette: m.samplette, msgs: msgs.map((x) => ({ ev: x.ev, sm: x.sm && { id: x.sm.youtube_id, title: x.sm.title, w: x.sm.warnings } })) }, null, 2));
    console.log('E3', JSON.stringify(m.timeline), JSON.stringify(msgs.map((x) => [x.ev.youtube_id, x.ev.title, x.sm?.warnings])));
    expect(schemaOk(m).ok).toBe(true);
    assertNoStale('E3', m.timeline, msgs.map((x) => x.sm));
    expect(m.samplette.youtube_id).toBe(TRACKS[2].id);
    expect(m.samplette.title).toBe(TRACKS[2].title);
    expect(m.timeline.map((e: any) => e.youtube_id)).toContain(TRACKS[1].id);
  } finally {
    await ctx.close();
  }
});

test('N1 loadVideoById on the same iframe: boundary emitted with id null + META_INCOMPLETE, no stale id', async () => {
  test.setTimeout(90_000);
  const { ctx, sw } = await launch();
  try {
    const { page: p, tabId } = await open(ctx, sw, u('samplette.io', '/'));
    const got = await captureAround(sw, tabId, p, async () => {
      await p.waitForTimeout(800);
      await p.evaluate(() => (window as any).go(1, 'load'));
      await p.waitForTimeout(1500);
      await p.evaluate(() => (window as any).go(2, 'load'));
      await p.waitForTimeout(1500);
    });
    const m = got.meta;
    const bnd = audioBoundaries(got.audio, [0, 1, 2]);
    const b0 = m.capture_health.buffer_start_frame;
    const evMs = m.timeline.map((e: any) => ((e.frame - b0) / bnd.sr) * 1000);
    writeFileSync(join(OUT, 'n1.json'), JSON.stringify({ timeline: m.timeline, samplette: m.samplette, evMs, audioMs: bnd.frames.map((f) => (f / bnd.sr) * 1000) }, null, 2));
    console.log('N1', JSON.stringify(m.timeline), JSON.stringify(m.samplette), JSON.stringify(evMs), JSON.stringify(bnd.frames.map((f) => (f / bnd.sr) * 1000)));
    expect(schemaOk(m).ok).toBe(true);
    expect(m.timeline.length).toBe(3);
    expect(m.timeline[1].youtube_id).toBeNull();
    expect(m.timeline[1].title).toBe(TRACKS[1].title);
    expect(m.timeline[2].title).toBe(TRACKS[2].title);
    assertNoStale('N1', m.timeline, [m.samplette]);
    expect(m.samplette.title).toBe(TRACKS[2].title);
    expect(m.samplette.warnings).toContain('META_INCOMPLETE');
    for (const i of [1, 2]) expect(Math.abs(evMs[i] - (bnd.frames[i] / bnd.sr) * 1000)).toBeLessThanOrEqual(250);
  } finally {
    await ctx.close();
  }
});

test('N2 sidebar YouTube link while the player loads: id never taken from the sidebar, no false boundary', async () => {
  test.setTimeout(90_000);
  const { ctx, sw } = await launch();
  try {
    const p = ctx.pages()[0] ?? (await ctx.newPage());
    await p.goto(u('samplette.io', '/loading'));
    await p.waitForFunction(() => (window as any).playing === true, null, { timeout: 10_000 });
    const tabId = await tabIdOf(sw, u('samplette.io', '/loading'));
    const got = await captureAround(sw, tabId, p, async () => {
      await p.waitForTimeout(1500);
      await p.evaluate(() => (window as any).go(1));
      await p.waitForTimeout(1500);
    });
    const m = got.meta;
    const msgs = (await seen(sw)).filter((x) => x.tab === tabId);
    writeFileSync(join(OUT, 'n2.json'), JSON.stringify({ timeline: m.timeline, msgs: msgs.map((x) => ({ ev: x.ev, w: x.sm?.warnings })) }, null, 2));
    console.log('N2', JSON.stringify(m.timeline));
    expect(schemaOk(m).ok).toBe(true);
    expect(JSON.stringify(msgs)).not.toContain('SIDEBARlink1');
    expect(JSON.stringify(m)).not.toContain('SIDEBARlink1');
    expect(m.timeline.map((e: any) => e.youtube_id)).toEqual([TRACKS[0].id, TRACKS[1].id]);
  } finally {
    await ctx.close();
  }
});

test('N3 non-samplette origins (127.0.0.1, notsamplette.io, samplette.io.evil.test): no script, no samplette block, empty timeline', async () => {
  test.setTimeout(120_000);
  for (const host of ['127.0.0.1', 'notsamplette.io', 'samplette.io.evil.test']) {
    received.length = 0;
    const { ctx, sw } = await launch();
    try {
      const { page: p, tabId } = await open(ctx, sw, u(host, '/'));
      const got = await captureAround(sw, tabId, p, async () => {
        await p.evaluate(() => (window as any).go(1));
        await p.waitForTimeout(1200);
      });
      const msgs = await seen(sw);
      console.log('N3', host, JSON.stringify(got.meta.timeline), 'samplette' in got.meta, msgs.length);
      expect(schemaOk(got.meta).ok).toBe(true);
      expect(msgs).toHaveLength(0);
      expect(got.meta.timeline).toEqual([]);
      expect(got.meta.samplette ?? null).toBeNull();
    } finally {
      await ctx.close();
    }
  }
});

test('N4 iframes: samplette.io framed by another origin, and a samplette frame inside a samplette page, send nothing', async () => {
  test.setTimeout(120_000);
  {
    const { ctx, sw } = await launch();
    try {
      const { page: p, tabId } = await open(ctx, sw, u('evil-top.test', `/wrap?src=${encodeURIComponent(u('samplette.io', '/'))}`));
      await p.waitForTimeout(800);
      const got = await captureAround(sw, tabId, p, async () => {
        await p.frames()[1].evaluate(() => (window as any).go(1));
        await p.waitForTimeout(1200);
      });
      const msgs = await seen(sw);
      console.log('N4a', msgs.length, JSON.stringify(got.meta.timeline));
      expect(msgs).toHaveLength(0);
      expect(got.meta.timeline).toEqual([]);
      expect(got.meta.samplette ?? null).toBeNull();
      expect(schemaOk(got.meta).ok).toBe(true);
    } finally {
      await ctx.close();
    }
  }
  received.length = 0;
  {
    const { ctx, sw } = await launch();
    try {
      const { page: p, tabId } = await open(ctx, sw, u('samplette.io', '/framed'));
      const got = await captureAround(sw, tabId, p, async () => {
        await p.frames().find((f) => f.url().endsWith('/inner'))!.evaluate(() => (window as any).go(4));
        await p.waitForTimeout(600);
        await p.evaluate(() => (window as any).go(1));
        await p.waitForTimeout(1200);
      });
      const msgs = await seen(sw);
      console.log('N4b', JSON.stringify(msgs.map((x) => [x.frameId, x.ev.youtube_id])), JSON.stringify(got.meta.timeline.map((e: any) => e.youtube_id)));
      expect(msgs.every((x) => x.frameId === 0)).toBe(true);
      expect(got.meta.timeline.map((e: any) => e.youtube_id)).toEqual([TRACKS[0].id, TRACKS[1].id]);
      expect(JSON.stringify(got.meta)).not.toContain(TRACKS[3].id);
      expect(JSON.stringify(got.meta)).not.toContain(TRACKS[4].id);
      expect(schemaOk(got.meta).ok).toBe(true);
    } finally {
      await ctx.close();
    }
  }
});

test('N5 no player: heading-only page yields no track and no samplette block; leaving the player gives the "left" block', async () => {
  test.setTimeout(120_000);
  {
    const { ctx, sw } = await launch();
    try {
      const { page: p, tabId } = await open(ctx, sw, u('samplette.io', '/noplayer'));
      const got = await captureAround(sw, tabId, p, async () => {
        await p.waitForTimeout(1500);
      });
      const msgs = await seen(sw);
      console.log('N5a', msgs.length, JSON.stringify(got.meta.timeline), JSON.stringify(got.meta.samplette));
      expect(msgs).toHaveLength(0);
      expect(got.meta.timeline).toEqual([]);
      expect(got.meta.samplette ?? null).toBeNull();
      expect(schemaOk(got.meta).ok).toBe(true);
    } finally {
      await ctx.close();
    }
  }
  received.length = 0;
  {
    const { ctx, sw } = await launch();
    try {
      const { page: p, tabId } = await open(ctx, sw, u('samplette.io', '/'));
      const got = await captureAround(sw, tabId, p, async () => {
        await p.waitForTimeout(800);
        await p.evaluate(() => (window as any).leaveToSearch());
        await p.waitForTimeout(1500);
      });
      const m = got.meta;
      writeFileSync(join(OUT, 'n5b.json'), JSON.stringify({ timeline: m.timeline, samplette: m.samplette }, null, 2));
      console.log('N5b', JSON.stringify(m.timeline), JSON.stringify(m.samplette));
      expect(schemaOk(m).ok).toBe(true);
      expect(m.samplette?.title ?? null).toBeNull();
      expect(m.samplette?.warnings ?? []).toContain('no_sample_loaded');
    } finally {
      await ctx.close();
    }
  }
});

test('R1 www.samplette.io is covered by the manifest match', async () => {
  test.setTimeout(60_000);
  const { ctx, sw } = await launch();
  try {
    const { page: p, tabId } = await open(ctx, sw, u('www.samplette.io', '/'));
    const got = await captureAround(sw, tabId, p, async () => {
      await p.waitForTimeout(800);
    });
    expect(got.meta.timeline.map((e: any) => e.youtube_id)).toEqual([TRACKS[0].id]);
    expect(schemaOk(got.meta).ok).toBe(true);
  } finally {
    await ctx.close();
  }
});

test('N6 no real traffic: the fixture server only ever saw mapped local hosts', async () => {
  const allowed = ['127.0.0.1', 'samplette.io', 'www.samplette.io', 'notsamplette.io', 'samplette.io.evil.test', 'evil-top.test'];
  console.log('hosts', [...hostsSeen].join(','));
  expect([...hostsSeen].every((h) => allowed.includes(h))).toBe(true);
});

