// IndexedDB: paired Macs (token + k_e2e live only here), drops and their local audio (kept until
// the drop is final so Retry and resume work across reloads).
import type { DropResult, DropState, LocalError } from './status';

export interface MacRecord {
  mac_id: string;
  mac_name: string;
  phone_id: string;
  phone_token: string;
  k: string; // k_e2e, base64url
  phone_name: string;
  paired_at: string;
  unpaired?: boolean; // got a 401: the Mac revoked this phone
}

export interface DropRecord {
  drop_id: string;
  mac_id: string;
  title: string;
  mime: string;
  bytes: number;
  n: number;
  created_at: string;
  nonce_prefix: string; // base64url; fixed per drop so a resume re-encrypts identically
  x_meta: string; // sent once; reused on resume
  state: DropState;
  progress: number;
  mac_online?: boolean;
  result?: DropResult;
  error?: LocalError;
  updated_at: number;
}

const DB_NAME = 'crate-capture';
const DB_VERSION = 1;

let dbp: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  dbp ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore('macs', { keyPath: 'mac_id' });
      db.createObjectStore('drops', { keyPath: 'drop_id' });
      db.createObjectStore('blobs'); // key = drop_id
      db.createObjectStore('kv');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

function wrap<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function store(name: string, mode: IDBTransactionMode = 'readonly'): Promise<IDBObjectStore> {
  return (await open()).transaction(name, mode).objectStore(name);
}

export const db = {
  async macs(): Promise<MacRecord[]> {
    const all = (await wrap((await store('macs')).getAll())) as MacRecord[];
    return all.sort((a, b) => a.paired_at.localeCompare(b.paired_at));
  },
  async getMac(id: string): Promise<MacRecord | undefined> {
    return wrap((await store('macs')).get(id));
  },
  async putMac(m: MacRecord): Promise<void> {
    await wrap((await store('macs', 'readwrite')).put(m));
  },
  async deleteMac(id: string): Promise<void> {
    await wrap((await store('macs', 'readwrite')).delete(id));
  },

  async drops(): Promise<DropRecord[]> {
    const all = (await wrap((await store('drops')).getAll())) as DropRecord[];
    return all.sort((a, b) => b.drop_id.localeCompare(a.drop_id)); // UUIDv7: newest first
  },
  async getDrop(id: string): Promise<DropRecord | undefined> {
    return wrap((await store('drops')).get(id));
  },
  async putDrop(d: DropRecord): Promise<void> {
    d.updated_at = Date.now();
    await wrap((await store('drops', 'readwrite')).put(d));
  },
  async deleteDrop(id: string): Promise<void> {
    await wrap((await store('drops', 'readwrite')).delete(id));
    await wrap((await store('blobs', 'readwrite')).delete(id));
  },

  async getBlob(id: string): Promise<Blob | undefined> {
    return wrap((await store('blobs')).get(id));
  },
  async putBlob(id: string, b: Blob): Promise<void> {
    await wrap((await store('blobs', 'readwrite')).put(b, id));
  },
  async deleteBlob(id: string): Promise<void> {
    await wrap((await store('blobs', 'readwrite')).delete(id));
  },

  async getKv<T>(k: string): Promise<T | undefined> {
    return wrap((await store('kv')).get(k));
  },
  async setKv(k: string, v: unknown): Promise<void> {
    await wrap((await store('kv', 'readwrite')).put(v, k));
  },
};
