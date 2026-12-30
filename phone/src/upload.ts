// Encrypt + resumable upload of one drop (relay-v1: PUT header → PUT the chunks it lacks).
import { ApiError, type RelayApi } from './api';
import {
  b64urlDecode, b64urlEncode, chunkCount, chunkRange, cipherBytes, encryptChunk, encryptMeta, importKey,
  NONCE_PREFIX_BYTES, randomBytes, uuidv7,
} from './crypto';
import type { DropRecord, MacRecord } from './db';

export interface NewDropInput {
  title: string;
  mime: string;
  bytes: number;
}

/** Make the drop record: id, nonce prefix and the encrypted X-Meta (fixed for the drop's life). */
export async function prepareDrop(mac: MacRecord, input: NewDropInput, now = new Date()): Promise<DropRecord> {
  const drop_id = uuidv7(now.getTime());
  const n = chunkCount(input.bytes);
  const nonce_prefix = b64urlEncode(randomBytes(NONCE_PREFIX_BYTES));
  const created_at = now.toISOString();
  const key = await importKey(mac.k);
  const x_meta = await encryptMeta(key, drop_id, {
    title: input.title, mime: input.mime, created_at, bytes: input.bytes, n, nonce_prefix,
  });
  return {
    drop_id, mac_id: mac.mac_id, title: input.title, mime: input.mime, bytes: input.bytes, n, created_at,
    nonce_prefix, x_meta, state: 'local', progress: 0, updated_at: now.getTime(),
  };
}

export interface UploadDeps {
  api: RelayApi;
  save: (d: DropRecord) => Promise<void>; // persist + re-render
  sleep?: (ms: number) => Promise<void>;
  retries?: number; // per chunk, for network/5xx errors
}

// RELAY_PAUSED is a 503 that lasts hours: not worth retrying in a loop.
const transient = (e: unknown): boolean =>
  e instanceof ApiError && e.code !== 'RELAY_PAUSED' && (e.status === 0 || e.status >= 500 || e.code === 'NETWORK' || e.code === 'SERVER');

/**
 * Upload (or resume) one drop. Never throws: on error the drop gets `error` and stays resumable.
 * Returns the server chunk indices that were sent in this run (for tests and the bench).
 */
export async function uploadDrop(drop: DropRecord, mac: MacRecord, blob: Blob, deps: UploadDeps): Promise<number[]> {
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const retries = deps.retries ?? 3;
  const sent: number[] = [];
  delete drop.error;
  try {
    if (blob.size !== drop.bytes) throw new ApiError(0, 'BAD_FILE', 'The audio changed since it was picked');
    const key = await importKey(mac.k);
    const prefix = b64urlDecode(drop.nonce_prefix);
    const hdr = await deps.api.putHeader(mac.phone_token, drop.drop_id, drop.x_meta, drop.n, cipherBytes(drop.bytes));
    if (hdr.state !== 'uploading') {
      // Already complete on the relay: just pick up its state.
      drop.state = hdr.state;
      drop.progress = 1;
      await deps.save(drop);
      return sent;
    }
    const have = new Set(hdr.have ?? []);
    drop.state = 'uploading';
    drop.progress = have.size / drop.n;
    await deps.save(drop);
    for (let i = 0; i < drop.n; i++) {
      if (have.has(i)) continue;
      const [a, b] = chunkRange(i, drop.bytes);
      const plain = new Uint8Array(await blob.slice(a, b).arrayBuffer());
      const body = await encryptChunk(key, prefix, drop.drop_id, i, drop.n, plain);
      for (let attempt = 0; ; attempt++) {
        try {
          await deps.api.putChunk(mac.phone_token, drop.drop_id, i, body);
          break;
        } catch (e) {
          if (!transient(e) || attempt >= retries) throw e;
          await sleep(400 * 2 ** attempt);
        }
      }
      sent.push(i);
      have.add(i);
      drop.progress = have.size / drop.n;
      await deps.save(drop);
    }
    drop.state = 'uploaded';
    drop.progress = 1;
    await deps.save(drop);
  } catch (e) {
    const err = e instanceof ApiError ? e : new ApiError(0, 'NETWORK', (e as Error).message);
    drop.error = { code: err.code, message: err.message };
    await deps.save(drop);
  }
  return sent;
}
