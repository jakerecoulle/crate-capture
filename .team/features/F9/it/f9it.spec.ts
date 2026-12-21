// F9 integration test (assurance): the BUILT extension in real Chromium, REAL tab-audio capture, against the REAL F6
// service (temp port, temp library) behind a fault-injecting proxy. Run (from the merged worktree root):
//   cd extension && npx wxt build && cd ../.team/features/F9/it && F6_PYTHON=../../../../service/.venv/bin/python npx playwright test -c playwright.config.ts
import { chromium, expect, test, type BrowserContext, type Page, type Worker } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, request as hreq, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as netServer } from 'node:net';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import { encodeWav } from '../../../../extension/lib/wav';

const ROOT = resolve(import.meta.dirname, '../../../..');
const EXT = join(ROOT, 'extension/.output/chrome-mv3');
const EXT_ID = 'kgbhjcpfldnmldjocipmbjbfhdpebhef';
const PY = process.env.F6_PYTHON ?? join(ROOT, 'service/.venv/bin/python');
const home = mkdtempSync(join(tmpdir(), 'f9it-'));
const OUT = join(import.meta.dirname, 'out');

// ---------- ajv ----------
const ajv = new Ajv2020({ allErrors: true, strict: false });
const load = (n: string) => JSON.parse(readFileSync(join(ROOT, 'contracts/schemas', `${n}.v1.json`), 'utf8'));
for (const n of ['common', 'signals', 'result', 'review', 'error', 'capture-meta', 'status', 'capture']) ajv.addSchema(load(n));
const schemaChecks: { what: string; schema: string; ok: boolean; errors?: string }[] = [];
function check(what: string, schema: string, v: unknown) {
  const f = ajv.getSchema(`https://crate-capture.local/schemas/${schema}.v1.json`)!;
  const ok = f(v) as boolean;
  schemaChecks.push({ what, schema, ok, errors: ok ? undefined : JSON.stringify(f.errors).slice(0, 400) });
  return ok;
}

// ---------- real service ----------
let svcPort = 0;
let SVC = '';
let proc: ChildProcess | undefined;
const freePort = () => new Promise<number>((res) => { const s = netServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as any).port; s.close(() => res(p)); }); });
async function startService() {
  proc = spawn(PY, ['-m', 'crate_capture.cli', 'serve'], {
    cwd: join(ROOT, 'service'),
    env: { ...process.env, PYTHONPATH: 'src', HOME: home, CRATE_CAPTURE_HOME: join(home, 'state'), CRATE_CAPTURE_LIBRARY: join(home, 'lib'), CRATE_CAPTURE_LOG_DIR: join(home, 'log'), CRATE_CAPTURE_PORT: String(svcPort) },
    stdio: 'ignore',
  });
  for (let i = 0; i < 150; i++) {
    if (await fetch(`${SVC}/v1/health`).then((r) => r.ok).catch(() => false)) return;
    await sleep(100);
  }
  throw new Error('service did not start');
}
const kill9 = () => { proc?.kill('SIGKILL'); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const svcStatus = async () => (await fetch(`${SVC}/v1/status`)).json() as Promise<any>;
const svcCaptures = async () => ((await (await fetch(`${SVC}/v1/captures?limit=500`)).json()) as any).captures as any[];

// ---------- fault-injecting proxy (the extension talks to this; Host is rewritten for F6's host guard) ----------
interface Rec { port?: number; hdr?: any; t: number; method: string; url: string; status?: number; id?: string; injected?: string; reqMeta?: any; respBody?: any }
const log: Rec[] = [];
const px = { statusBroken: false, postFail: undefined as undefined | { status: number; code: string }, corrupt: false, stall: false, stalled: false, stallRelease: undefined as undefined | (() => void) };
let proxy: Server;
let BASE = '';
const readAll = async (req: IncomingMessage) => { const c: Buffer[] = []; for await (const x of req) c.push(x as Buffer); return Buffer.concat(c); };
const sendJson = (res: ServerResponse, status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
async function metaOf(req: IncomingMessage, body: Buffer) {
  const form = await new Request('http://x/', { method: 'POST', headers: req.headers as Record<string, string>, body }).formData();
  return JSON.parse(String(form.get('meta')));
}
function startProxy() {
  proxy = createServer(async (req, res) => {
    const rec: Rec = { t: Date.now(), method: req.method!, url: req.url!, port: req.socket.remotePort, hdr: { cl: req.headers['content-length'], conn: req.headers.connection, ua: req.headers['user-agent'] } };
    log.push(rec);
    const body = await readAll(req);
    if (req.url === '/v1/status' && req.method === 'GET' && px.statusBroken) {
      rec.injected = 'status500'; rec.status = 500;
      return sendJson(res, 500, { error: { code: 'INTERNAL', message: 'fault injection: /status broken', retryable: true } });
    }
    let out = body;
    if (req.method === 'POST' && req.url === '/v1/captures') {
      const m = await metaOf(req, body).catch(() => undefined);
      rec.id = m?.capture_id; rec.reqMeta = m;
      if (px.postFail) {
        rec.injected = `reject${px.postFail.status}`; rec.status = px.postFail.status;
        return sendJson(res, px.postFail.status, { error: { code: px.postFail.code, message: 'fault injection', retryable: false } });
      }
      if (px.corrupt) { out = Buffer.from(body); out[out.length - 2000] ^= 0xff; rec.injected = 'corruptAudio'; }
    }
    const up = hreq({ host: '127.0.0.1', port: svcPort, method: req.method, path: req.url, headers: { ...req.headers, host: `127.0.0.1:${svcPort}` } }, (ur) => {
      const ch: Buffer[] = [];
      ur.on('data', (c) => ch.push(c));
      ur.on('end', () => {
        const b = Buffer.concat(ch);
        rec.status = ur.statusCode;
        try { rec.respBody = JSON.parse(b.toString('utf8')); } catch { /* not json */ }
        res.writeHead(ur.statusCode!, ur.headers);
        res.end(b);
      });
    });
    up.on('error', () => { rec.status = 0; rec.injected = rec.injected ?? 'upstream-down'; req.socket.destroy(); });
    if (px.stall && req.method === 'POST' && req.url === '/v1/captures') {
      rec.injected = 'stall';
      up.write(out.subarray(0, 65536)); // service has the headers + 64 KB, the rest is held: the upload is mid-flight
      px.stalled = true;
      px.stallRelease = () => { up.destroy(); req.socket.destroy(); };
      return;
    }
    up.end(out);
  });
  return new Promise<void>((r) => proxy.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(proxy.address() as any).port}`; r(); }));
}

// ---------- audio page ----------
let page: Server;
let PAGE = '';
function startPage() {
  const sr = 44100, n = sr * 60;
  const ch = new Float32Array(n).map((_, i) => 0.4 * Math.sin((2 * Math.PI * 440 * i) / sr));
  const wav = Buffer.from(encodeWav([ch, ch], sr, 16));
  page = createServer((req, res) => {
    if (req.url === '/tone.wav') { res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': wav.length }); return res.end(wav); }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><title>f9 it</title><audio id="a" src="/tone.wav" loop></audio><script>const a=document.getElementById('a');a.addEventListener('playing',()=>window.playing=true);a.play().catch(e=>window.playError=String(e));</script>`);
  });
  return new Promise<void>((r) => page.listen(0, '127.0.0.1', () => { PAGE = `http://127.0.0.1:${(page.address() as any).port}`; r(); }));
}

// ---------- extension helpers ----------
async function launch(userDir = mkdtempSync(join(tmpdir(), 'f9it-profile-'))) {
  const ctx = await chromium.launchPersistentContext(userDir, {
    channel: 'chromium', headless: true, ignoreDefaultArgs: ['--mute-audio'], acceptDownloads: true,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, `--allowlisted-extension-id=${EXT_ID}`, '--autoplay-policy=no-user-gesture-required'],
  });
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  await sw.evaluate((u) => (globalThis as any).__cc.setService(u), BASE);
  await installNotifSpy(sw);
  await sw.evaluate(() => (globalThis as any).__cc.poll(true));
  return { ctx, sw, userDir };
}
async function installNotifSpy(sw: Worker) {
  await sw.evaluate(() => {
    const g = globalThis as any;
    if (g.__nspy) return;
    g.__nspy = { create: [] as string[], clear: [] as string[], fetches: [] as string[] };
    const of = g.fetch.bind(g); g.fetch = (u: any, o: any) => { g.__nspy.fetches.push(`${Date.now()} ${o?.method ?? 'GET'} ${String(u).replace(/^http:\/\/127.0.0.1:\d+/, '')}`); return of(u, o); };
    const n = chrome.notifications as any;
    const oc = n.create.bind(n), ox = n.clear.bind(n);
    n.create = (...a: any[]) => { g.__nspy.create.push(typeof a[0] === 'string' ? `${a[0]}|${a[1]?.title ?? ''}|${a[1]?.message ?? ''}` : `|${a[0]?.title ?? ''}|${a[0]?.message ?? ''}`); return oc(...a); };
    n.clear = (...a: any[]) => { g.__nspy.clear.push(String(a[0])); return ox(...a); };
  });
}
const cc = <T = any>(sw: Worker, fn: string, ...args: unknown[]): Promise<T> => sw.evaluate(([f, a]) => (globalThis as any).__cc[f as string](...(a as unknown[])), [fn, args] as const);
async function waitFor<T>(fn: () => Promise<T | undefined | false>, ms = 20_000, what = ''): Promise<T> {
  const t0 = Date.now();
  for (;;) { const v = await fn().catch(() => undefined); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timed out ' + what); await sleep(150); }
}
const badge = (sw: Worker) => sw.evaluate(async () => ({ text: await chrome.action.getBadgeText({}), color: (await chrome.action.getBadgeBackgroundColor({})) as number[], title: await chrome.action.getTitle({}) }));
const bt = async (sw: Worker) => (await badge(sw)).text;
const RED = [255, 54, 54, 255];
const alertsOf = (sw: Worker) => sw.evaluate(async () => { const a = ((await chrome.storage.local.get('alerts')).alerts ?? {}) as any; return a.conditions ?? a; });
const logCount = (sw: Worker, msg: string) => sw.evaluate(async (m) => (((await chrome.storage.local.get('log')).log ?? []) as any[]).filter((l) => l.msg === m).length, msg);
const spy = (sw: Worker) => sw.evaluate(() => (globalThis as any).__nspy as { create: string[]; clear: string[]; fetches: string[] });
const outbox = (sw: Worker) => cc<any[]>(sw, 'outbox');
async function openTab(ctx: BrowserContext, sw: Worker) {
  const p = await ctx.newPage();
  await p.goto(`${PAGE}/`);
  await p.waitForFunction(() => (window as any).playing === true || (window as any).playError, null, { timeout: 10_000 });
  expect(await p.evaluate(() => (window as any).playError)).toBeUndefined();
  const tabId = await sw.evaluate(async (u) => (await chrome.tabs.query({ url: u + '/*' }))[0]?.id, PAGE);
  return { p, tabId: tabId as number };
}
async function realCapture(sw: Worker, ms = 2500) {
  expect((await cc(sw, 'mark', 'hotkey')).phase).toBe('in');
  await sleep(ms);
  const out = await cc(sw, 'mark', 'hotkey');
  expect(out.phase, JSON.stringify(out)).toBe('out');
  return out.capture_id as string;
}
const popupOf = async (ctx: BrowserContext) => { const p = await ctx.newPage(); await p.goto(`chrome-extension://${EXT_ID}/popup.html`); return p; };
const postsOf = (id: string) => log.filter((l) => l.method === 'POST' && l.url === '/v1/captures' && l.id === id);
const rowsFor = async (id: string) => (await svcCaptures()).filter((c) => c.capture_id === id).length;
const results: Record<string, unknown> = {};
const note = (k: string, v: unknown) => { results[k] = v; console.log(`## ${k}: ${JSON.stringify(v)}`); };

test.describe.configure({ mode: 'serial' });
test.beforeAll(async () => {
  svcPort = await freePort(); SVC = `http://127.0.0.1:${svcPort}`;
  await startService(); await startProxy(); await startPage();
});
test.afterAll(() => {
  proc?.kill('SIGKILL'); proxy?.close(); page?.close();
  writeFileSync(join(import.meta.dirname, 'results.json'), JSON.stringify({ results, schemaChecks }, null, 2));
  writeFileSync(join(import.meta.dirname, 'proxy-log.json'), JSON.stringify(log.map((l) => ({ ...l, reqMeta: undefined, respBody: l.respBody?.error ?? (l.respBody ? 'ok' : undefined) })), null, 1));
});

test('T1 capture (real tab audio) then upload: exactly once; badge/needs_review matches /status; payloads match schemas', async () => {
  const { ctx, sw } = await launch();
  try {
    expect((await bt(sw)).replace('•', '')).toBe('OFF');
    const { p, tabId } = await openTab(ctx, sw);
    const arm = await cc(sw, 'arm', tabId);
    expect(arm.ok, JSON.stringify(arm)).toBe(true);
    expect((await bt(sw)).replace('•', '')).toBe('ON');
    await sleep(1000);
    expect((await cc(sw, 'mark', 'hotkey')).phase).toBe('in');
    expect((await bt(sw))).toBe('IN');
    await sleep(2500);
    const out = await cc(sw, 'mark', 'hotkey');
    const id = out.capture_id as string;
    expect(out.phase).toBe('out');
    // upload happens from the mark-out itself; poll until the service has it
    await waitFor(async () => (await rowsFor(id)) === 1, 20_000, 'row on service');
    await waitFor(async () => ((await outbox(sw)).find((r) => r.capture_id === id)?.state === 'done'), 20_000, 'done');
    for (let i = 0; i < 3; i++) { await cc(sw, 'drain'); await sleep(200); }
    await cc(sw, 'poll', true);
    expect(await rowsFor(id)).toBe(1);
    const posts = postsOf(id);
    note('T1.posts', posts.map((x) => x.status));
    expect(posts.map((x) => x.status)).toEqual([202]);
    // needs_review vs badge
    await waitFor(async () => (await svcStatus()).needs_review.red + (await svcStatus()).needs_review.yellow >= 1, 40_000, 'stub review');
    await cc(sw, 'poll', true);
    const st = await svcStatus();
    const text = (await bt(sw)).replace('•', '');
    note('T1.status.needs_review', st.needs_review); note('T1.badge', await badge(sw));
    const exp = st.needs_review.red > 0 ? String(st.needs_review.red) : String(st.needs_review.yellow);
    // armed + review: review count (level 4) outranks ON
    expect(text).toBe(exp);
    // schema validation: request meta, GET /status, GET capture, list, 202 body
    const rec = posts[0];
    expect(check('POST meta (as sent by extension)', 'capture-meta', rec.reqMeta)).toBe(true);
    expect(rec.respBody.capture_id).toBe(id);
    check('GET /v1/status', 'status', st);
    const one = await (await fetch(`${SVC}/v1/captures/${id}`)).json();
    check('GET /v1/captures/{id}', 'capture', one);
    for (const c of await svcCaptures()) check(`GET /v1/captures item ${c.capture_id.slice(0, 8)}`, 'capture', c);
    // sha on service == sha in meta
    note('T1.service_row', { state: one.state, level: one.level, sha: one.audio?.sha256 ?? one.sha256 });
    await p.close();
  } finally { await ctx.close(); }
});

test('T2 kill -9 the real service mid-upload: SERVICE_UNREACHABLE after 3 failures, one notification, survives re-arm/dismiss/tab end, clears exactly once; single row', async () => {
  const { ctx, sw } = await launch();
  try {
    const { p, tabId } = await openTab(ctx, sw);
    expect((await cc(sw, 'arm', tabId)).ok).toBe(true);
    await sleep(800);
    // hold the next upload mid-flight, then mark out so the extension starts it
    px.stall = true; px.stalled = false;
    expect((await cc(sw, 'mark', 'hotkey')).phase).toBe('in');
    await sleep(2500);
    const outP = cc(sw, 'mark', 'hotkey');
    const out = await outP;
    const id = out.capture_id as string;
    await waitFor(async () => px.stalled, 20_000, 'upload mid-flight');
    expect((await outbox(sw)).find((r) => r.capture_id === id).state).toBe('uploading');
    kill9();
    await sleep(300);
    px.stallRelease?.(); px.stall = false;           // the held connection dies with the service
    await waitFor(async () => (await outbox(sw)).find((r) => r.capture_id === id).state === 'pending', 20_000, 'back to pending');
    const fails: any[] = [];
    const snap = async (label: string) => fails.push({ label, badge: await bt(sw), alerts: Object.keys(await alertsOf(sw)), notif: (await spy(sw)).create.length });
    await snap('after aborted upload (failure 1)');
    await cc(sw, 'drain'); await snap('after drain (failure 2)');
    await cc(sw, 'drain'); await snap('after drain (failure 3)');
    note('T2.failure_progress', fails);
    // service is down for real now; extension should be red with exactly one notification
    await waitFor(async () => 'SERVICE_UNREACHABLE' in (await alertsOf(sw)), 15_000, 'alert');
    expect(await bt(sw)).toBe('ERR');
    expect((await badge(sw)).color).toEqual(RED);
    await cc(sw, 'drain'); await cc(sw, 'drain'); await cc(sw, 'poll', true);
    const notifs = (await spy(sw)).create.filter((s) => s.includes('SERVICE_UNREACHABLE') || /unreach|not answering|service/i.test(s));
    note('T2.notifications_all', (await spy(sw)).create); note('T2.log_notify', await logCount(sw, 'notify SERVICE_UNREACHABLE'));
    expect(await logCount(sw, 'notify SERVICE_UNREACHABLE')).toBe(1);
    expect(notifs.length).toBe(1);
    // re-arm
    await cc(sw, 'arm', tabId);
    expect(await bt(sw)).toBe('ERR');
    // dismiss via popup button
    const pop = await popupOf(ctx);
    await pop.getByRole('button', { name: /Dismiss notification/ }).first().click();
    await sleep(500);
    expect(await bt(sw)).toBe('ERR');
    expect('SERVICE_UNREACHABLE' in (await alertsOf(sw))).toBe(true);
    // tab end
    await p.close();
    await sleep(1200);
    await cc(sw, 'drain');
    expect(await bt(sw)).toBe('ERR');
    expect('SERVICE_UNREACHABLE' in (await alertsOf(sw))).toBe(true);
    expect(await logCount(sw, 'notify SERVICE_UNREACHABLE')).toBe(1);
    note('T2.badge_while_down', await badge(sw));
    // recovery
    await startService();
    await cc(sw, 'poll', true);
    await cc(sw, 'drain');
    await waitFor(async () => (await rowsFor(id)) === 1, 20_000, 'delivered after recovery');
    await waitFor(async () => !('SERVICE_UNREACHABLE' in (await alertsOf(sw))), 20_000, 'alert cleared');
    await cc(sw, 'poll', true); await cc(sw, 'drain'); await cc(sw, 'drain');
    expect(await logCount(sw, 'alert cleared SERVICE_UNREACHABLE')).toBe(1);
    expect(await logCount(sw, 'notify SERVICE_UNREACHABLE')).toBe(1);
    expect(await rowsFor(id)).toBe(1);
    note('T2.posts', postsOf(id).map((x) => `${x.status}${x.injected ? ':' + x.injected : ''}`));
    note('T2.extlog', await sw.evaluate(async () => (((await chrome.storage.local.get('log')).log ?? []) as any[]).map((l) => `${l.t ?? l.ts ?? ''} ${l.msg} ${l.capture_id?.slice(-6) ?? ''} ${JSON.stringify(l.extra ?? l.data ?? '')}`)));
    note('T2.sw_fetch_posts', (await spy(sw)).fetches.filter((f) => f.includes('POST')));
    note('T2.badge_after', await badge(sw)); note('T2.clear_calls', (await spy(sw)).clear);
    expect((await outbox(sw)).find((r) => r.capture_id === id).state).toBe('done');
  } finally { await ctx.close(); }
});

test('T3 break only /status while /health is up: STATUS_UNAVAILABLE red, one notification, counts stale; clears once', async () => {
  const { ctx, sw } = await launch();
  try {
    await cc(sw, 'poll', true);
    const before = (await svcStatus()).needs_review;
    const pre = (await bt(sw)).replace('•', '');
    note('T3.pre', { before, badge: pre });
    expect(before.red + before.yellow).toBeGreaterThan(0);
    px.statusBroken = true;
    // new review items the badge cannot see: upload more via injected captures
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) ids.push(await cc(sw, 'injectCapture', { seconds: 2 }));
    await cc(sw, 'drain');
    await waitFor(async () => (await Promise.all(ids.map(rowsFor))).every((n) => n === 1), 20_000, 'rows');
    await waitFor(async () => { const s = await svcStatus(); return s.needs_review.red + s.needs_review.yellow > before.red + before.yellow; }, 40_000, 'more reviews on service');
    const real = (await svcStatus()).needs_review;
    const health = await fetch(`${BASE}/v1/health`).then((r) => r.status);
    expect(health).toBe(200);
    const n500 = () => log.filter((l) => l.injected === 'status500').length;
    const prog: any[] = [];
    for (let i = 0; i < 4; i++) { await cc(sw, 'poll', true); prog.push({ failed_status_polls: n500(), badge: await bt(sw), alerts: Object.keys(await alertsOf(sw)) }); }
    note('T3.progress', prog);
    for (const x of prog) expect(x.alerts.includes('STATUS_UNAVAILABLE')).toBe(x.failed_status_polls >= 3);
    expect(await bt(sw)).toBe('ERR'); expect((await badge(sw)).color).toEqual(RED);
    expect(Object.keys(await alertsOf(sw))).toEqual(['STATUS_UNAVAILABLE']);
    await cc(sw, 'poll', true); await cc(sw, 'poll', true);
    expect((await spy(sw)).create.length).toBe(1);
    expect(await logCount(sw, 'notify STATUS_UNAVAILABLE')).toBe(1);
    const b = await badge(sw);
    note('T3.badge_broken', b); note('T3.real_vs_stale', { real, stale_note: b.title });
    const pop = await popupOf(ctx);
    await sleep(800);
    const svcLine = await pop.locator('#service').innerText();
    note('T3.popup_service', svcLine);
    expect(svcLine).toMatch(/last updated|stale|last known/i);
    // restore
    px.statusBroken = false;
    await cc(sw, 'poll', true);
    expect(Object.keys(await alertsOf(sw))).toEqual([]);
    await cc(sw, 'poll', true);
    expect(await logCount(sw, 'alert cleared STATUS_UNAVAILABLE')).toBe(1);
    const st = await svcStatus();
    const exp = st.needs_review.red > 0 ? String(st.needs_review.red) : String(st.needs_review.yellow);
    expect((await bt(sw)).replace('•', '')).toBe(exp);
    check('GET /v1/status after recovery', 'status', st);
    note('T3.recovered', { badge: await badge(sw), needs_review: st.needs_review });
  } finally { await ctx.close(); px.statusBroken = false; }
});

test('T4 dead letters from permanent 4xx (real 422 from F6 + injected 413) surfaced; not retried; Retry delivers', async () => {
  const { ctx, sw } = await launch();
  try {
    await cc(sw, 'poll', true);
    // real F6 rejection: corrupt a byte of the audio -> sha mismatch
    px.corrupt = true;
    const a = await cc(sw, 'injectCapture', { seconds: 2 });
    await cc(sw, 'drain');
    px.corrupt = false;
    const recA = (await outbox(sw)).find((r) => r.capture_id === a);
    note('T4.A', { state: recA.state, err: recA.last_error, posts: postsOf(a).map((x) => `${x.status}:${x.injected}`) });
    expect(recA.state).toBe('dead');
    const realErr = postsOf(a)[0].respBody;
    check('real F6 4xx body', 'error', realErr);
    expect(await bt(sw)).toBe('1!'); expect((await badge(sw)).color).toEqual(RED);
    px.postFail = { status: 413, code: 'TOO_LARGE' };
    const b = await cc(sw, 'injectCapture', { seconds: 2 });
    await cc(sw, 'drain');
    px.postFail = undefined;
    check('injected 413 body', 'error', postsOf(b)[0].respBody ?? { error: { code: 'TOO_LARGE', message: 'fault injection', retryable: false } });
    expect(await bt(sw)).toBe('2!');
    for (let i = 0; i < 3; i++) await cc(sw, 'drain');
    expect(postsOf(a).length).toBe(1); expect(postsOf(b).length).toBe(1);   // never retried on its own
    const notifs = (await spy(sw)).create; note('T4.notifications', notifs);
    expect(notifs.length).toBeGreaterThanOrEqual(2);
    const pop = await popupOf(ctx); await sleep(800);
    const dead = pop.locator('.dead');
    expect(await dead.count()).toBe(2);
    for (let i = 0; i < 2; i++) { await expect(dead.nth(i).getByRole('button', { name: 'Download WAV' })).toBeVisible(); await expect(dead.nth(i).getByRole('button', { name: 'Retry' })).toBeVisible(); }
    note('T4.popup_dead', await pop.locator('#outbox').innerText());
    // Retry both: the service accepts them (valid audio now)
    for (let i = 0; i < 2; i++) { await pop.locator('.dead').first().getByRole('button', { name: 'Retry' }).click(); await sleep(1500); }
    await waitFor(async () => (await rowsFor(a)) === 1 && (await rowsFor(b)) === 1, 20_000, 'retried rows');
    await sleep(500);
    expect((await outbox(sw)).filter((r) => [a, b].includes(r.capture_id)).map((r) => r.state)).toEqual(['done', 'done']);
    expect((await bt(sw)).replace('•', '')).not.toMatch(/!$/);
    note('T4.after_retry', await badge(sw));
  } finally { await ctx.close(); px.corrupt = false; px.postFail = undefined; }
});

test('T5 badge precedence through real transitions: ERR > N! > IN > review > idle', async () => {
  const { ctx, sw } = await launch();
  const seq: [string, string][] = [];
  const rec = async (label: string) => { const t = (await bt(sw)); seq.push([label, t]); return t; };
  try {
    await cc(sw, 'poll', true);
    const rv = (await svcStatus()).needs_review;
    const reviewTxt = String(rv.red > 0 ? rv.red : rv.yellow);
    expect(rv.red + rv.yellow).toBeGreaterThan(0);
    expect((await rec('disarmed, reviews exist')).replace('•', '')).toBe(reviewTxt);          // review (4) beats OFF
    const { p, tabId } = await openTab(ctx, sw);
    await cc(sw, 'arm', tabId); await sleep(800);
    expect((await rec('armed, reviews exist')).replace('•', '')).toBe(reviewTxt);           // review beats ON
    expect((await cc(sw, 'mark', 'hotkey')).phase).toBe('in');
    expect(await rec('in mark, reviews exist')).toBe('IN');                                  // IN (3) beats review (4)
    // dead letter while in-mark: N! (2) beats IN
    px.postFail = { status: 415, code: 'UNSUPPORTED_MEDIA' };
    const d = await cc(sw, 'injectCapture', { seconds: 1 }); await cc(sw, 'drain'); px.postFail = undefined;
    expect(await rec('in mark + dead')).toBe('1!');
    // outage while in mark + dead: ERR (1) beats N!
    kill9(); await sleep(300);
    const q = await cc(sw, 'injectCapture', { seconds: 1 });
    for (let i = 0; i < 3; i++) { await cc(sw, 'drain'); }
    await waitFor(async () => 'SERVICE_UNREACHABLE' in (await alertsOf(sw)), 15_000);
    expect(await rec('in mark + dead + unreachable')).toBe('ERR');
    // mark out while ERR: must stay ERR (mark-out must not paint over it)
    const out = await cc(sw, 'mark', 'hotkey'); expect(out.phase).toBe('out');
    expect(await rec('after mark-out during outage')).toBe('ERR');
    // recovery: ERR clears, N! (still unacknowledged) shows; then acknowledge -> review
    await startService(); await cc(sw, 'poll', true); await cc(sw, 'drain');
    await waitFor(async () => !('SERVICE_UNREACHABLE' in (await alertsOf(sw))), 20_000);
    await waitFor(async () => (await outbox(sw)).filter((r) => r.state === 'pending' || r.state === 'uploading').length === 0, 20_000, 'queue drained');
    await cc(sw, 'poll', true);
    expect(await rec('recovered, dead unacked')).toBe('1!');
    await cc(sw, 'acknowledge', d);
    const fin = (await rec('dead acknowledged')).replace('•', '');
    const rv2 = (await svcStatus()).needs_review;
    expect(fin).toBe(String(rv2.red > 0 ? rv2.red : rv2.yellow));
    expect(await rowsFor(q)).toBe(1);
    note('T5.sequence', seq);
    await p.close();
  } finally { await ctx.close(); px.postFail = undefined; note('T5.sequence_partial', seq); }
});

test('T6 SW killed mid-queue (A done, B mid-upload, C pending): nothing lost or duplicated, order kept', async () => {
  const { ctx, sw } = await launch();
  try {
    await cc(sw, 'poll', true);
    // A uploaded normally
    const t0 = Date.now() - 3000;
    const A = await cc(sw, 'injectCapture', { seconds: 2, created_at: t0 });
    await cc(sw, 'drain');
    await waitFor(async () => (await rowsFor(A)) === 1);
    // B stalls mid-flight, C queued behind it
    px.stall = true; px.stalled = false;
    const B = await cc(sw, 'injectCapture', { seconds: 2, created_at: t0 + 1000 });
    const C = await cc(sw, 'injectCapture', { seconds: 2, created_at: t0 + 2000 });
    void cc(sw, 'drain').catch(() => undefined);
    await waitFor(async () => px.stalled, 15_000, 'B mid-upload');
    const page2 = await ctx.newPage();
    const cdp = await ctx.newCDPSession(page2);
    await cdp.send('ServiceWorker.enable'); await cdp.send('ServiceWorker.stopAllWorkers');
    px.stallRelease?.(); px.stall = false;
    const woke = ctx.waitForEvent('serviceworker', { timeout: 10_000 }).catch(() => undefined);
    await page2.goto(`chrome-extension://${EXT_ID}/popup.html`);
    const sw2 = (await woke) ?? ctx.serviceWorkers()[0];
    // alarm-driven recovery takes up to 60 s; the SW start itself must also schedule one. Give it the real alarm time.
    const t1 = Date.now();
    await waitFor(async () => (await outbox(sw2)).filter((r) => [A, B, C].includes(r.capture_id)).every((r) => r.state === 'done'), 120_000, 'all done');
    note('T6.extlog', await sw2.evaluate(async () => (((await chrome.storage.local.get('log')).log ?? []) as any[]).map((l) => `${l.t ?? l.ts ?? ''} ${l.msg} ${l.capture_id?.slice(-6) ?? ''}`)));
    note('T6.recovery_ms', Date.now() - t1);
    expect([await rowsFor(A), await rowsFor(B), await rowsFor(C)]).toEqual([1, 1, 1]);
    const accepted = log.filter((l) => l.method === 'POST' && l.url === '/v1/captures' && [A, B, C].includes(l.id!) && (l.status === 202 || l.status === 200));
    note('T6.accepted_order', accepted.map((l) => [l.id === A ? 'A' : l.id === B ? 'B' : 'C', l.status]));
    expect(accepted.filter((l) => l.status === 202).map((l) => l.id)).toEqual([A, B, C]);
    expect(await sw2.evaluate(async () => (await chrome.storage.local.get('lastAlert')).lastAlert)).toBeUndefined();
  } finally { await ctx.close(); px.stall = false; }
});

test('T7 Chrome restart with pending records: delivered once on the next start (service was down)', async () => {
  const userDir = mkdtempSync(join(tmpdir(), 'f9it-restart-'));
  let ids: string[] = [];
  kill9(); await sleep(300);
  {
    const { ctx, sw } = await launch(userDir);
    try { for (let i = 0; i < 3; i++) ids.push(await cc(sw, 'injectCapture', { seconds: 1, created_at: Date.now() - 3000 + i * 500 })); await cc(sw, 'drain'); expect((await outbox(sw)).every((r) => r.state === 'pending')).toBe(true); }
    finally { await ctx.close(); }
  }
  await startService();
  const { ctx, sw } = await launch(userDir);
  try {
    const t0 = Date.now();
    await waitFor(async () => (await Promise.all(ids.map(rowsFor))).every((n) => n === 1), 120_000, 'delivered after restart');
    note('T7.delivery_ms_after_start', Date.now() - t0);
    await sleep(1500);
    expect(await Promise.all(ids.map(rowsFor))).toEqual([1, 1, 1]);
    expect(ids.every((i) => postsOf(i).filter((x) => x.status === 202).length === 1)).toBe(true);
  } finally { await ctx.close(); }
});

test('T8 every captured payload validates against contracts/schemas', async () => {
  // meta of every POST the extension sent
  const posts = log.filter((l) => l.method === 'POST' && l.url === '/v1/captures' && l.reqMeta);
  expect(posts.length).toBeGreaterThan(5);
  const seen = new Set<string>();
  for (const l of posts) { if (seen.has(l.id!)) continue; seen.add(l.id!); expect(check(`meta ${l.id!.slice(0, 8)}`, 'capture-meta', l.reqMeta), JSON.stringify(schemaChecks.at(-1))).toBe(true); }
  for (const l of log.filter((x) => x.respBody?.error)) check(`error body ${l.status} ${l.url}`, 'error', l.respBody);
  for (const l of log.filter((x) => x.url === '/v1/status' && x.status === 200 && x.respBody)) check('GET /v1/status as received', 'status', l.respBody);
  for (const c of await svcCaptures()) check(`capture ${c.capture_id.slice(0, 8)}`, 'capture', c);
  const bad = schemaChecks.filter((c) => !c.ok);
  note('T8.schema_checks', { total: schemaChecks.length, failed: bad });
  expect(bad).toEqual([]);
});
