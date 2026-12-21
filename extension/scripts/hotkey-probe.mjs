// Manual probe: does the Alt+Shift+S command alone (no action click, no allowlist flag) start tab capture?
// Usage: node scripts/hotkey-probe.mjs [seconds]  — then press Alt+Shift+S in the Chromium window (twice: in, out).
// Prints the extension's log entries as they appear.
import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const EXT = resolve(import.meta.dirname, '../.output/chrome-mv3');
const seconds = Number(process.argv[2] ?? 60);
const server = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(`<!doctype html><title>S3 hotkey probe</title><button id=b>play</button><script>
    const ctx = new AudioContext(); const o = ctx.createOscillator(); const g = ctx.createGain();
    g.gain.value = 0.05; o.connect(g).connect(ctx.destination); o.start();
    document.getElementById('b').onclick = () => ctx.resume();
  </script>`);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const ctx = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), 's3-hotkey-')), {
  channel: 'chromium',
  headless: false,
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--autoplay-policy=no-user-gesture-required'],
});
const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
const page = ctx.pages()[0] ?? (await ctx.newPage());
await page.goto(`http://127.0.0.1:${server.address().port}/`);
await page.bringToFront();
console.log('READY: press Alt+Shift+S in the Chromium window');
let seen = 0;
const until = Date.now() + seconds * 1000;
while (Date.now() < until) {
  const log = await sw.evaluate(async () => (await chrome.storage.local.get('log')).log ?? []);
  for (const e of log.slice(seen)) console.log(JSON.stringify(e));
  seen = log.length;
  if (log.some((e) => e.msg === 'captured' || e.msg === 'SILENT_CAPTURE')) break;
  await new Promise((r) => setTimeout(r, 500));
}
await ctx.close();
server.close();
