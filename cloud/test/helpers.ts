// Test helpers: every token and key is made at run time (no key-shaped strings in the repo).
import { SELF } from 'cloudflare:test';
import { expect } from 'vitest';

export const BASE = 'https://relay.test';
export const MIB = 1024 * 1024;
export const CT = MIB + 16;

let ipN = 0;
/** A fresh client IP per call, so per-IP limits only bite where a test means them to. */
export const freshIp = () => `198.51.100.${++ipN % 250}.${ipN}`;

export async function call(method: string, path: string, opts: { token?: string; body?: BodyInit | object; headers?: Record<string, string>; ip?: string } = {}) {
  const headers: Record<string, string> = { 'CF-Connecting-IP': opts.ip ?? freshIp(), ...(opts.headers ?? {}) };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  let body: BodyInit | undefined;
  if (opts.body instanceof Uint8Array || opts.body instanceof ArrayBuffer || typeof opts.body === 'string') body = opts.body as BodyInit;
  else if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    headers['Content-Type'] = 'application/json';
  }
  return SELF.fetch(`${BASE}${path}`, { method, headers, body });
}

export async function newMac(name = 'Studio Mac', ip?: string) {
  const r = await call('POST', '/v1/macs', { body: { name }, ip });
  expect(r.status).toBe(201);
  return (await r.json()) as { mac_id: string; mac_secret: string };
}

export async function newCodeFor(mac: { mac_id: string; mac_secret: string }) {
  const r = await call('POST', `/v1/macs/${mac.mac_id}/pairing`, { token: mac.mac_secret });
  expect(r.status).toBe(201);
  return (await r.json()) as { code: string; expires_at: number };
}

export async function pairPhone(mac: { mac_id: string; mac_secret: string }, phone_name = 'Test Phone') {
  const { code } = await newCodeFor(mac);
  const r = await call('POST', '/v1/pair/claim', { body: { code, phone_name } });
  expect(r.status).toBe(201);
  return (await r.json()) as { phone_id: string; phone_token: string; mac_id: string; mac_name: string };
}

export function uuid7(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  const ms = Date.now();
  for (let i = 0; i < 6; i++) b[i] = Math.floor(ms / 2 ** (8 * (5 - i))) & 0xff;
  b[6] = (b[6] & 0x0f) | 0x70;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const b64url = (u: Uint8Array) => btoa(String.fromCharCode(...u)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
/** Opaque stand-in for an encrypted X-Meta (the server never decrypts it). */
export const fakeMeta = () => b64url(crypto.getRandomValues(new Uint8Array(80)));

/** Random "ciphertext" chunks with the sizes the contract requires. */
export function fakeChunks(n: number, lastPlain = 1000): Uint8Array[] {
  return Array.from({ length: n }, (_, i) => {
    const len = i < n - 1 ? CT : lastPlain + 16;
    const out = new Uint8Array(len);
    for (let o = 0; o < len; o += 65536) crypto.getRandomValues(out.subarray(o, Math.min(len, o + 65536)));
    return out;
  });
}
export const total = (chunks: Uint8Array[]) => chunks.reduce((s, c) => s + c.byteLength, 0);

export async function startDrop(token: string, dropId: string, chunks: Uint8Array[], meta = fakeMeta()) {
  return call('PUT', `/v1/drops/${dropId}`, {
    token, headers: { 'X-Meta': meta, 'X-Chunks': String(chunks.length), 'X-Bytes': String(total(chunks)) },
  });
}

export async function uploadAll(token: string, dropId: string, chunks: Uint8Array[], meta = fakeMeta()) {
  const r = await startDrop(token, dropId, chunks, meta);
  expect(r.status).toBe(200);
  for (let i = 0; i < chunks.length; i++) {
    const c = await call('PUT', `/v1/drops/${dropId}/chunks/${i}`, { token, body: chunks[i] });
    expect(c.status).toBe(200);
  }
  return meta;
}

export type Sock = { ws: WebSocket; next: (t?: string, ms?: number) => Promise<any>; none: (ms?: number) => Promise<void>; send: (m: unknown) => void };

/** Opens the Mac's socket through the Worker and buffers its JSON frames. */
export async function openSocket(mac: { mac_id: string; mac_secret: string }, hello = true): Promise<Sock> {
  const r = await SELF.fetch(`${BASE}/v1/macs/${mac.mac_id}/socket`, {
    headers: { Upgrade: 'websocket', Authorization: `Bearer ${mac.mac_secret}` },
  });
  expect(r.status).toBe(101);
  const ws = r.webSocket!;
  const queue: any[] = [];
  let wake: (() => void) | null = null;
  ws.addEventListener('message', (e) => {
    queue.push(typeof e.data === 'string' && e.data.startsWith('{') ? JSON.parse(e.data) : e.data);
    wake?.();
  });
  ws.addEventListener('close', (e) => {
    queue.push({ t: 'close', code: e.code });
    wake?.();
  });
  ws.accept();
  const next = async (t?: string, ms = 2000) => {
    const end = Date.now() + ms;
    for (;;) {
      const k = queue.findIndex((m) => !t || m?.t === t || m === t);
      if (k >= 0) return queue.splice(k, 1)[0];
      if (Date.now() > end) throw new Error(`no ${t ?? 'message'} within ${ms} ms; have ${JSON.stringify(queue)}`);
      await new Promise<void>((res) => {
        wake = res;
        setTimeout(res, 50);
      });
    }
  };
  const none = async (ms = 200) => {
    await new Promise((r) => setTimeout(r, ms));
    expect(queue.filter((m) => m?.t === 'drop')).toEqual([]);
  };
  const sock: Sock = { ws, next, none, send: (m) => ws.send(typeof m === 'string' ? m : JSON.stringify(m)) };
  if (hello) {
    sock.send({ t: 'hello', device_version: 'test' });
    expect(await next('welcome')).toMatchObject({ t: 'welcome' });
  }
  return sock;
}
