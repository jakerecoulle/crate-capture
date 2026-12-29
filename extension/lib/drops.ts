// v2 outbox (draft-pragmatist §2 step 2): every take is written here BEFORE any network call.
// A new database (crate-capture-v2): the v1 outbox is left as it was, nothing of the user's is deleted.
//
//   waiting ──deliver──▶ sending ──200──▶ placed (audio dropped after 24 h)
//      ▲                    │ refused/timeout ─▶ waiting   (Drop in)
//      │                    │ retryable error ─▶ failed    (Retry)
//      └────── Retry ───────┘ final error     ─▶ final     (SILENT, CLIP_CREATE_FAILED, …)

export type DropState = 'waiting' | 'sending' | 'placed' | 'failed' | 'final';

export interface DropResult {
  id: string;
  state: string; // 'placed' | 'duplicate'
  track_number?: number;
  track_name?: string;
  bar?: number;
  beat_time?: number;
  file_path?: string;
  trimmed_ms?: { head: number; tail: number };
  dur_s?: number;
  arranger_visible?: boolean;
}

export interface DropError {
  code: string;
  message: string;
  fix?: string;
  track_number?: number;
}

export interface DropRecord {
  id: string; // uuidv7, = X-Drop-Id
  name: string; // X-Drop-Name (decoded)
  state: DropState;
  created_at: number;
  updated_at: number;
  /** song beats at Record when Live was playing (X-Drop-At); undefined = "playhead" */
  at_beats?: number;
  seconds: number;
  peak: number;
  bytes: number;
  sample_rate: number;
  attempts: number;
  /** why the take ended early (MAX_LENGTH, STREAM_ENDED) */
  notice?: string;
  result?: DropResult;
  error?: DropError;
}

export const DB_NAME = 'crate-capture-v2';
const VERSION = 1;
const RECS = 'drops';
const AUDIO = 'audio';
export const KEEP_MS = 24 * 3600_000;

let dbp: Promise<IDBDatabase> | undefined;

const req = <T>(r: IDBRequest<T>) =>
  new Promise<T>((res, rej) => {
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
const done = (tx: IDBTransaction) =>
  new Promise<void>((res, rej) => {
    tx.oncomplete = () => res();
    tx.onerror = () => rej(tx.error ?? new Error('transaction failed'));
    tx.onabort = () => rej(tx.error ?? new Error('transaction aborted'));
  });

function open(): Promise<IDBDatabase> {
  dbp ??= new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, VERSION);
    r.onupgradeneeded = () => {
      r.result.createObjectStore(RECS, { keyPath: 'id' });
      r.result.createObjectStore(AUDIO);
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => {
      dbp = undefined;
      rej(r.error);
    };
  });
  return dbp;
}

export function _reset() {
  dbp?.then((d) => d.close()).catch(() => {});
  dbp = undefined;
}

/** Record + audio in one transaction; resolves only once committed. */
export async function putDrop(rec: DropRecord, wav: ArrayBuffer): Promise<void> {
  const db = await open();
  const tx = db.transaction([RECS, AUDIO], 'readwrite');
  const c = done(tx);
  tx.objectStore(RECS).put(rec);
  tx.objectStore(AUDIO).put(wav, rec.id);
  await c;
}

export async function getDrop(id: string): Promise<DropRecord | undefined> {
  return req((await open()).transaction(RECS).objectStore(RECS).get(id));
}

export async function getAudio(id: string): Promise<ArrayBuffer | undefined> {
  return req((await open()).transaction(AUDIO).objectStore(AUDIO).get(id));
}

export async function listDrops(state?: DropState): Promise<DropRecord[]> {
  const all: DropRecord[] = await req((await open()).transaction(RECS).objectStore(RECS).getAll());
  return all.filter((r) => !state || r.state === state).sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1));
}

/** Compare-and-set: changes the record only if it is in one of `from`. */
export async function transition(id: string, from: DropState[], to: DropState, patch: Partial<DropRecord> = {}, now = Date.now()) {
  const tx = (await open()).transaction(RECS, 'readwrite');
  const s = tx.objectStore(RECS);
  const cur: DropRecord | undefined = await req(s.get(id));
  let next: DropRecord | undefined;
  if (cur && from.includes(cur.state)) {
    next = { ...cur, ...patch, state: to, updated_at: now };
    s.put(next);
  }
  await done(tx);
  return next;
}

/** Placed or final drops older than 24 h go (record and audio). Waiting/failed takes are never deleted. */
export async function sweep(now = Date.now()): Promise<number> {
  const db = await open();
  let n = 0;
  for (const r of await listDrops()) {
    if ((r.state === 'placed' || r.state === 'final') && now - r.updated_at > KEEP_MS) {
      const tx = db.transaction([RECS, AUDIO], 'readwrite');
      tx.objectStore(RECS).delete(r.id);
      tx.objectStore(AUDIO).delete(r.id);
      await done(tx);
      n++;
    }
  }
  return n;
}

/** D5: a take older than 10 min never auto-sends; it waits for "Drop in". */
export function isStale(rec: Pick<DropRecord, 'created_at'>, now: number, staleMs = 10 * 60_000): boolean {
  return now - rec.created_at > staleMs;
}
