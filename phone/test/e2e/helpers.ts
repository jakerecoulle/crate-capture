import { createDecipheriv, randomBytes } from 'node:crypto';
import { expect, type APIRequestContext, type Page } from '@playwright/test';

export interface Mac { mac_id: string; mac_name: string; k: string }

export async function newMac(request: APIRequestContext, mac_name = 'Studio Mac', online = true): Promise<Mac> {
  const r = await request.post('/__test/macs', { data: { mac_name, online } });
  const m = await r.json();
  return { ...m, k: randomBytes(32).toString('base64url') }; // k_e2e made at run time
}

export async function pairingCode(request: APIRequestContext, mac: Mac): Promise<string> {
  return (await (await request.post(`/__test/macs/${mac.mac_id}/pairing`)).json()).code;
}

export const pairUrl = (code: string, mac: Mac) =>
  `/p#c=${code}&k=${mac.k}&m=${encodeURIComponent(mac.mac_name)}`;

/**
 * Watches a page: CSP violations and console errors fail the test, and no request may carry the
 * key (URL, headers or body).
 */
export function guard(page: Page, secrets: () => string[]) {
  const problems: string[] = [];
  page.on('console', (m) => {
    if (/Content Security Policy|Refused to/i.test(m.text())) problems.push(`CSP: ${m.text()}`);
  });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('request', async (req) => {
    const hay = [req.url(), JSON.stringify(await req.allHeaders()), req.postData() ?? ''].join('\n');
    for (const s of secrets()) if (s && hay.includes(s)) problems.push(`secret sent in ${req.method()} ${req.url()}`);
  });
  return { check: () => expect(problems, problems.join('\n')).toEqual([]) };
}

/** Pair through the real /p page. Returns to the main screen. */
export async function pair(page: Page, request: APIRequestContext, mac: Mac, phoneName?: string) {
  const code = await pairingCode(request, mac);
  await page.goto(pairUrl(code, mac));
  await expect(page.getByRole('heading', { name: `Pair with ${mac.mac_name}` })).toBeVisible();
  expect(new URL(page.url()).hash).toBe(''); // fragment dropped from the address bar at once
  if (phoneName) await page.getByLabel('Name this phone').fill(phoneName);
  await page.getByRole('button', { name: 'Pair', exact: true }).click();
  await expect(page.getByRole('heading', { name: `Paired with ${mac.mac_name}` })).toBeVisible();
  await page.getByRole('link', { name: 'Start recording' }).click();
  await expect(page.locator('#rec')).toBeEnabled();
}

/** Record every text the status line shows, in order. */
export async function recordStatuses(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { __said: string[] };
    w.__said = [];
    const el = document.getElementById('status-say')!;
    const push = () => { const t = el.textContent ?? ''; if (w.__said.at(-1) !== t) w.__said.push(t); };
    push();
    new MutationObserver(push).observe(el, { childList: true, characterData: true, subtree: true });
  });
  return () => page.evaluate(() => (window as unknown as { __said: string[] }).__said);
}

/** A WAV header + `data` (PCM16 by default). */
export function wavOf(data: Buffer, o: { rate?: number; ch?: number; bits?: number; format?: number } = {}): Buffer {
  const { rate = 48000, ch = 2, bits = 16, format = 1 } = o;
  const ba = (ch * bits) / 8;
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(format, 20); h.writeUInt16LE(ch, 22); h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * ba, 28); h.writeUInt16LE(ba, 32); h.writeUInt16LE(bits, 34); h.write('data', 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

/** A 16-bit stereo PCM WAV of about `size` bytes, random (noise) samples. */
export const wav = (size: number, rate = 48000): Buffer => wavOf(randomBytes(Math.max(1, Math.floor((size - 44) / 4)) * 4), { rate });

/** Count decodeAudioData calls in the page (to prove a path never decodes). */
export async function countDecodes(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __decodes: number };
    w.__decodes = 0;
    const orig = BaseAudioContext.prototype.decodeAudioData;
    BaseAudioContext.prototype.decodeAudioData = function (this: BaseAudioContext, ...a: Parameters<typeof orig>) { w.__decodes++; return orig.apply(this, a); } as typeof orig;
  });
  return () => page.evaluate(() => (window as unknown as { __decodes: number }).__decodes);
}

/** A PCM16 WAV the PWA passes through untouched (#166). */
export const audioFile = (size: number, name = 'Voice memo.wav', mimeType = 'audio/wav') =>
  ({ name, mimeType, buffer: wav(size) });

/** Bytes that are not audio. */
export const junkFile = (size: number, name = 'not audio.m4a') => ({ name, mimeType: 'audio/mp4', buffer: randomBytes(size) });

export async function pickFile(page: Page, file: ReturnType<typeof audioFile>) {
  await page.locator('#file').setInputFiles(file);
}

export async function drops(request: APIRequestContext): Promise<{ drop_id: string; state: string }[]> {
  return (await request.get('/__test/drops')).json();
}

export async function lastDropId(request: APIRequestContext): Promise<string> {
  await expect.poll(async () => (await drops(request)).length).toBeGreaterThan(0);
  const all = await drops(request);
  return all.map((d) => d.drop_id).sort().at(-1)!;
}

export async function ack(request: APIRequestContext, dropId: string, result: Record<string, unknown>) {
  await request.post(`/__test/drops/${dropId}/ack`, { data: { result } });
}

/** Decrypt what the relay holds, exactly as the Mac will (node:crypto, contract iv/aad). */
export async function decryptStored(request: APIRequestContext, dropId: string, k: string) {
  const d = await (await request.get(`/__test/drops/${dropId}`)).json();
  const key = Buffer.from(k, 'base64url');
  const open = (iv: Buffer, aad: string, body: Buffer) => {
    const dec = createDecipheriv('aes-256-gcm', key, iv);
    dec.setAAD(Buffer.from(aad));
    dec.setAuthTag(body.subarray(-16));
    return Buffer.concat([dec.update(body.subarray(0, -16)), dec.final()]);
  };
  const mraw = Buffer.from(d.meta, 'base64url');
  const meta = JSON.parse(open(mraw.subarray(0, 12), `${dropId}:meta`, mraw.subarray(12)).toString());
  const prefix = Buffer.from(meta.nonce_prefix, 'base64url');
  const audio = Buffer.concat((d.chunks as string[]).map((c, i) => {
    const iv = Buffer.alloc(12); prefix.copy(iv); iv.writeUInt32BE(i, 8);
    return open(iv, `${dropId}:${i}:${d.n}`, Buffer.from(c, 'base64url'));
  }));
  return { meta, audio, n: d.n as number, bytes: d.bytes as number };
}

export async function log(request: APIRequestContext): Promise<string[]> {
  return (await request.get('/__test/log')).json();
}
