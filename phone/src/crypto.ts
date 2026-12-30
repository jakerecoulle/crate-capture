// E2E crypto for relay v1 (contracts/relay-v1.md "Encryption"). WebCrypto only, no dependencies.
// The key k_e2e comes from the QR fragment and never leaves the phone.

export const CHUNK_SIZE = 1024 * 1024; // plaintext bytes per chunk (1 MiB); the last may be shorter
export const TAG_BYTES = 16;
export const NONCE_PREFIX_BYTES = 8;
export const KEY_BYTES = 32;

const subtle = (): SubtleCrypto => globalThis.crypto.subtle;
const enc = new TextEncoder();

// ---------- base64url (no padding) ----------

export function b64urlEncode(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(s: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(s) || s.length % 4 === 1) throw new Error('bad base64url');
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function randomBytes(n: number): Uint8Array {
  return globalThis.crypto.getRandomValues(new Uint8Array(n));
}

// ---------- chunking ----------

/** Number of chunks for `bytes` plaintext bytes. An empty file is still one (empty) chunk. */
export function chunkCount(bytes: number): number {
  return Math.max(1, Math.ceil(bytes / CHUNK_SIZE));
}

/** [start, end) plaintext byte range of chunk i. */
export function chunkRange(i: number, bytes: number): [number, number] {
  const start = i * CHUNK_SIZE;
  return [start, Math.min(bytes, start + CHUNK_SIZE)];
}

/** X-Bytes: total ciphertext bytes (each chunk carries a 16-byte tag). */
export function cipherBytes(bytes: number): number {
  return bytes + chunkCount(bytes) * TAG_BYTES;
}

// ---------- iv / aad ----------

/** iv = nonce_prefix (8 bytes) ‖ uint32_be(i). */
export function chunkIv(noncePrefix: Uint8Array, i: number): Uint8Array {
  if (noncePrefix.length !== NONCE_PREFIX_BYTES) throw new Error('nonce_prefix must be 8 bytes');
  if (!Number.isInteger(i) || i < 0 || i > 0xffffffff) throw new Error('bad chunk index');
  const iv = new Uint8Array(12);
  iv.set(noncePrefix, 0);
  new DataView(iv.buffer).setUint32(8, i, false);
  return iv;
}

export const chunkAad = (dropId: string, i: number, n: number): Uint8Array => enc.encode(`${dropId}:${i}:${n}`);
export const metaAad = (dropId: string): Uint8Array => enc.encode(`${dropId}:meta`);

// ---------- key ----------

export async function importKey(kB64url: string): Promise<CryptoKey> {
  const raw = b64urlDecode(kB64url);
  if (raw.length !== KEY_BYTES) throw new Error('k_e2e must be 32 bytes');
  return subtle().importKey('raw', raw as BufferSource, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

/** True if `k` looks like a valid 32-byte base64url key. */
export function isValidKey(k: string | null | undefined): boolean {
  if (!k) return false;
  try {
    return b64urlDecode(k).length === KEY_BYTES;
  } catch {
    return false;
  }
}

// ---------- encrypt ----------

async function gcm(key: CryptoKey, iv: Uint8Array, aad: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const ct = await subtle().encrypt(
    { name: 'AES-GCM', iv: iv as BufferSource, additionalData: aad as BufferSource, tagLength: 128 },
    key,
    data as BufferSource,
  );
  return new Uint8Array(ct); // ciphertext ‖ 16-byte tag
}

/** Body of PUT /v1/drops/{id}/chunks/{i}: ciphertext ‖ tag. */
export function encryptChunk(
  key: CryptoKey, noncePrefix: Uint8Array, dropId: string, i: number, n: number, plain: Uint8Array,
): Promise<Uint8Array> {
  if (i >= n) throw new Error('chunk index out of range');
  if (plain.length > CHUNK_SIZE) throw new Error('chunk larger than 1 MiB');
  return gcm(key, chunkIv(noncePrefix, i), chunkAad(dropId, i, n), plain);
}

export interface DropMeta {
  title: string;
  mime: string;
  created_at: string; // ISO 8601
  bytes: number; // plaintext bytes
  n: number;
  nonce_prefix: string; // base64url
}

/** X-Meta header value: base64url(iv ‖ ciphertext ‖ tag), with a fresh random 12-byte iv. */
export async function encryptMeta(key: CryptoKey, dropId: string, meta: DropMeta): Promise<string> {
  const iv = randomBytes(12);
  const ct = await gcm(key, iv, metaAad(dropId), enc.encode(JSON.stringify(meta)));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv, 0);
  out.set(ct, 12);
  return b64urlEncode(out);
}

/** Inverse of encryptMeta (used by tests and kept for symmetry). */
export async function decryptMeta(key: CryptoKey, dropId: string, xMeta: string): Promise<DropMeta> {
  const raw = b64urlDecode(xMeta);
  const pt = await subtle().decrypt(
    { name: 'AES-GCM', iv: raw.subarray(0, 12) as BufferSource, additionalData: metaAad(dropId) as BufferSource, tagLength: 128 },
    key,
    raw.subarray(12) as BufferSource,
  );
  return JSON.parse(new TextDecoder().decode(pt)) as DropMeta;
}

// ---------- UUIDv7 (RFC 9562) ----------

export function uuidv7(now: number = Date.now(), rand: Uint8Array = randomBytes(10)): string {
  const b = new Uint8Array(16);
  // 48-bit big-endian unix ms
  let ms = Math.floor(now);
  for (let i = 5; i >= 0; i--) {
    b[i] = ms % 256;
    ms = Math.floor(ms / 256);
  }
  b.set(rand.subarray(0, 10), 6);
  b[6] = 0x70 | (b[6] & 0x0f); // version 7
  b[8] = 0x80 | (b[8] & 0x3f); // variant 10
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export const UUIDV7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
