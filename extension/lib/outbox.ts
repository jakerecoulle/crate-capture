// Durable IndexedDB outbox (spec §3.4): pending → uploading → done | dead.
// A record (metadata + whole-buffer WAV) is written here BEFORE any upload is attempted.
// Records and audio live in two stores so listing never loads 50 MB buffers.

import type { CaptureMeta } from './meta';

export type OutboxState = 'pending' | 'uploading' | 'done' | 'dead';

export interface OutboxError {
  code: string; // service error.code (UPPER_SNAKE), 'NETWORK', 'AUDIO_MISSING', 'HTTP_<n>', or 'SILENT_CAPTURE' (alert only)
  message: string;
  status?: number;
}

export interface OutboxRecord {
  capture_id: string;
  state: OutboxState;
  created_at: number;
  updated_at: number;
  attempts: number;
  meta: CaptureMeta;
  peak: number; // region peak; 0 = digital silence
  tab_muted: boolean;
  bytes: number;
  last_error?: OutboxError;
  /** R1 alert raised by the extension itself (SILENT_CAPTURE); the capture is still uploaded with the flags */
  alert?: OutboxError;
  done_at?: number;
}

export const DB_NAME = 'crate-capture';
const DB_VERSION = 1;
const RECORDS = 'outbox';
const AUDIO = 'audio';
export const UPLOADING_STALE_MS = 2 * 60_000;
export const DONE_KEEP_MS = 24 * 3600_000;

let dbp: Promise<IDBDatabase> | undefined;

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((res, rej) => {
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((res, rej) => {
    tx.oncomplete = () => res();
    tx.onerror = () => rej(tx.error ?? new DOMException('transaction failed', 'AbortError'));
    tx.onabort = () => rej(tx.error ?? new Error('transaction aborted'));
  });
}

export function openOutbox(): Promise<IDBDatabase> {
  dbp ??= new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, DB_VERSION);
    r.onupgradeneeded = () => {
      const db = r.result;
      const s = db.createObjectStore(RECORDS, { keyPath: 'capture_id' });
      s.createIndex('state', 'state');
      db.createObjectStore(AUDIO);
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => {
      dbp = undefined;
      rej(r.error);
    };
  });
  return dbp;
}

/** Test helper: forget the cached connection (after deleting the database). */
export function _resetOutboxConnection() {
  dbp?.then((d) => d.close()).catch(() => {});
  dbp = undefined;
}

/** Write record + audio in one transaction; resolves only after it commits, rejects (nothing written) otherwise. */
export async function putCapture(rec: OutboxRecord, wav: ArrayBuffer): Promise<void> {
  const db = await openOutbox();
  const tx = db.transaction([RECORDS, AUDIO], 'readwrite');
  const committed = done(tx);
  try {
    tx.objectStore(RECORDS).put(rec);
    tx.objectStore(AUDIO).put(wav, rec.capture_id);
  } catch (e) {
    // A synchronous throw (e.g. DataCloneError) must not let the record commit without its audio.
    committed.catch(() => undefined);
    tx.abort();
    throw e;
  }
  await committed;
}

export async function getRecord(id: string): Promise<OutboxRecord | undefined> {
  const db = await openOutbox();
  return req(db.transaction(RECORDS).objectStore(RECORDS).get(id));
}

export async function getAudio(id: string): Promise<ArrayBuffer | undefined> {
  const db = await openOutbox();
  return req(db.transaction(AUDIO).objectStore(AUDIO).get(id));
}

export async function listRecords(state?: OutboxState): Promise<OutboxRecord[]> {
  const db = await openOutbox();
  const s = db.transaction(RECORDS).objectStore(RECORDS);
  const all: OutboxRecord[] = await req(state ? s.index('state').getAll(state) : s.getAll());
  return all.sort((a, b) => a.created_at - b.created_at || (a.capture_id < b.capture_id ? -1 : 1));
}

/** Compare-and-set state change. Returns the updated record, or undefined if the record is not in `from`. */
export async function transition(
  id: string,
  from: OutboxState | OutboxState[],
  to: OutboxState,
  patch: Partial<OutboxRecord> = {},
  now = Date.now(),
): Promise<OutboxRecord | undefined> {
  const froms = Array.isArray(from) ? from : [from];
  const db = await openOutbox();
  const tx = db.transaction(RECORDS, 'readwrite');
  const s = tx.objectStore(RECORDS);
  const cur: OutboxRecord | undefined = await req(s.get(id));
  let next: OutboxRecord | undefined;
  if (cur && froms.includes(cur.state)) {
    next = { ...cur, ...patch, state: to, updated_at: now };
    if (to === 'done') next.done_at = now;
    s.put(next);
  }
  await done(tx);
  return next;
}

/** Oldest pending record → uploading (attempts + 1). Undefined when nothing is pending. */
export async function claimNext(now = Date.now()): Promise<OutboxRecord | undefined> {
  for (const r of await listRecords('pending')) {
    const c = await transition(r.capture_id, 'pending', 'uploading', { attempts: r.attempts + 1 }, now);
    if (c) return c;
  }
  return undefined;
}

/** Housekeeping: stale uploading → pending; done older than 24 h → deleted (record and audio). */
export async function sweep(now = Date.now()): Promise<{ reset: number; deleted: number }> {
  let reset = 0;
  let deleted = 0;
  for (const r of await listRecords('uploading')) {
    if (now - r.updated_at > UPLOADING_STALE_MS && (await transition(r.capture_id, 'uploading', 'pending', {}, now))) reset++;
  }
  const db = await openOutbox();
  for (const r of await listRecords('done')) {
    if (now - (r.done_at ?? r.updated_at) > DONE_KEEP_MS) {
      const tx = db.transaction([RECORDS, AUDIO], 'readwrite');
      tx.objectStore(RECORDS).delete(r.capture_id);
      tx.objectStore(AUDIO).delete(r.capture_id);
      await done(tx);
      deleted++;
    }
  }
  return { reset, deleted };
}

// 422 AUDIO_MISMATCH is "retryable" in the service contract, but the stored bytes never change, so a
// re-POST can only fail again: the outbox treats it as final (review minor 6).
const NON_RETRYABLE = new Set([400, 409, 413, 415, 422]);

/**
 * Map an upload outcome to the next outbox state (spec §3.1).
 * 2xx → done. 400/409/413/415/422, or a body with error.retryable=false → dead. Anything else
 * (503, 507, 5xx, network errors) → pending, to be retried.
 */
export function classifyResponse(
  status: number | 'network',
  body?: unknown,
): { state: 'done' | 'dead' | 'pending'; error?: OutboxError } {
  if (status === 'network') return { state: 'pending', error: { code: 'NETWORK', message: String(body ?? 'fetch failed') } };
  if (status >= 200 && status < 300) return { state: 'done' };
  const e = (body as { error?: { code?: string; message?: string; retryable?: boolean } } | undefined)?.error;
  const error: OutboxError = { code: e?.code ?? `HTTP_${status}`, message: e?.message ?? `HTTP ${status}`, status };
  if (status === 422 || e?.retryable === false || (e?.retryable === undefined && NON_RETRYABLE.has(status))) return { state: 'dead', error };
  return { state: 'pending', error };
}
