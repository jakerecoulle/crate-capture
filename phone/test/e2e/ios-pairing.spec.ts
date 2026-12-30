// #165: on iOS, pairing happens inside the installed (Home Screen) app. Chromium stands in for
// Safari here: an iPhone user agent, and `navigator.standalone` set the way iOS sets it. A real
// iPhone check is still needed (see the PR).
import { writeFileSync } from 'node:fs';
import { chromium, devices, expect, test, type Browser, type Page } from '@playwright/test';
import QRCode from 'qrcode';
import { guard, log, newMac, pairingCode, pairUrl, type Mac } from './helpers';

const BASE = 'http://127.0.0.1:47910';
const IPHONE = devices['iPhone 13'];
const STEPS = ['Share ▸ Add to Home Screen', 'Open Crate Drop', 'Tap Pair and scan the QR on your Mac'];

/** A one-frame Y4M (looped by Chromium's fake camera) showing a QR code for `text`. */
function qrY4m(text: string, path: string) {
  const W = 640, H = 480;
  const qr = QRCode.create(text, { errorCorrectionLevel: 'M' });
  const n = qr.modules.size, quiet = 4, px = Math.floor(Math.min(W, H) / (n + 2 * quiet));
  const ox = Math.floor((W - (n + 2 * quiet) * px) / 2), oy = Math.floor((H - (n + 2 * quiet) * px) / 2);
  const y = Buffer.alloc(W * H, 235);
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
    if (!qr.modules.get(r, c)) continue;
    for (let dy = 0; dy < px; dy++) {
      const row = (oy + (r + quiet) * px + dy) * W + ox + (c + quiet) * px;
      y.fill(16, row, row + px);
    }
  }
  const uv = Buffer.alloc((W / 2) * (H / 2) * 2, 128);
  writeFileSync(path, Buffer.concat([Buffer.from(`YUV4MPEG2 W${W} H${H} F30:1 Ip A1:1 C420jpeg\nFRAME\n`), y, uv]));
}

async function iphone(browser: Browser, opts: { standalone: boolean; noBarcodeDetector?: boolean }): Promise<Page> {
  const ctx = await browser.newContext({ ...IPHONE, baseURL: BASE, permissions: ['camera', 'microphone'] });
  await ctx.addInitScript(([standalone, noBD]) => {
    Object.defineProperty(Navigator.prototype, 'standalone', { get: () => standalone, configurable: true });
    if (noBD) delete (window as unknown as { BarcodeDetector?: unknown }).BarcodeDetector; // iOS has none
  }, [opts.standalone, !!opts.noBarcodeDetector] as const);
  return ctx.newPage();
}

let mac: Mac;
test.beforeEach(async ({ request }) => {
  await request.post('/__test/reset');
  mac = await newMac(request);
});

test('iOS Safari: a pair link shows the install steps and does not claim', async ({ browser, request }) => {
  const page = await iphone(browser, { standalone: false });
  const g = guard(page, () => [mac.k]);
  const code = await pairingCode(request, mac);
  await page.goto(pairUrl(code, mac));
  await expect(page.getByRole('heading', { name: 'Add it to your Home Screen first' })).toBeVisible();
  await expect(page.locator('#install-steps li')).toHaveText(STEPS);
  expect(new URL(page.url()).hash).toBe('');
  expect((await log(request)).some((e) => e.includes('/v1/pair/claim'))).toBe(false);
  await page.goto('/'); // the plain URL in Safari says the same
  await expect(page.locator('#install-steps li')).toHaveText(STEPS);
  g.check();
  await page.context().close();
});

test('iOS Home Screen app: a pair link claims, and the app offers Pair', async ({ browser, request }) => {
  const page = await iphone(browser, { standalone: true });
  const g = guard(page, () => [mac.k]);
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Pair', exact: true })).toBeVisible();
  const code = await pairingCode(request, mac);
  await page.goto(pairUrl(code, mac));
  await page.locator('#pair-go').click();
  await expect(page.getByRole('heading', { name: 'Paired with Studio Mac' })).toBeVisible();
  await expect(page.locator('#pair-done-sub')).toHaveText('Tap Start recording.');
  g.check();
  await page.context().close();
});

for (const engine of ['jsQR', 'BarcodeDetector'] as const) {
  test(`iOS Home Screen app: Pair → camera scan (${engine}) → claim`, async ({ request }, info) => {
    const code = await pairingCode(request, mac);
    const y4m = info.outputPath('qr.y4m');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(info.outputDir, { recursive: true });
    qrY4m(`${BASE}${pairUrl(code, mac)}`, y4m);
    const browser = await chromium.launch({
      args: ['--mute-audio', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-video-capture=${y4m}`],
    });
    try {
      const page = await iphone(browser, { standalone: true, noBarcodeDetector: engine === 'jsQR' });
      if (engine === 'BarcodeDetector') {
        await page.goto('/');
        const has = await page.evaluate(async () => {
          const BD = (window as unknown as { BarcodeDetector?: { getSupportedFormats(): Promise<string[]> } }).BarcodeDetector;
          return !!BD && (await BD.getSupportedFormats()).includes('qr_code');
        });
        test.skip(!has, 'no BarcodeDetector with qr_code in this Chromium build');
      }
      const g = guard(page, () => [mac.k]);
      await page.goto('/');
      await page.getByRole('button', { name: 'Pair', exact: true }).click();
      await expect(page.locator('#scan')).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Pair with Studio Mac' })).toBeVisible({ timeout: 15_000 });
      await expect(page.locator('#pair-code')).toContainText(`${code.slice(0, 3)}-${code.slice(3)}`);
      await page.locator('#pair-go').click();
      await expect(page.getByRole('heading', { name: 'Paired with Studio Mac' })).toBeVisible();
      await page.getByRole('link', { name: 'Start recording' }).click();
      await expect(page.locator('#send-to option')).toHaveText(['Studio Mac']);
      // the camera is off again
      expect(await page.evaluate(() => (document.getElementById('scan-video') as HTMLVideoElement).srcObject)).toBeNull();
      g.check();
    } finally {
      await browser.close();
    }
  });
}

test('a QR that is not a pair link is refused', async ({ request }, info) => {
  const { mkdirSync } = await import('node:fs');
  mkdirSync(info.outputDir, { recursive: true });
  const y4m = info.outputPath('qr.y4m');
  qrY4m('https://example.com/not-ours', y4m);
  const browser = await chromium.launch({
    args: ['--mute-audio', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-video-capture=${y4m}`],
  });
  try {
    const page = await iphone(browser, { standalone: true, noBarcodeDetector: true });
    await page.goto('/');
    await page.getByRole('button', { name: 'Pair', exact: true }).click();
    await expect(page.locator('#scan-msg')).toHaveText("That QR code isn't a Crate Capture pairing code.", { timeout: 15_000 });
    expect((await log(request)).some((e) => e.includes('/v1/pair/claim'))).toBe(false);
  } finally {
    await browser.close();
  }
});
