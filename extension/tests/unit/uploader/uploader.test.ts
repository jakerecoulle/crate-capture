// F9 uploader: order, exactly-once, outage, restart, orphans, dead letters, retry (test-plan U/R cases).
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DB_NAME, _resetOutboxConnection, getRecord, listRecords, putCapture, sweep, transition, type OutboxRecord } from '../../../lib/outbox';
import { createUploader, DEAD_ACKED, OUTBOX_FAILED, type KV, type UploaderDeps } from '../../../lib/uploader';
import type { PostResult } from '../../../lib/api';
import type { CaptureMeta } from '../../../lib/meta';
import { SERVICE_UNREACHABLE } from '../../../lib/upload-health';

const rec = (id: string, created_at: number, state: OutboxRecord['state'] = 'pending'): OutboxRecord => ({
  capture_id: id,
  state,
  created_at,
  updated_at: created_at,
  attempts: 0,
  meta: { capture_id: id, audio: { sample_rate: 8000 }, region: { in_frame: 0, out_frame: 8000 } } as unknown as CaptureMeta,
  peak: 0.5,
  tab_muted: false,
  bytes: 4,
});
const wav = (n: number) => new Uint8Array([82, 73, 70, n]).buffer;

/** A fake service: stores by id like F6 (same id + same bytes → 200 duplicate). */
class FakeService {
  up = true;
  stored = new Map<string, number>();
  posts: string[] = [];
  next: ((id: string) => PostResult | undefined) | undefined;
  async post(_b: string, meta: any, w: ArrayBuffer): Promise<PostResult> {
    const id = meta.capture_id as string;
    this.posts.push(id);
    const forced = this.next?.(id);
    if (forced) return forced;
    if (!this.up) return { status: 'network', body: 'TypeError: Failed to fetch' };
    if (this.stored.has(id)) return { status: 200, body: { capture_id: id, state: 'received', duplicate: true } };
    this.stored.set(id, w.byteLength);
    return { status: 202, body: { capture_id: id, state: 'received' } };
  }
}

function harness(svc = new FakeService(), clock = { t: 1_000_000 }) {
  const store = new Map<string, unknown>();
  const kv: KV = { get: async (k) => store.get(k) as any, set: async (k, v) => void store.set(k, v) };
  const alerts: { code: string; message: string; source: string }[] = []; // raise() calls
  const notes: { code: string; message: string }[] = []; // dead-letter notifications
  const cleared: string[] = [];
  const drained: number[] = [];
  const changes: [string, string][] = [];
  const deps: UploaderDeps = {
    kv,
    base: async () => 'http://127.0.0.1:47823',
    post: (b, m, w) => svc.post(b, m, w),
    raise: async (code, message, source) => void alerts.push({ code, message, source }),
    resolve: async (code, source) => void cleared.push(`${code}/${source}`),
    notify: async (code, message) => void notes.push({ code, message }),
    changed: async (r, o) => void changes.push([r.capture_id, o]),
    drained: async (n) => void drained.push(n),
    log: async () => {},
    now: () => clock.t,
  };
  return { up: createUploader(deps), svc, store, alerts, notes, cleared, changes, drained, clock, deps };
}

const states = async () => Object.fromEntries((await listRecords()).map((r) => [r.capture_id, r.state]));

afterEach(async () => {
  _resetOutboxConnection();
  await new Promise<void>((res) => {
    const r = indexedDB.deleteDatabase(DB_NAME);
    r.onsuccess = r.onerror = r.onblocked = () => res();
  });
});

describe('order and exactly-once', () => {
  it('F9-U10/U16: 10-minute outage, 5 captures, 1-min retries → each stored once, in capture order; one alert', async () => {
    const h = harness();
    h.svc.up = false;
    for (let i = 0; i < 5; i++) await putCapture(rec(`c${i}`, 1000 + i), wav(i));
    for (let m = 0; m < 10; m++) {
      h.clock.t += 60_000;
      await h.up.drain();
    }
    expect(await states()).toEqual({ c0: 'pending', c1: 'pending', c2: 'pending', c3: 'pending', c4: 'pending' });
    expect(new Set(h.svc.posts)).toEqual(new Set(['c0'])); // the head blocks; later ones are never sent out of order
    // re-asserted on every failure past the threshold (8 of 10 drains); the alert layer notifies once
    expect(h.alerts.filter((a) => a.code === SERVICE_UNREACHABLE && a.source === 'upload')).toHaveLength(8);
    expect(h.alerts[0].message).toMatch(/Last error: NETWORK/);
    h.svc.up = true;
    h.svc.posts.length = 0;
    await h.up.drain();
    expect(h.svc.posts).toEqual(['c0', 'c1', 'c2', 'c3', 'c4']);
    expect([...h.svc.stored.keys()]).toEqual(['c0', 'c1', 'c2', 'c3', 'c4']);
    expect(Object.values(await states()).every((s) => s === 'done')).toBe(true);
    expect(h.cleared).toContain(`${SERVICE_UNREACHABLE}/upload`);
    expect(h.drained).toEqual([5]); // one /status refresh per drain, not per capture
  });

  it('F9-U12: a retryable failure (503) stops the drain; the next record waits', async () => {
    const h = harness();
    await putCapture(rec('a', 1), wav(1));
    await putCapture(rec('b', 2), wav(2));
    h.svc.next = (id) => (id === 'a' ? { status: 503, body: { error: { code: 'NOT_READY', message: 'x', retryable: true } } } : undefined);
    await h.up.drain();
    expect(h.svc.posts).toEqual(['a']);
    expect((await getRecord('a'))!.last_error?.code).toBe('NOT_READY');
    h.svc.next = undefined;
    await h.up.drain();
    expect(h.svc.posts).toEqual(['a', 'a', 'b']);
    expect((await getRecord('a'))!.last_error).toBeUndefined(); // cleared on success
  });

  it('F9-U13/U14: a dead record does not block later ones', async () => {
    const h = harness();
    await putCapture(rec('a', 1), wav(1));
    await putCapture(rec('b', 2), wav(2));
    h.svc.next = (id) => (id === 'a' ? { status: 400, body: { error: { code: 'INVALID_META', message: 'bad', retryable: false } } } : undefined);
    await h.up.drain();
    expect(await states()).toEqual({ a: 'dead', b: 'done' });
  });

  it('F9-R14/U44: five concurrent drains → one POST per capture', async () => {
    const h = harness();
    for (let i = 0; i < 3; i++) await putCapture(rec(`c${i}`, i), wav(i));
    await Promise.all([h.up.drain(), h.up.drain(), h.up.drain(), h.up.drain(), h.up.drain()]);
    expect(h.svc.posts).toEqual(['c0', 'c1', 'c2']);
  });

  it('a drain requested while one runs picks up a capture written meanwhile (no lost wake-up)', async () => {
    const h = harness();
    await putCapture(rec('a', 1), wav(1));
    const orig = h.svc.post.bind(h.svc);
    let injected = false;
    h.svc.post = async (b, m, w) => {
      if (!injected) {
        injected = true;
        await putCapture(rec('b', 2), wav(2));
        void h.up.drain();
      }
      return orig(b, m, w);
    };
    await h.up.drain();
    // The first run's claimNext may already see b; either way b is sent exactly once.
    await h.up.drain();
    expect(h.svc.posts).toEqual(['a', 'b']);
  });
});

describe('restart and killed worker', () => {
  it('F9-U20: restart with pending + orphaned uploading + done + dead: pending and orphan delivered in order, others untouched', async () => {
    const h = harness();
    await putCapture({ ...rec('a', 1, 'uploading'), updated_at: h.clock.t - 10_000 }, wav(1)); // fresh orphan (< 2 min)
    await putCapture(rec('b', 2), wav(2));
    await putCapture({ ...rec('c', 3, 'done'), done_at: h.clock.t }, wav(3));
    await putCapture(rec('d', 4, 'dead'), wav(4));
    await h.up.drain();
    expect(h.svc.posts).toEqual(['a', 'b']); // F9-U11: the orphan goes first, not after b
    expect(await states()).toEqual({ a: 'done', b: 'done', c: 'done', d: 'dead' });
  });

  it('F9-U40/U45: worker killed after the service stored it → re-POST is a 200 duplicate → done, no alert', async () => {
    const h = harness();
    await putCapture(rec('a', 1), wav(1));
    h.svc.stored.set('a', 4); // the first POST committed; the response never reached a live worker
    await transition('a', 'pending', 'uploading', { attempts: 1 }); // left behind by the killed worker
    await h.up.drain();
    expect(h.svc.posts).toEqual(['a']);
    expect(h.svc.stored.size).toBe(1);
    expect((await getRecord('a'))!.state).toBe('done');
    expect(h.alerts).toEqual([]);
  });

  it('F9-U41: fetch aborted mid-body (network) → pending → delivered once later', async () => {
    const h = harness();
    await putCapture(rec('a', 1), wav(1));
    h.svc.next = () => ({ status: 'network', body: 'AbortError' });
    await h.up.drain();
    expect((await getRecord('a'))!.state).toBe('pending');
    h.svc.next = undefined;
    await h.up.drain();
    expect([...h.svc.stored.keys()]).toEqual(['a']);
  });

  it('F9-U46: the CAS never regresses a done record to pending', async () => {
    await putCapture({ ...rec('a', 1, 'done'), done_at: 0 }, wav(1));
    expect(await transition('a', 'uploading', 'pending')).toBeUndefined();
    expect((await getRecord('a'))!.state).toBe('done');
  });

  it('F9-R11: housekeeping never deletes a dead letter', async () => {
    await putCapture({ ...rec('a', 1, 'dead'), updated_at: 0 }, wav(1));
    await sweep(1e13);
    expect((await getRecord('a'))!.state).toBe('dead');
  });

  it('F9-U23: audio is read one record at a time', async () => {
    const h = harness();
    const sizes: number[] = [];
    const orig = h.svc.post.bind(h.svc);
    h.svc.post = async (b, m, w) => {
      sizes.push(w.byteLength);
      return orig(b, m, w);
    };
    for (let i = 0; i < 20; i++) await putCapture(rec(`c${String(i).padStart(2, '0')}`, i), new Uint8Array(1_000_000).buffer);
    await h.up.drain();
    expect(sizes).toHaveLength(20);
    expect(sizes.every((s) => s === 1_000_000)).toBe(true);
  });
});

describe('drain failures (review S1)', () => {
  it('3 consecutive failed drain runs raise OUTBOX_FAILED; a good run resolves it', async () => {
    const h = harness();
    await putCapture(rec('a', 1), wav(1));
    let broken = true;
    const realBase = h.deps.base;
    h.deps.base = async () => {
      if (broken) throw new Error('IDB exploded');
      return realBase();
    };
    for (let i = 0; i < 3; i++) await h.up.drain();
    expect(h.alerts.map((a) => [a.code, a.source])).toEqual([[OUTBOX_FAILED, 'outbox']]);
    expect(h.alerts[0].message).toMatch(/3 times/);
    broken = false;
    await h.up.drain();
    expect(h.cleared).toContain(`${OUTBOX_FAILED}/outbox`);
    expect((await getRecord('a'))!.state).toBe('done');
  });
});

describe('dead letters', () => {
  for (const [status, code] of [
    [400, 'INVALID_META'],
    [409, 'ID_CONFLICT'],
    [413, 'TOO_LARGE'],
    [415, 'UNSUPPORTED_AUDIO'],
    [422, 'AUDIO_MISMATCH'],
    [403, 'FORBIDDEN_ORIGIN'],
    [421, 'MISDIRECTED'],
  ] as const) {
    it(`F9-U30..U33/U50/U53: ${status} ${code} → dead + red alert naming the code`, async () => {
      const h = harness();
      await putCapture(rec('a', 1), wav(1));
      h.svc.next = () => ({ status, body: { error: { code, message: `m${status}`, retryable: status === 422 } } });
      await h.up.drain();
      const r = (await getRecord('a'))!;
      expect(r.state).toBe('dead');
      expect(r.last_error).toMatchObject({ code, status });
      // review S5: a dead letter notifies and shows as N!; it is not an alert condition
      expect(h.alerts).toEqual([]);
      expect(h.notes).toHaveLength(1);
      expect(h.notes[0].code).toBe(code);
      expect(h.notes[0].message).toMatch(/Download WAV/);
      expect(h.cleared).toContain(`${SERVICE_UNREACHABLE}/upload`); // the service answered
      // a dead letter is the service answering: it never counts toward SERVICE_UNREACHABLE
      expect(h.store.get('uploadHealth')).toEqual({ failures: 0, alerted: false });
    });
  }

  it('F9-R12: 422 is never re-POSTed by the alarm', async () => {
    const h = harness();
    await putCapture(rec('a', 1), wav(1));
    h.svc.next = () => ({ status: 422, body: { error: { code: 'AUDIO_MISMATCH', message: 'sha', retryable: true } } });
    for (let i = 0; i < 5; i++) await h.up.drain();
    expect(h.svc.posts).toEqual(['a']);
  });

  it('F9-U42: 200 duplicate:true is done, never dead', async () => {
    const h = harness();
    await putCapture(rec('a', 1), wav(1));
    h.svc.next = () => ({ status: 200, body: { capture_id: 'a', state: 'inserted', duplicate: true } });
    await h.up.drain();
    expect((await getRecord('a'))!.state).toBe('done');
    expect(h.alerts).toEqual([]);
  });

  it('F9-R16: missing audio → dead AUDIO_MISSING, alert, no POST, not counted as unreachable', async () => {
    const h = harness();
    await putCapture(rec('a', 1), wav(1));
    const db = await new Promise<IDBDatabase>((res) => {
      const r = indexedDB.open(DB_NAME);
      r.onsuccess = () => res(r.result);
    });
    await new Promise<void>((res) => {
      const tx = db.transaction('audio', 'readwrite');
      tx.objectStore('audio').delete('a');
      tx.oncomplete = () => res();
    });
    db.close();
    await h.up.drain();
    expect(h.svc.posts).toEqual([]);
    expect((await getRecord('a'))!.last_error?.code).toBe('AUDIO_MISSING');
    expect(h.notes[0].code).toBe('AUDIO_MISSING');
    const s = await h.up.summary();
    expect(s.deadList[0].audioLost).toBe(true);
  });

  it('F9-U34/U35: Retry → pending → done once the service accepts; attempts kept', async () => {
    const h = harness();
    await putCapture(rec('a', 1), wav(1));
    h.svc.next = () => ({ status: 413, body: { error: { code: 'TOO_LARGE', message: 'big', retryable: false } } });
    await h.up.drain();
    await h.up.acknowledge('a');
    expect((await h.up.summary()).deadUnacked).toBe(0);
    h.svc.next = undefined;
    const r = await h.up.retry('a');
    expect(r.ok).toBe(true);
    const after = (await getRecord('a'))!;
    expect(after.state).toBe('done');
    expect(after.attempts).toBe(2);
    expect(h.store.get(DEAD_ACKED)).toEqual([]);
  });

  it('F9-U36: Retry of a still-failing record → dead again, one alert per attempt, no loop', async () => {
    const h = harness();
    await putCapture(rec('a', 1), wav(1));
    h.svc.next = () => ({ status: 415, body: { error: { code: 'UNSUPPORTED_AUDIO', message: 'x', retryable: false } } });
    await h.up.drain();
    const r = await h.up.retry('a');
    expect(r.ok).toBe(false);
    expect(h.svc.posts).toEqual(['a', 'a']);
    expect(h.notes).toHaveLength(2);
  });

  it('F9-U37: Retry is refused for pending, uploading and done records', async () => {
    const h = harness();
    await putCapture(rec('p', 1), wav(1));
    await putCapture(rec('u', 2, 'uploading'), wav(2));
    await putCapture({ ...rec('d', 3, 'done'), done_at: 0 }, wav(3));
    for (const id of ['p', 'u', 'd']) expect((await h.up.retry(id)).ok).toBe(false);
  });

  it('summary: dead list newest first, acknowledged flag, seconds from the region, counts', async () => {
    const h = harness();
    await putCapture(rec('a', 1, 'dead'), wav(1));
    await putCapture(rec('b', 2, 'dead'), wav(2));
    await putCapture(rec('c', 3), wav(3));
    await h.up.acknowledge('a');
    const s = await h.up.summary();
    expect(s).toMatchObject({ pending: 1, dead: 2, deadUnacked: 1 });
    expect(s.deadList.map((d) => [d.capture_id, d.acknowledged, d.seconds])).toEqual([
      ['b', false, 1],
      ['a', true, 1],
    ]);
  });
});

describe('multipart (F9-U55, real postCapture)', () => {
  it('sends meta JSON + audio/wav named buffer.wav; same bytes on every attempt', async () => {
    const { postCapture } = await import('../../../lib/api');
    const seen: { meta: string; name: string; type: string; bytes: number[] }[] = [];
    const fake = (async (_url: string, init: RequestInit) => {
      const f = init.body as FormData;
      const a = f.get('audio') as File;
      seen.push({ meta: String(f.get('meta')), name: a.name, type: a.type, bytes: [...new Uint8Array(await a.arrayBuffer())] });
      return new Response('{}', { status: 202 });
    }) as unknown as typeof fetch;
    for (let i = 0; i < 2; i++) await postCapture('http://x', { capture_id: 'a' }, wav(7), 1000, fake);
    expect(seen[0]).toEqual({ meta: '{"capture_id":"a"}', name: 'buffer.wav', type: 'audio/wav', bytes: [82, 73, 70, 7] });
    expect(seen[1]).toEqual(seen[0]);
  });

  it('a hung upload times out as a network error (retryable)', async () => {
    const { postCapture } = await import('../../../lib/api');
    const hang = ((_u: string, init: RequestInit) =>
      new Promise((_r, rej) => init.signal!.addEventListener('abort', () => rej(init.signal!.reason)))) as unknown as typeof fetch;
    const r = await postCapture('http://x', {}, wav(1), 20, hang);
    expect(r.status).toBe('network');
    expect(String(r.body)).toMatch(/timeout/);
  });
});
