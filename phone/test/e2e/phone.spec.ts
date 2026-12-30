// Phone PWA end to end on mobile Chromium against test/fake-relay.mjs (port 47910).
import { randomBytes } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import {
  ack, audioFile, countDecodes, decryptStored, guard, junkFile, wav, wavOf, lastDropId, log, newMac, pair, pairingCode, pickFile, recordStatuses, type Mac,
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
  await ack(request, id, { status: 'placed', track_number: 7, bar: 33 }); // rule 9: no names
  await expect(say(page)).toHaveText('On track 7 · bar 33 ✓');

  const seen = await said();
  expect(seen.some((s) => /^Uploading… \d+%$/.test(s)), seen.join(' | ')).toBe(true);
  expect(seen.indexOf('Your Mac is getting it…')).toBeLessThan(seen.indexOf('On track 7 · bar 33 ✓'));
  const entries = await log(request);
  expect(entries.filter((e) => /^PUT \/v1\/drops\/[^/]+\/chunks\/\d+ 200$/.test(e))).toHaveLength(3);

  // Sent list shows it, and survives a reload (re-checked on open).
  await page.reload();
  await expect(page.locator('#sent li').first()).toContainText('Voice memo.wav');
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
  expect(meta.created_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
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
  await expect(say(page)).toHaveText("Your Mac's inbox is full. Open Live with Crate Capture so it can empty, then try again.");
  await request.post('/__test/relay-full', { data: { on: false } });
  await page.locator('#status-retry').click();
  await expect(say(page)).toHaveText('Your Mac is getting it…');

  await request.post('/__test/fault', { data: { path: '^PUT /v1/drops/[^/]+$', times: 1, status: 413, code: 'TOO_LARGE' } });
  await pickFile(page, audioFile(5000, 'big.m4a'));
  await expect(say(page)).toHaveText('Too big to send: 100 MB max per drop');
  await expect(page.locator('#status-retry')).toBeHidden();
});

test('retryable device failure: Retry re-pushes the same drop', async ({ page, request }) => {
  await pair(page, request, mac);
  await pickFile(page, audioFile(5000));
  await expect(say(page)).toHaveText('Your Mac is getting it…');
  const id = await lastDropId(request);
  await ack(request, id, { status: 'failed', code: 'LIVE_BUSY', message: 'Live is busy', retryable: true });
  await expect(say(page)).toHaveText("Live couldn't add it: Live is busy. Retry");
  await page.locator('#status-retry').click();
  await expect(say(page)).toHaveText('Your Mac is getting it…');
  expect(await lastDropId(request)).toBe(id);
  expect(await log(request)).toContain(`POST /v1/drops/${id}/retry 200`);
});

test('non-retryable device failure: reason shown, no Retry', async ({ page, request }) => {
  await pair(page, request, mac);
  await pickFile(page, audioFile(5000));
  await expect(say(page)).toHaveText('Your Mac is getting it…');
  const id = await lastDropId(request);
  await ack(request, id, { status: 'failed', code: 'BAD_AUDIO', message: "Couldn't read that audio", retryable: false });
  await expect(say(page)).toHaveText("Live couldn't add it: Couldn't read that audio");
  await expect(page.locator('#status-retry')).toBeHidden();
  await expect(page.locator('#sent li').first().getByRole('button', { name: 'Retry' })).toHaveCount(0);
});

test('record with the fake mic (muted): sent as 16-bit WAV', async ({ page, request }) => {
  await pair(page, request, mac);
  await page.locator('#rec').click();
  await expect(say(page)).toHaveText('Recording…');
  await expect(page.locator('#timer')).toBeVisible();
  await page.waitForTimeout(1500);
  await page.locator('#rec').click();
  await expect(say(page)).toHaveText('Your Mac is getting it…');
  const { meta, audio } = await decryptStored(request, await lastDropId(request), mac.k);
  expect(meta.mime).toBe('audio/wav');
  expect(meta.title).toMatch(/^Phone memo \d{4}-\d\d-\d\d \d\d\.\d\d\.\d\d\.wav$/);
  expect(meta.bytes).toBe(audio.length);
  expect(audio.toString('ascii', 0, 4)).toBe('RIFF');
  expect(audio.readUInt16LE(20)).toBe(1); // PCM
  expect(audio.readUInt16LE(34)).toBe(16); // 16-bit
  expect(audio.readUInt16LE(22)).toBeLessThanOrEqual(2);
  const seconds = audio.readUInt32LE(40) / audio.readUInt32LE(28);
  expect(seconds).toBeGreaterThan(1);
  expect(seconds).toBeLessThan(4);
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

test('QR only: a link without its key says to scan, and burns nothing; the pair page shows the code', async ({ page, request }) => {
  const code = await pairingCode(request, mac);
  await page.goto(`/p#c=${code}&m=Studio%20Mac`);
  await expect(page.getByRole('heading', { name: 'Pair your phone' })).toBeVisible();
  await expect(page.locator('#pair-hint')).toContainText('scan the QR code');
  await expect(page.getByRole('textbox')).toHaveCount(0); // no typed-code entry
  expect((await log(request)).some((e) => e.includes('/v1/pair/claim'))).toBe(false);
  await page.goto(`/p#c=${code}&k=${mac.k}&m=Studio%20Mac`);
  await expect(page.locator('#pair-code')).toHaveText(`Code ${code.slice(0, 3)}-${code.slice(3)}: check your Mac shows the same.`);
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
  const shared = wav(4096);
  const status = await page.evaluate(async (bytes) => {
    const fd = new FormData();
    fd.append('audio', new File([new Uint8Array(bytes)], 'Shared memo.m4a', { type: 'audio/mp4' }));
    const r = await fetch('/share', { method: 'POST', body: fd, redirect: 'manual' });
    return r.type === 'opaqueredirect' ? 303 : r.status;
  }, [...shared]);
  expect(status).toBe(303);
  await page.goto('/?shared=1');
  await expect(page.locator('#sent li').first()).toContainText('Shared memo.m4a');
  await expect(say(page)).toHaveText('Your Mac is getting it…');
  expect(new URL(page.url()).search).toBe('');
  const { audio } = await decryptStored(request, await lastDropId(request), mac.k);
  expect(audio.equals(shared)).toBe(true);
});

test('every upload is 16-bit WAV: a 6-channel file comes out stereo; junk says it cannot be read', async ({ page, request }) => {
  await pair(page, request, mac);
  // Not audio: nothing is uploaded.
  await pickFile(page, junkFile(20_000));
  await expect(say(page)).toHaveText("Couldn't read that audio");
  expect((await log(request)).some((e) => e.startsWith('PUT /v1/drops/'))).toBe(false);

  // A 32-bit float, 6-channel WAV at another rate: decoded, re-encoded as PCM16, ≤ 2 channels.
  const frames = 4800, ch = 6, rate = 22050;
  const data = Buffer.alloc(frames * ch * 4);
  for (let i = 0; i < frames * ch; i++) data.writeFloatLE(Math.sin(i / 50) * 0.5, i * 4);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16);
  h.writeUInt16LE(3, 20); h.writeUInt16LE(ch, 22); h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * ch * 4, 28);
  h.writeUInt16LE(ch * 4, 32); h.writeUInt16LE(32, 34); h.write('data', 36); h.writeUInt32LE(data.length, 40);
  await pickFile(page, { name: 'surround.wav', mimeType: 'audio/wav', buffer: Buffer.concat([h, data]) });
  await expect(say(page)).toHaveText('Your Mac is getting it…');
  const { meta, audio } = await decryptStored(request, await lastDropId(request), mac.k);
  expect(meta).toMatchObject({ mime: 'audio/wav', bytes: audio.length });
  expect(audio.readUInt16LE(20)).toBe(1);
  expect(audio.readUInt16LE(22)).toBe(2);
  expect(audio.readUInt16LE(34)).toBe(16);
  expect(audio.readUInt32LE(24)).toBe(48000); // #166: decoded at 48 kHz
  expect(audio.readUInt32LE(40) / (48000 * 4)).toBeCloseTo(frames / rate, 2); // same duration
});

test('#166: a PCM16 WAV goes untouched (its own rate, no decode)', async ({ page, request }) => {
  const decodes = await countDecodes(page);
  await pair(page, request, mac);
  const file = { name: 'take 22k mono.wav', mimeType: 'audio/wav', buffer: wavOf(randomBytes(22050 * 2), { rate: 22050, ch: 1 }) };
  await pickFile(page, file);
  await expect(say(page)).toHaveText('Your Mac is getting it…');
  const { audio, meta } = await decryptStored(request, await lastDropId(request), mac.k);
  expect(audio.equals(file.buffer)).toBe(true);
  expect(audio.readUInt32LE(24)).toBe(22050);
  expect(meta.mime).toBe('audio/wav');
  expect(await decodes()).toBe(0);
});

test('#167: over 5:00 is refused before any decode', async ({ page, request }) => {
  const decodes = await countDecodes(page);
  await pair(page, request, mac);
  const long = wavOf(Buffer.alloc(8000 * 4 * 301), { rate: 8000, ch: 1, bits: 32, format: 3 }); // float: would need a decode
  await pickFile(page, { name: 'long.wav', mimeType: 'audio/wav', buffer: long });
  await expect(say(page)).toHaveText('Longer than 5:00 — nothing was sent');
  expect(await decodes()).toBe(0);
  expect((await log(request)).some((e) => e.startsWith('PUT /v1/drops/'))).toBe(false);
});

test('#168: an error stays through status polls until dismissed or a new action', async ({ page, request }) => {
  await request.post(`/__test/macs/${mac.mac_id}/online`, { data: { online: false } });
  await pair(page, request, mac);
  await pickFile(page, audioFile(5000)); // keeps polling (Mac offline)
  await expect(say(page)).toHaveText(OFFLINE);
  await pickFile(page, junkFile(9000));
  await expect(say(page)).toHaveText("Couldn't read that audio");
  await page.waitForTimeout(4500); // two poll ticks
  await expect(say(page)).toHaveText("Couldn't read that audio");
  await page.locator('#status-dismiss').click();
  await expect(say(page)).toHaveText(OFFLINE);
  // A new action also clears it.
  await pickFile(page, junkFile(9000));
  await expect(say(page)).toHaveText("Couldn't read that audio");
  await pickFile(page, audioFile(6000, 'next.wav'));
  await expect(say(page)).toHaveText(OFFLINE);
  await expect(page.locator('#sent li').first()).toContainText('next.wav');
});

test('rule 8: placed with WARP_STUCK shows the placed line and the note, no Retry', async ({ page, request }) => {
  await pair(page, request, mac);
  await pickFile(page, audioFile(5000));
  await expect(say(page)).toHaveText('Your Mac is getting it…');
  await ack(request, await lastDropId(request), {
    status: 'placed', code: 'WARP_STUCK', message: 'Placed, but Live warped it. Turn Warp off on the clip.', track_number: 4, bar: 17,
  });
  await expect(say(page)).toHaveText('On track 4 · bar 17 ✓');
  await expect(page.locator('#status-sub')).toHaveText('Placed, but Live warped it. Turn Warp off on the clip.');
  await expect(page.locator('#status-retry')).toBeHidden();
});

test('Report a problem: preview, note, Send shows the id; nothing personal is sent; turned off is said plainly', async ({ page, request }) => {
  await pair(page, request, mac, 'Zed Phone');
  await pickFile(page, audioFile(1000, 'Secret Idea.wav', 'audio/wav'));
  await expect(say(page)).not.toHaveText('Getting it ready…');
  await page.getByRole('button', { name: 'Report a problem' }).click();
  await expect(page.getByRole('heading', { name: 'What went wrong?' })).toBeVisible();
  await expect(page.locator('#report-preview')).toContainText('"source": "phone"');
  const preview = JSON.parse((await page.locator('#report-preview').textContent()) ?? '{}');
  expect(preview.source).toBe('phone');
  expect(preview.status.macs).toBe(1);
  await page.locator('#report-note').fill('It got stuck on Secret Idea.wav, mail me at someone@example.com');
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(page.locator('#report-msg')).toHaveText('Sent. Your report id is r-test1.');
  const [sent] = (await (await request.get('/__test/reports')).json()) as Record<string, unknown>[];
  const { note, ...rest } = sent;
  const { note: _n, ...shown } = preview;
  expect(rest).toEqual(shown);
  const all = JSON.stringify(sent);
  for (const bad of ['Secret Idea', 'Zed Phone', mac.mac_name, 'example.com', mac.k]) expect(all).not.toContain(bad);
  expect(String(note)).toContain('<email>');

  await request.post('/__test/reports', { data: { off: true } });
  await page.getByRole('button', { name: 'Back' }).click();
  await expect(page.locator('#rec')).toBeVisible();
  await page.getByRole('button', { name: 'Report a problem' }).click();
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(page.locator('#report-msg')).toHaveText('Reports are turned off on this relay. Nothing was sent.');
});
