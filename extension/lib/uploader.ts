// SW-owned uploader (spec §3.4, F9): drains the IndexedDB outbox oldest-first to POST /v1/captures.
// - Single flight per worker; a drain requested while one runs makes it loop once more (no lost wake-up).
// - Only the service worker uploads and drains are single-flight, so an `uploading` record seen when a
//   drain starts is an orphan of a killed worker: it goes back to `pending` at once (plan D1), which keeps
//   capture order and never re-POSTs a live upload. The service dedupes a re-POST (200 duplicate:true).
// - A retryable failure stops the drain (order kept); a dead record never blocks later ones.
// - Dead letters: Retry (CAS dead → pending) and Dismiss (acknowledge; the record and WAV are kept).
import { classifyResponse, claimNext, getAudio, listRecords, openOutbox, sweep, transition, type OutboxError, type OutboxRecord } from './outbox';
import { postCapture, type PostResult } from './api';
import { HEALTHY, nextUploadHealth, SERVICE_UNREACHABLE, UNREACHABLE_AFTER, type UploadHealth } from './upload-health';

/** Minimal key-value store (chrome.storage.local in the worker, a Map in tests). */
export interface KV {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
}

export type Outcome = 'done' | 'pending' | 'dead';

export interface UploaderDeps {
  kv: KV;
  base(): Promise<string>;
  post?: (base: string, meta: unknown, wav: ArrayBuffer) => Promise<PostResult>;
  raiseAlert(code: string, message: string): Promise<void>;
  /** Remove lastAlert if (and only if) it carries this code. */
  clearAlert(code: string): Promise<void>;
  /** After every upload outcome (lastCapture mirror, badge, status refresh on done). */
  changed(rec: OutboxRecord, outcome: Outcome): Promise<void>;
  log(level: 'info' | 'warn' | 'error', msg: string, data?: unknown): Promise<void>;
  now?: () => number;
}

export const DEAD_ACKED = 'deadAcked';
export const UPLOAD_HEALTH = 'uploadHealth';

export interface OutboxSummary {
  pending: number; // pending + uploading
  dead: number; // all dead letters
  deadUnacked: number; // dead letters not dismissed (badge)
  done: number;
  deadList: DeadLetter[];
  pendingList: { capture_id: string; created_at: number; attempts: number; last_error?: OutboxError; seconds: number }[];
}

export interface DeadLetter {
  capture_id: string;
  created_at: number;
  updated_at: number;
  attempts: number;
  seconds: number;
  bytes: number;
  error?: OutboxError;
  acknowledged: boolean;
  audioLost: boolean;
}

/** Plain-words explanation for a dead letter (shown in the popup and the alert). */
export function explain(e: OutboxError | undefined): string {
  if (!e) return 'rejected by the service';
  switch (e.code) {
    case 'FORBIDDEN_ORIGIN':
      return `${e.message}. The service does not accept this extension id: check extension_id in the service config.`;
    case 'MISDIRECTED':
      return `${e.message}. Check the service URL in the popup settings (use 127.0.0.1 or localhost).`;
    case 'ID_CONFLICT':
      return `${e.message}. The capture id was already used with different audio.`;
    case 'AUDIO_MISSING':
      return 'The audio of this capture is lost from browser storage; it cannot be uploaded or downloaded.';
    default:
      return e.message;
  }
}

const regionSeconds = (r: OutboxRecord) => {
  const reg = r.meta?.region;
  const sr = Number(r.meta?.audio?.sample_rate);
  return reg && sr > 0 ? (reg.out_frame - reg.in_frame) / sr : 0;
};

export function createUploader(d: UploaderDeps) {
  const now = d.now ?? (() => Date.now());
  const post = d.post ?? ((b, m, w) => postCapture(b, m, w));
  let draining: Promise<void> | undefined;
  let again = false;

  async function acked(): Promise<string[]> {
    return (await d.kv.get<string[]>(DEAD_ACKED)) ?? [];
  }

  async function trackHealth(outcome: Outcome) {
    const cur = (await d.kv.get<UploadHealth>(UPLOAD_HEALTH)) ?? HEALTHY;
    const { health, action } = nextUploadHealth(cur, outcome);
    await d.kv.set(UPLOAD_HEALTH, health);
    if (action === 'alert') {
      await d.raiseAlert(
        SERVICE_UNREACHABLE,
        `The crate-capture service did not accept uploads ${UNREACHABLE_AFTER} times in a row. Captures are kept and retried every minute. Is the service running?`,
      );
    } else if (action === 'clear') {
      await d.clearAlert(SERVICE_UNREACHABLE);
      await d.log('info', 'service reachable again');
    }
  }

  async function upload(rec: OutboxRecord): Promise<Outcome> {
    const wav = await getAudio(rec.capture_id);
    let outcome: { state: Outcome; error?: OutboxError };
    if (!wav) {
      outcome = { state: 'dead', error: { code: 'AUDIO_MISSING', message: 'audio not in IndexedDB' } };
    } else {
      const res = await post(await d.base(), rec.meta, wav);
      outcome = classifyResponse(res.status, res.body);
    }
    const patch: Partial<OutboxRecord> = outcome.state === 'done' ? { last_error: undefined } : { last_error: outcome.error };
    const next = await transition(rec.capture_id, 'uploading', outcome.state, patch, now());
    if (!next) await d.log('warn', 'upload: record left uploading meanwhile', { capture_id: rec.capture_id });
    await d.log(outcome.state === 'dead' ? 'error' : 'info', `upload → ${outcome.state}`, {
      capture_id: rec.capture_id,
      attempts: rec.attempts,
      error: outcome.error,
    });
    if (outcome.state === 'dead') {
      // Final (incl. 422): red alert + notification; the popup lists it with Download WAV and Retry.
      await d.raiseAlert(
        outcome.error?.code ?? 'UPLOAD_REJECTED',
        `Capture rejected by the service: ${explain(outcome.error)} The WAV stays available (popup: Download WAV / Retry).`,
      );
    }
    // A missing WAV says nothing about the service.
    if (wav) await trackHealth(outcome.state);
    await d.changed(next ?? { ...rec, state: outcome.state, last_error: outcome.error }, outcome.state);
    return outcome.state;
  }

  async function recoverOrphans() {
    for (const r of await listRecords('uploading')) {
      if (await transition(r.capture_id, 'uploading', 'pending', {}, now())) {
        await d.log('warn', 'orphaned upload reset to pending', { capture_id: r.capture_id, attempts: r.attempts });
      }
    }
  }

  async function runOnce() {
    await recoverOrphans();
    await sweep(now());
    for (;;) {
      const rec = await claimNext(now());
      if (!rec) break;
      if ((await upload(rec)) === 'pending') break;
    }
  }

  /** Upload every pending record, oldest first. Concurrent calls share one run (plus one rerun). */
  function drain(): Promise<void> {
    if (draining) {
      again = true;
      return draining;
    }
    draining = (async () => {
      try {
        do {
          again = false;
          await runOnce();
        } while (again);
      } catch (e) {
        await d.log('error', 'drain failed', { error: String((e as Error)?.message ?? e) });
      } finally {
        draining = undefined;
      }
    })();
    return draining;
  }

  /** Dead → pending, then drain. Refused for any other state (no double upload). */
  async function retry(id: string): Promise<{ ok: boolean; error?: string }> {
    const r = await transition(id, 'dead', 'pending', {}, now());
    if (!r) return { ok: false, error: 'only a failed (dead) capture can be retried' };
    await d.kv.set(DEAD_ACKED, (await acked()).filter((x) => x !== id));
    await d.log('info', 'retry dead capture', { capture_id: id });
    await drain();
    const after = (await listRecords()).find((x) => x.capture_id === id);
    return { ok: after?.state !== 'dead', error: after?.state === 'dead' ? explain(after.last_error) : undefined };
  }

  /** Dismiss a dead letter from the badge. The record and its WAV stay (no data deleted). */
  async function acknowledge(id: string): Promise<{ ok: boolean }> {
    const a = await acked();
    if (!a.includes(id)) await d.kv.set(DEAD_ACKED, [...a, id]);
    return { ok: true };
  }

  async function summary(): Promise<OutboxSummary> {
    const recs = await listRecords();
    const a = new Set(await acked());
    const dead = recs.filter((r) => r.state === 'dead');
    const audio = await Promise.all(dead.map(async (r) => r.last_error?.code === 'AUDIO_MISSING' || !(await hasAudio(r.capture_id))));
    const pend = recs.filter((r) => r.state === 'pending' || r.state === 'uploading');
    return {
      pending: pend.length,
      dead: dead.length,
      deadUnacked: dead.filter((r) => !a.has(r.capture_id)).length,
      done: recs.filter((r) => r.state === 'done').length,
      deadList: dead
        .map((r, i) => ({
          capture_id: r.capture_id,
          created_at: r.created_at,
          updated_at: r.updated_at,
          attempts: r.attempts,
          seconds: regionSeconds(r),
          bytes: r.bytes,
          error: r.last_error,
          acknowledged: a.has(r.capture_id),
          audioLost: audio[i],
        }))
        .reverse(),
      pendingList: pend.map((r) => ({ capture_id: r.capture_id, created_at: r.created_at, attempts: r.attempts, last_error: r.last_error, seconds: regionSeconds(r) })),
    };
  }

  return { drain, retry, acknowledge, summary, isDraining: () => !!draining };
}

/** Key-only lookup: never loads the (up to 50 MB) buffer. 'audio' is the outbox's audio store (lib/outbox.ts). */
async function hasAudio(id: string): Promise<boolean> {
  const db = await openOutbox();
  return new Promise((res, rej) => {
    const r = db.transaction('audio').objectStore('audio').getKey(id);
    r.onsuccess = () => res(r.result !== undefined);
    r.onerror = () => rej(r.error);
  });
}
