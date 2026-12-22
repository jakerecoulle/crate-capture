// F3b bench probe: real tab capture of a real page (default https://samplette.io/) in a THROWAWAY profile.
// Never uses the user's Chrome profile. Usage (from extension/, after `npx wxt build`):
//   node scripts/f3b-real-chrome-probe.mjs [url]
// env: CHANNEL=chrome (installed Google Chrome; extension loaded over CDP Extensions.loadUnpacked) | chromium
//      HEADED=1, CLICK=x,y (click to start playback; 639,223 = Samplette's YouTube play button at 1280x720)
//      ARMFIRST=1 (arm, then start playback), LOAD_AFTER=1 (Chrome only: page loaded and playing before the
//      extension is installed), REARM=n (re-arm n times before marking)
import { chromium } from '@playwright/test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const EXT = resolve('.output/chrome-mv3');
const ID = 'kgbhjcpfldnmldjocipmbjbfhdpebhef';
const url = process.argv[2] ?? 'https://samplette.io/';
const chrome_ = process.env.CHANNEL === 'chrome';
const ctx = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), 'f3b-probe-')), {
  channel: chrome_ ? 'chrome' : 'chromium',
  headless: process.env.HEADED !== '1',
  ignoreDefaultArgs: ['--mute-audio', '--disable-extensions'],
  args: [
    ...(chrome_ ? ['--enable-unsafe-extension-debugging'] : [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`]),
    '--autoplay-policy=no-user-gesture-required',
    `--allowlisted-extension-id=${ID}`,
  ],
});
const page = ctx.pages()[0] ?? (await ctx.newPage());
const load = async () => {
  if (chrome_) console.log('loadUnpacked', await (await ctx.browser().newBrowserCDPSession()).send('Extensions.loadUnpacked', { path: EXT }));
};
const click = async () => {
  if (!process.env.CLICK) return;
  const [x, y] = process.env.CLICK.split(',').map(Number);
  await page.mouse.click(x, y);
  await page.waitForTimeout(4000);
};
if (!process.env.LOAD_AFTER) await load();
await page.goto(url, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(6000);
if (!process.env.ARMFIRST) await click();
if (process.env.LOAD_AFTER) await load();
const ext = await ctx.newPage();
await ext.goto(`chrome-extension://${ID}/popup.html`);
const bg = (m) => ext.evaluate((m) => chrome.runtime.sendMessage({ target: 'background', ...m }), m);
const ev = (f, a) => ext.evaluate(f, a);
await ev(() => chrome.storage.local.set({ serviceBase: 'http://127.0.0.1:9' }));
await page.bringToFront();
const tabId = await ev(async () => {
  const me = await chrome.tabs.getCurrent();
  return (await chrome.tabs.query({})).find((t) => t.id !== me.id)?.id;
});
const audible = () => ev((id) => chrome.tabs.get(id).then((t) => t.audible), tabId);
console.log('browser', ctx.browser()?.version(), 'audible before arm', await audible());
const arm = await bg({ type: 'arm', tabId });
console.log('arm', JSON.stringify({ ok: arm.ok, error: arm.error, sampleRate: arm.sampleRate, input: arm.input }));
for (let i = 0; i < Number(process.env.REARM ?? 0); i++) console.log('rearm', (await bg({ type: 'arm', tabId })).ok);
if (process.env.ARMFIRST) await click();
await page.waitForTimeout(4000);
const st = await bg({ type: 'status' });
console.log('input after 4 s', JSON.stringify(st.status.input), 'alerts', JSON.stringify(st.alerts.map((a) => a.code)));
console.log('in', (await bg({ type: 'mark' }))?.phase);
await page.waitForTimeout(3000);
const out = await bg({ type: 'mark' });
console.log('out', JSON.stringify({ peak: out.peak, emptyQuanta: out.emptyQuanta, alert: out.alert?.code, seconds: out.seconds, error: out.error }));
console.log('audible after', await audible());
await ctx.close();
