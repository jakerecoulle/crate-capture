// Local-network-access probe: POST to http://127.0.0.1 from the SW and the offscreen doc.
// Usage: node scripts/lna-probe.mjs <built-extension-dir>   (build the no-host variant with S3_NO_HOST=1 wxt build)
import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const EXT = resolve(process.argv[2] ?? '.output/chrome-mv3');
const hits = [];
const server = createServer((req, res) => {
  let n = 0;
  req.on('data', (c) => (n += c.length));
  req.on('end', () => {
    if (req.method !== 'GET') hits.push({ method: req.method, url: req.url, origin: req.headers.origin, pna: req.headers['access-control-request-private-network'], bytes: n });
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<title>lna</title><script>const c=new AudioContext();const o=c.createOscillator();o.connect(c.destination);o.start()</script>');
    }
    res.writeHead(200, { 'content-type': 'text/plain' }); // deliberately no CORS headers
    res.end('ok');
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const ctx = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), 's3-lna-')), {
  channel: 'chromium', headless: true, ignoreDefaultArgs: ['--mute-audio'],
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--allowlisted-extension-id=kgbhjcpfldnmldjocipmbjbfhdpebhef', '--autoplay-policy=no-user-gesture-required'],
});
const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
const page = ctx.pages()[0] ?? (await ctx.newPage());
await page.goto(base + '/');
const tabId = await sw.evaluate(async () => (await chrome.tabs.query({ active: true }))[0].id);
const manifestHosts = await sw.evaluate(() => chrome.runtime.getManifest().host_permissions);
const swProbe = await sw.evaluate(async (u) => {
  try {
    const r = await fetch(u, { method: 'POST', body: 'ping-from-sw', headers: { 'content-type': 'text/plain' } });
    return { ok: r.ok, status: r.status };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}, base + '/probe');
await sw.evaluate((u) => globalThis.__cc.setService(u), base);
const arm = await sw.evaluate((id) => globalThis.__cc.arm(id), tabId);
await sw.evaluate(() => globalThis.__cc.mark('hotkey'));
await page.waitForTimeout(500);
const out = await sw.evaluate(() => globalThis.__cc.mark('hotkey'));
await sw.evaluate(() => globalThis.__cc.drain());
const rec = (await sw.evaluate(() => globalThis.__cc.outbox())).find((r) => r.capture_id === out.capture_id);
console.log(JSON.stringify({ chromium: ctx.browser()?.version(), manifestHosts, swProbe, armOk: arm.ok, upload: { state: rec?.state, last_error: rec?.last_error }, serverSaw: hits }, null, 2));
await ctx.close();
server.close();
