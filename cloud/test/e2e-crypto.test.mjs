// node --test: the reference crypto round-trips and rejects tampering .
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { CHUNK, decryptDrop, encryptDrop, newKey, uuid7 } from './e2e-crypto.mjs';

test('round trip across chunk boundaries', () => {
  for (const len of [1, CHUNK - 1, CHUNK, CHUNK + 1, 3 * CHUNK + 7]) {
    const key = newKey();
    const id = uuid7();
    const audio = randomBytes(len);
    const d = encryptDrop(key, id, audio, { title: 'memo', mime: 'audio/mp4' });
    assert.equal(d.n, Math.ceil(len / CHUNK));
    assert.equal(d.bytes, len + 16 * d.n);
    d.chunks.slice(0, -1).forEach((c) => assert.equal(c.length, CHUNK + 16));
    const out = decryptDrop(key, id, d.meta, d.chunks);
    assert.deepEqual(out.audio, audio);
    assert.equal(out.meta.title, 'memo');
  }
});

test('tampering, reordering, a wrong drop id or key all fail as BAD_AUDIO', () => {
  const key = newKey();
  const id = uuid7();
  const d = encryptDrop(key, id, randomBytes(2 * CHUNK + 5), { title: 't', mime: 'audio/wav' });
  const flipped = d.chunks.map((c) => Buffer.from(c));
  flipped[1][10] ^= 1;
  assert.throws(() => decryptDrop(key, id, d.meta, flipped), /BAD_AUDIO/);
  assert.throws(() => decryptDrop(key, id, d.meta, [d.chunks[1], d.chunks[0], d.chunks[2]]), /BAD_AUDIO/);
  assert.throws(() => decryptDrop(key, uuid7(), d.meta, d.chunks), /BAD_AUDIO/);
  assert.throws(() => decryptDrop(newKey(), id, d.meta, d.chunks), /BAD_AUDIO/);
  assert.throws(() => decryptDrop(key, id, d.meta, d.chunks.slice(0, 2)), /BAD_AUDIO/);
});
