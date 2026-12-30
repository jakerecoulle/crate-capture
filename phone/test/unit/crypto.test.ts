// Crypto per contracts/relay-v1.md, checked against node:crypto (what the Mac side uses).
import { createDecipheriv, randomBytes as nodeRandom } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  b64urlDecode, b64urlEncode, CHUNK_SIZE, chunkAad, chunkCount, chunkIv, chunkRange, cipherBytes, decryptMeta,
  encryptChunk, encryptMeta, importKey, isValidKey, uuidv7, UUIDV7_RE,
} from '../../src/crypto';

const newKey = () => nodeRandom(32).toString('base64url'); // generated at run time, never committed

/** Decrypt the way device/src/node/relay.mjs will: node:crypto, iv/aad per the contract. */
function nodeDecrypt(kB64: string, iv: Buffer, aad: Buffer, body: Uint8Array): Buffer {
  const buf = Buffer.from(body);
  const d = createDecipheriv('aes-256-gcm', Buffer.from(kB64, 'base64url'), iv);
  d.setAAD(aad);
  d.setAuthTag(buf.subarray(buf.length - 16));
  return Buffer.concat([d.update(buf.subarray(0, buf.length - 16)), d.final()]);
}

describe('base64url', () => {
  it('round-trips every length and uses the url alphabet without padding', () => {
    for (let n = 0; n < 70; n++) {
      const b = new Uint8Array(nodeRandom(n));
      const s = b64urlEncode(b);
      expect(s).toBe(Buffer.from(b).toString('base64url'));
      expect(s).not.toMatch(/[+/=]/);
      expect(Array.from(b64urlDecode(s))).toEqual(Array.from(b));
    }
  });
  it('rejects junk', () => {
    expect(() => b64urlDecode('ab+c')).toThrow();
    expect(() => b64urlDecode('a')).toThrow();
  });
  it('validates 32-byte keys', () => {
    expect(isValidKey(newKey())).toBe(true);
    expect(isValidKey(nodeRandom(16).toString('base64url'))).toBe(false);
    expect(isValidKey('not a key')).toBe(false);
    expect(isValidKey(null)).toBe(false);
  });
});

describe('chunking', () => {
  it('splits into 1 MiB plaintext chunks, last shorter', () => {
    expect(CHUNK_SIZE).toBe(1048576);
    expect(chunkCount(0)).toBe(1);
    expect(chunkCount(1)).toBe(1);
    expect(chunkCount(CHUNK_SIZE)).toBe(1);
    expect(chunkCount(CHUNK_SIZE + 1)).toBe(2);
    expect(chunkCount(5 * CHUNK_SIZE - 3)).toBe(5);
    expect(chunkRange(0, 10)).toEqual([0, 10]);
    expect(chunkRange(1, CHUNK_SIZE + 7)).toEqual([CHUNK_SIZE, CHUNK_SIZE + 7]);
    expect(chunkRange(2, 3 * CHUNK_SIZE)).toEqual([2 * CHUNK_SIZE, 3 * CHUNK_SIZE]);
  });
  it('X-Bytes counts a 16-byte tag per chunk', () => {
    expect(cipherBytes(10)).toBe(26);
    expect(cipherBytes(2 * CHUNK_SIZE + 1)).toBe(2 * CHUNK_SIZE + 1 + 48);
  });
});

describe('iv and aad', () => {
  it('iv = nonce_prefix ‖ uint32_be(i)', () => {
    const p = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(Array.from(chunkIv(p, 0))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 0, 0, 0, 0]);
    expect(Array.from(chunkIv(p, 0x01020304))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 1, 2, 3, 4]);
    expect(() => chunkIv(new Uint8Array(7), 0)).toThrow();
    expect(() => chunkIv(p, -1)).toThrow();
  });
  it('aad = "<drop_id>:<i>:<n>"', () => {
    expect(new TextDecoder().decode(chunkAad('d', 3, 9))).toBe('d:3:9');
  });
});

describe('AES-256-GCM chunks', () => {
  it('node:crypto decrypts every chunk of a multi-chunk file with the contract iv and aad', async () => {
    const k = newKey();
    const key = await importKey(k);
    const dropId = uuidv7();
    const prefix = new Uint8Array(nodeRandom(8));
    const audio = new Uint8Array(nodeRandom(2 * CHUNK_SIZE + 12345));
    const n = chunkCount(audio.length);
    expect(n).toBe(3);
    const out: Buffer[] = [];
    let total = 0;
    for (let i = 0; i < n; i++) {
      const [a, b] = chunkRange(i, audio.length);
      const body = await encryptChunk(key, prefix, dropId, i, n, audio.subarray(a, b));
      expect(body.length).toBe(b - a + 16);
      total += body.length;
      const iv = Buffer.concat([Buffer.from(prefix), Buffer.from([0, 0, 0, i])]);
      out.push(nodeDecrypt(k, iv, Buffer.from(`${dropId}:${i}:${n}`), body));
    }
    expect(total).toBe(cipherBytes(audio.length));
    expect(Buffer.concat(out).equals(Buffer.from(audio))).toBe(true);
  });

  it('a chunk fails authentication under the wrong index, count, drop id or key', async () => {
    const k = newKey();
    const key = await importKey(k);
    const prefix = new Uint8Array(nodeRandom(8));
    const body = await encryptChunk(key, prefix, 'drop-a', 1, 3, new Uint8Array([1, 2, 3]));
    const iv1 = Buffer.concat([Buffer.from(prefix), Buffer.from([0, 0, 0, 1])]);
    expect(nodeDecrypt(k, iv1, Buffer.from('drop-a:1:3'), body)).toEqual(Buffer.from([1, 2, 3]));
    expect(() => nodeDecrypt(k, iv1, Buffer.from('drop-a:2:3'), body)).toThrow();
    expect(() => nodeDecrypt(k, iv1, Buffer.from('drop-a:1:4'), body)).toThrow();
    expect(() => nodeDecrypt(k, iv1, Buffer.from('drop-b:1:3'), body)).toThrow();
    expect(() => nodeDecrypt(newKey(), iv1, Buffer.from('drop-a:1:3'), body)).toThrow();
    const iv0 = Buffer.concat([Buffer.from(prefix), Buffer.from([0, 0, 0, 0])]);
    expect(() => nodeDecrypt(k, iv0, Buffer.from('drop-a:1:3'), body)).toThrow();
  });

  it('re-encrypting a chunk on resume gives the same bytes (deterministic iv)', async () => {
    const key = await importKey(newKey());
    const prefix = new Uint8Array(nodeRandom(8));
    const plain = new Uint8Array(nodeRandom(1000));
    const a = await encryptChunk(key, prefix, 'x', 0, 1, plain);
    const b = await encryptChunk(key, prefix, 'x', 0, 1, plain);
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
  });

  it('refuses chunks over 1 MiB and out-of-range indices', async () => {
    const key = await importKey(newKey());
    const p = new Uint8Array(8);
    expect(() => encryptChunk(key, p, 'x', 0, 1, new Uint8Array(CHUNK_SIZE + 1))).toThrow();
    expect(() => encryptChunk(key, p, 'x', 1, 1, new Uint8Array(1))).toThrow();
  });

  it('importKey rejects a key that is not 32 bytes', async () => {
    await expect(importKey(nodeRandom(31).toString('base64url'))).rejects.toThrow();
  });
});

describe('X-Meta', () => {
  it('is base64url(iv12 ‖ ct ‖ tag) with aad "<drop_id>:meta", and node:crypto reads it', async () => {
    const k = newKey();
    const key = await importKey(k);
    const dropId = uuidv7();
    const meta = { title: 'Voice memo — café', mime: 'audio/mp4', created_at: new Date().toISOString(), bytes: 42, n: 1, nonce_prefix: b64urlEncode(new Uint8Array(nodeRandom(8))) };
    const x = await encryptMeta(key, dropId, meta);
    expect(x).toMatch(/^[A-Za-z0-9_-]+$/);
    const raw = Buffer.from(x, 'base64url');
    const pt = nodeDecrypt(k, raw.subarray(0, 12), Buffer.from(`${dropId}:meta`), raw.subarray(12));
    expect(JSON.parse(pt.toString('utf8'))).toEqual(meta);
    expect(await decryptMeta(key, dropId, x)).toEqual(meta);
    // titles are never in clear
    expect(raw.includes(Buffer.from('Voice memo'))).toBe(false);
    // fresh iv each time
    const x2 = await encryptMeta(key, dropId, meta);
    expect(x2.slice(0, 16)).not.toBe(x.slice(0, 16));
    await expect(decryptMeta(key, 'other', x)).rejects.toThrow();
  });
});

describe('UUIDv7', () => {
  it('has version 7, variant 10 and the ms timestamp up front', () => {
    const t = Date.UTC(2026, 11, 29, 12, 0, 0, 123);
    const id = uuidv7(t);
    expect(id).toMatch(UUIDV7_RE);
    expect(parseInt(id.slice(0, 8) + id.slice(9, 13), 16)).toBe(t);
  });
  it('sorts by time and is unique', () => {
    const ids = Array.from({ length: 500 }, (_, i) => uuidv7(1_700_000_000_000 + i));
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(Array.from({ length: 1000 }, () => uuidv7())).size).toBe(1000);
  });
  it('forces version and variant bits whatever the random bytes are', () => {
    expect(uuidv7(0, new Uint8Array(10).fill(0xff))).toMatch(UUIDV7_RE);
    expect(uuidv7(0, new Uint8Array(10))).toMatch(UUIDV7_RE);
  });
});
