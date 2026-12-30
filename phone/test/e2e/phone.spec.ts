// Phone PWA end to end on mobile Chromium against test/fake-relay.mjs (port 47910).
import { expect, test, type Page } from '@playwright/test';
import {
  ack, audioFile, decryptStored, guard, lastDropId, log, newMac, pair, pairingCode, pickFile, recordStatuses, type Mac,
} from './helpers';

const MiB = 1024 * 1024;
const OFFLINE = 'Sent. Your Mac is offline. It drops in when Live opens with Crate Capture';
const say = (page: Page) => page.locator('#status-say');

let mac: Mac;
let g: ReturnType<typeof guard>;

test.beforeEach(async ({ request, page }) => {
  await request.post('/__test/reset');
  mac = await newMac(request);
  g = guard(page, () => [mac?.k]);
});
test.afterEach(() => g.check());

test('pair, pick a file, upload encrypted, statuses through placed', async ({ page, request }) => {
  await pair(page, request, mac, 'Jo’s Pixel');
  await expect(page.locator('#send-to')).toHaveValue(mac.mac_id);
  const said = await recordStatuses(page);
  await pickFile(page, audioFile(2 * MiB + 4321));
  await expect(say(page)).toHaveText('Your Mac is getting it…');
  const id = await lastDropId(request);
  await ack(request, id, { status: 'placed', track_number: 7, track_name: 'Voice memo', bar: 33 });
  await expect(say(page)).toHaveText('On track 7 · bar 33 ✓');

  const seen = await said();
  expect(seen.some((s) => /^Uploading… \d+%$/.test(s)), seen.join(' | ')).toBe(true);
  expect(seen.indexOf('Your Mac is getting it…')).toBeLessThan(seen.indexOf('On track 7 · bar 33 ✓'));
  const entries = await log(request);
  expect(entries.filter((e) => /^PUT \/v1\/drops\/[^/]+\/chunks\/\d+ 200$/.test(e))).toHaveLength(3);

  // Sent list shows it, and survives a reload (re-checked on open).
  await page.reload();
  await expect(page.locator('#sent li').first()).toContainText('Voice memo.m4a');
  await expect(page.locator('#sent li').first()).toContainText('On track 7 · bar 33 ✓');
});

test('the relay holds only ciphertext that the Mac can decrypt to the exact file', async ({ page, request }) => {
  await request.post(`/__test/macs/${mac.mac_id}/online`, { data: { online: false } });
  await pair(page, request, mac);
  const file = audioFile(MiB + 17, 'Idea 4.wav', 'audio/wav');
  await pickFile(page, file);
  await expect(say(page)).toHaveText(OFFLINE);
  const id = await lastDropId(request);
  const { meta, audio, n, bytes } = await decryptStored(request, id, mac.k);
  expect(n).toBe(2);
  expect(bytes).toBe(file.buffer.length + 2 * 16);
  expect(audio.equals(file.buffer)).toBe(true);
  expect(meta).toMatchObject({ title: 'Idea 4.wav', mime: 'audio/wav', bytes: file.buffer.length, n: 2 });
  const raw = await (await request.get(`/__test/drops/${id}`)).json();
  expect(JSON.stringify(raw)).not.toContain('Idea 4');
});

test('offline Mac: held, then delivered when Live opens; Sent list re-checks on open', async ({ page, request }) => {
  await request.post(`/__test/macs/${mac.mac_id}/online`, { data: { online: false } });
  await pair(page, request, mac);
  await pickFile(page, audioFile(300_000));
  await expect(say(page)).toHaveText(OFFLINE);
  await expect(page.locator('#mac-led')).toHaveClass(/off/);

  await request.post(`/__test/macs/${mac.mac_id}/online`, { data: { online: true } });
  await expect(say(page)).toHaveText('Your Mac is getting it…'); // 2 s poll
  await expect(page.locator('#mac-led')).not.toHaveClass(/off/);

  const id = await lastDropId(request);
  await ack(request, id, { status: 'waiting' });
  await expect(say(page)).toHaveText('Waiting on your Mac: press Drop in');

  // Close the app; the Mac places it meanwhile; reopening shows the result.
  await page.goto('about:blank');
  await ack(request, id, { status: 'duplicate', track_number: 3, bar: 9 });
  await page.goto('/');
  await expect(page.locator('#sent li').first()).toContainText('On track 3 · bar 9 ✓');
});

test('401: this phone was unpaired', async ({ page, request }) => {
  await pair(page, request, mac);
  await request.post(`/__test/macs/${mac.mac_id}/revoke`);
  await pickFile(page, audioFile(1000));
  await expect(say(page)).toHaveText('This phone was unpaired');
  await expect(page.locator('#send-to option')).toHaveText([`${mac.mac_name} (unpaired)`]);
  await expect(page.locator('#rec')).toBeDisabled();
  await expect(page.locator('#forget-mac')).toBeVisible();
  await page.reload();
  await expect(say(page)).toHaveText('This phone was unpaired');
  await page.locator('#forget-mac').click();
  await expect(page.getByRole('heading', { name: 'Pair your phone' })).toBeVisible();
});

test('resume: an interrupted upload sends only the missing chunks after Retry', async ({ page, request }) => {
  await pair(page, request, mac);
  // Chunk 1's connection drops on every try (Chromium may also re-send once on a reset socket).
  await request.post('/__test/fault', { data: { path: '^PUT /v1/drops/.*/chunks/1$', times: 100, status: 'drop' } });
  const file = audioFile(3 * MiB - 5);
  await pickFile(page, file);
  await expect(say(page)).toHaveText('Upload stopped at 33%. Retry');
  await expect(page.locator('#sent li').first().getByRole('button', { name: 'Retry' })).toBeVisible();
  await request.post('/__test/fault/clear'); // network is back
  await page.locator('#status-retry').click();
  await expect(say(page)).toHaveText('Your Mac is getting it…');

  const entries = await log(request);
  const chunkPuts = entries.filter((e) => /^PUT \/v1\/drops\/[^/]+\/chunks\/\d+ 200$/.test(e));
  expect(chunkPuts.map((e) => e.split(' ')[1].split('/').at(-1))).toEqual(['0', '1', '2']); // 0 not re-sent
  expect(entries.filter((e) => /^PUT \/v1\/drops\/[^/]+ 200$/.test(e))).toHaveLength(2);
  const { audio } = await decryptStored(request, await lastDropId(request), mac.k);
  expect(audio.equals(file.buffer)).toBe(true);
});

test('resume: closing the app mid-upload resumes on the next open', async ({ page, request }) => {
  await pair(page, request, mac);
  await request.post('/__test/fault', { data: { path: '^PUT /v1/drops/.*/chunks/2$', times: 1, status: 'delay', ms: 30_000 } });
  const file = audioFile(4 * MiB);
  await pickFile(page, file);
  await expect(say(page)).toHaveText('Uploading… 50%');
  await page.reload(); // the app is closed while chunk 2 hangs
  await expect(say(page)).toHaveText('Your Mac is getting it…');
  const { audio } = await decryptStored(request, await lastDropId(request), mac.k);
  expect(audio.equals(file.buffer)).toBe(true);
  expect((await log(request)).filter((e) => /chunks\/[01] 200$/.test(e))).toHaveLength(2); // 0 and 1 sent once
});

test('relay errors: RELAY_FULL can be retried, TOO_LARGE cannot', async ({ page, request }) => {
  await pair(page, request, mac);
  await request.post('/__test/relay-full', { data: { on: true } });
  await pickFile(page, audioFile(5000));
  await expect(say(page)).toHaveText('Your Mac has 2 GB waiting already');
  await request.post('/__test/relay-full', { data: { on: false } });
  await page.locator('#status-retry').click();
  await expect(say(page)).toHaveText('Your Mac is getting it…');

  await request.post('/__test/fault', { data: { path: '^PUT /v1/drops/[^/]+$', times: 1, status: 413, code: 'TOO_LARGE' } });
  await pickFile(page, audioFile(5000, 'big.m4a'));
  await expect(say(page)).toHaveText('Too big to send: 100 MB max per drop');
  await expect(page.locator('#status-retry')).toBeHidden();
});

test('device failure shows the reason; Retry re-queues the same drop', async ({ page, request }) => {
  await pair(page, request, mac);
  await pickFile(page, audioFile(5000));
  await expect(say(page)).toHaveText('Your Mac is getting it…');
  const id = await lastDropId(request);
  await ack(request, id, { status: 'failed', code: 'BAD_AUDIO', message: "Couldn't read that audio" });
  await expect(say(page)).toHaveText("Live couldn't add it: Couldn't read that audio. Retry");
  await page.locator('#status-retry').click();
  await expect(say(page)).toHaveText('Your Mac is getting it…');
  expect(await lastDropId(request)).toBe(id);
  expect(await log(request)).toContain(`POST /v1/drops/${id}/retry 200`);
});

test('record with the fake mic (muted) and send as webm/opus', async ({ page, request }) => {
  await pair(page, request, mac);
  await page.locator('#rec').click();
  await expect(say(page)).toHaveText('Recording…');
  await expect(page.locator('#timer')).toBeVisible();
  await page.waitForTimeout(1500);
  await page.locator('#rec').click();
  await expect(say(page)).toHaveText('Your Mac is getting it…');
  const { meta, audio } = await decryptStored(request, await lastDropId(request), mac.k);
  expect(meta.mime).toBe('audio/webm');
  expect(meta.title).toMatch(/^Phone memo \d{4}-\d\d-\d\d \d\d\.\d\d\.\d\d\.webm$/);
  expect(audio.length).toBeGreaterThan(1000);
  expect(audio.subarray(0, 4).toString('hex')).toBe('1a45dfa3'); // EBML header
});

test('two Macs: Send to picks where it goes', async ({ page, request }) => {
  const mac2 = await newMac(request, 'Bedroom Mac');
  g = guard(page, () => [mac.k, mac2.k]);
  await pair(page, request, mac);
  await pair(page, request, mac2);
  await expect(page.locator('#send-to option')).toHaveText(['Studio Mac', 'Bedroom Mac']);
  await expect(page.locator('#send-to')).toHaveValue(mac2.mac_id);
  await page.locator('#send-to').selectOption(mac.mac_id);
  await pickFile(page, audioFile(2000, 'for-studio.m4a'));
  await expect(say(page)).toHaveText('Your Mac is getting it…');
  const { meta } = await decryptStored(request, await lastDropId(request), mac.k); // Studio Mac's key
  expect(meta.title).toBe('for-studio.m4a');
  await page.reload();
  await expect(page.locator('#send-to')).toHaveValue(mac.mac_id);
});

test('typed code without the key says to scan the QR, and burns nothing', async ({ page, request }) => {
  const code = await pairingCode(request, mac);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Pair your phone' })).toBeVisible();
  await page.getByLabel('Or type the code').fill(`${code.slice(0, 3)}-${code.slice(3)}`);
  await page.locator('#code-form').getByRole('button', { name: 'Pair' }).click();
  await expect(page.locator('#pair-err')).toContainText('scan the QR to pair');
  expect((await log(request)).some((e) => e.includes('/v1/pair/claim'))).toBe(false);
  // The same code still works from the QR.
  await page.goto(`/p#c=${code}&k=${mac.k}&m=Studio%20Mac`);
  await page.getByRole('button', { name: 'Pair', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Paired with Studio Mac' })).toBeVisible();
});

test('a used or expired code says so', async ({ page }) => {
  await page.goto(`/p#c=K7Q4MZ&k=${mac.k}&m=Studio%20Mac`);
  await page.getByRole('button', { name: 'Pair', exact: true }).click();
  await expect(page.locator('#pair-err')).toHaveText('That code expired or was already used. Make a new one on your Mac.');
});

test('installable: manifest with share target, service worker, Android share sheet drop', async ({ page, request }) => {
  await pair(page, request, mac);
  const manifest = await (await request.get('/manifest.webmanifest')).json();
  expect(manifest.share_target).toMatchObject({ action: '/share', method: 'POST', enctype: 'multipart/form-data' });
  expect(manifest.icons.map((i: { sizes: string }) => i.sizes)).toEqual(expect.arrayContaining(['192x192', '512x512']));
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  await page.reload();
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
  // What Android does from the share sheet: POST multipart to /share (the SW answers it).
  const status = await page.evaluate(async () => {
    const fd = new FormData();
    fd.append('audio', new File([new Uint8Array(4096).fill(7)], 'Shared memo.m4a', { type: 'audio/mp4' }));
    const r = await fetch('/share', { method: 'POST', body: fd, redirect: 'manual' });
    return r.type === 'opaqueredirect' ? 303 : r.status;
  });
  expect(status).toBe(303);
  await page.goto('/?shared=1');
  await expect(page.locator('#sent li').first()).toContainText('Shared memo.m4a');
  await expect(say(page)).toHaveText('Your Mac is getting it…');
  expect(new URL(page.url()).search).toBe('');
  const { audio } = await decryptStored(request, await lastDropId(request), mac.k);
  expect(audio.equals(Buffer.alloc(4096, 7))).toBe(true);
});
