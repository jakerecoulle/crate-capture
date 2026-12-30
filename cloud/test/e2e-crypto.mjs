// Relay v1 end-to-end crypto (contracts/relay-v1.md, "Encryption"), with node:crypto.
// This is the reference the device (relay.mjs) and the PWA (WebCrypto) must match byte for byte.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export const CHUNK = 1024 * 1024; // plaintext bytes per chunk (the last may be shorter)
export const TAG = 16;

export const b64url = (buf) => Buffer.from(buf).toString('base64url');
export const unb64url = (s) => Buffer.from(s, 'base64url');

/** k_e2e: 32 random bytes, base64url. Made by the device. */
export const newKey = () => b64url(randomBytes(32));

/** iv = nonce_prefix (8 bytes) || uint32_be(i) */
export function chunkIv(noncePrefix, i) {
  const iv = Buffer.alloc(12);
  Buffer.from(noncePrefix).copy(iv, 0, 0, 8);
  iv.writeUInt32BE(i, 8);
  return iv;
}

export const chunkAad = (dropId, i, n) => Buffer.from(`${dropId}:${i}:${n}`, 'utf8');
export const metaAad = (dropId) => Buffer.from(`${dropId}:meta`, 'utf8');

function seal(key, iv, aad, plain) {
  const c = createCipheriv('aes-256-gcm', unb64url(key), iv);
  c.setAAD(aad);
  return Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
}

function open(key, iv, aad, body) {
  const b = Buffer.from(body);
  if (b.length < TAG) throw new Error('BAD_AUDIO');
  const d = createDecipheriv('aes-256-gcm', unb64url(key), iv);
  d.setAAD(aad);
  d.setAuthTag(b.subarray(b.length - TAG));
  return Buffer.concat([d.update(b.subarray(0, b.length - TAG)), d.final()]); // throws on a bad tag
}

/** Splits audio into 1 MiB plaintext chunks. n = ceil(len / 1 MiB), at least 1. */
export function split(audio) {
  const out = [];
  for (let o = 0; o < audio.length; o += CHUNK) out.push(audio.subarray(o, Math.min(audio.length, o + CHUNK)));
  return out.length ? out : [Buffer.alloc(0)];
}

export const encryptChunk = (key, noncePrefix, dropId, i, n, plain) => seal(key, chunkIv(noncePrefix, i), chunkAad(dropId, i, n), plain);
export const decryptChunk = (key, noncePrefix, dropId, i, n, body) => open(key, chunkIv(noncePrefix, i), chunkAad(dropId, i, n), body);

/** X-Meta = base64url(iv || ciphertext || tag) of the JSON meta, fresh 12-byte iv, aad "<drop_id>:meta". */
export function encryptMeta(key, dropId, meta) {
  const iv = randomBytes(12);
  return b64url(Buffer.concat([iv, seal(key, iv, metaAad(dropId), Buffer.from(JSON.stringify(meta), 'utf8'))]));
}

export function decryptMeta(key, dropId, xMeta) {
  const b = unb64url(xMeta);
  return JSON.parse(open(key, b.subarray(0, 12), metaAad(dropId), b.subarray(12)).toString('utf8'));
}

/** Phone side in one go: returns {meta (X-Meta), chunks (Buffers), n, bytes}. */
export function encryptDrop(key, dropId, audio, { title, mime, created_at = new Date().toISOString() } = {}) {
  const plain = split(audio);
  const n = plain.length;
  const noncePrefix = randomBytes(8);
  const chunks = plain.map((p, i) => encryptChunk(key, noncePrefix, dropId, i, n, p));
  const bytes = chunks.reduce((s, c) => s + c.length, 0);
  const meta = encryptMeta(key, dropId, { title, mime, created_at, bytes: audio.length, n, nonce_prefix: b64url(noncePrefix) });
  return { meta, chunks, n, bytes };
}

/** Device side: decrypts meta then every chunk; throws BAD_AUDIO on any authentication failure. */
export function decryptDrop(key, dropId, xMeta, chunks) {
  let meta;
  try {
    meta = decryptMeta(key, dropId, xMeta);
  } catch {
    throw new Error('BAD_AUDIO');
  }
  // A missing tail would otherwise decrypt cleanly: every chunk's aad carries n, so check the count.
  if (chunks.length !== meta.n) throw new Error('BAD_AUDIO');
  const np = unb64url(meta.nonce_prefix);
  const parts = chunks.map((c, i) => {
    try {
      return decryptChunk(key, np, dropId, i, meta.n, c);
    } catch {
      throw new Error('BAD_AUDIO');
    }
  });
  return { meta, audio: Buffer.concat(parts) };
}

/** UUIDv7 (the phone makes drop ids). */
export function uuid7() {
  const b = randomBytes(16);
  b.writeUIntBE(Date.now(), 0, 6);
  b[6] = (b[6] & 0x0f) | 0x70;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
