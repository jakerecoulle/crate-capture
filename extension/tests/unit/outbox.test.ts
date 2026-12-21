import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DB_NAME,
  DONE_KEEP_MS,
  UPLOADING_STALE_MS,
  _resetOutboxConnection,
  claimNext,
  classifyResponse,
  getAudio,
  getRecord,
  listRecords,
  putCapture,
  sweep,
  transition,
  type OutboxRecord,
} from '../../lib/outbox';
import type { CaptureMeta } from '../../lib/meta';

const rec = (id: string, created_at: number, state: OutboxRecord['state'] = 'pending'): OutboxRecord => ({
  capture_id: id,
  state,
  created_at,
  updated_at: created_at,
  attempts: 0,
  meta: { capture_id: id } as CaptureMeta,
  peak: 0.5,
  tab_muted: false,
  bytes: 8,
});
const wav = (n: number) => new Uint8Array([1, 2, 3, n]).buffer;

afterEach(async () => {
  vi.restoreAllMocks();
  _resetOutboxConnection();
  await new Promise<void>((res) => {
    const r = indexedDB.deleteDatabase(DB_NAME);
    r.onsuccess = r.onerror = r.onblocked = () => res();
  });
});

describe('outbox', () => {
  it('stores record and audio durably, then reads them back', async () => {
    await putCapture(rec('a', 1), wav(9));
    _resetOutboxConnection(); // a fresh connection (as after a SW restart) still sees it
    expect((await getRecord('a'))?.state).toBe('pending');
    expect(new Uint8Array((await getAudio('a'))!)).toEqual(new Uint8Array([1, 2, 3, 9]));
  });

  it('claims pending records oldest first and counts attempts', async () => {
    await putCapture(rec('b', 2), wav(2));
    await putCapture(rec('a', 1), wav(1));
    await putCapture(rec('c', 3, 'dead'), wav(3));
    const first = await claimNext(10);
    expect([first?.capture_id, first?.state, first?.attempts, first?.updated_at]).toEqual(['a', 'uploading', 1, 10]);
    expect((await claimNext(11))?.capture_id).toBe('b');
    expect(await claimNext(12)).toBeUndefined(); // dead is never claimed
  });

  it('transition is compare-and-set', async () => {
    await putCapture(rec('a', 1), wav(1));
    expect(await transition('a', 'uploading', 'done')).toBeUndefined();
    expect((await getRecord('a'))?.state).toBe('pending');
    const d = await transition('a', 'pending', 'done', {}, 50);
    expect([d?.state, d?.done_at]).toEqual(['done', 50]);
    expect(await transition('missing', 'pending', 'done')).toBeUndefined();
  });

  it('sweep resets stale uploading records and deletes done ones after 24 h', async () => {
    await putCapture(rec('up-old', 0, 'uploading'), wav(1));
    await putCapture({ ...rec('up-new', 0, 'uploading'), updated_at: 1000 }, wav(2));
    await putCapture({ ...rec('done-old', 0, 'done'), done_at: 0 }, wav(3));
    await putCapture({ ...rec('done-new', 0, 'done'), done_at: DONE_KEEP_MS }, wav(4));
    await putCapture(rec('dead', 0, 'dead'), wav(5));
    const now = DONE_KEEP_MS + 1;
    expect(UPLOADING_STALE_MS).toBe(120_000);
    const r = await sweep(now);
    expect(r).toEqual({ reset: 2, deleted: 1 });
    expect((await getRecord('up-old'))?.state).toBe('pending');
    expect(await getRecord('done-old')).toBeUndefined();
    expect(await getAudio('done-old')).toBeUndefined();
    expect((await listRecords()).map((x) => x.capture_id).sort()).toEqual(['dead', 'done-new', 'up-new', 'up-old']);
  });

  it('an uploading record younger than 2 min is left alone', async () => {
    await putCapture({ ...rec('u', 0, 'uploading'), updated_at: 0 }, wav(1));
    expect(await sweep(UPLOADING_STALE_MS)).toEqual({ reset: 0, deleted: 0 });
    expect((await getRecord('u'))?.state).toBe('uploading');
  });
});

describe('putCapture failure is atomic (M1: a retry never finds a half record)', () => {
  const realPut = IDBObjectStore.prototype.put;

  it('quota abort while writing the audio → rejects, no record, no audio', async () => {
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args: any[]) {
      const r = (realPut as any).apply(this, args);
      if (this.name === 'audio') this.transaction.abort(); // how Chrome surfaces QuotaExceededError: the tx aborts
      return r;
    });
    await expect(putCapture(rec('q', 1), wav(1))).rejects.toBeTruthy();
    vi.restoreAllMocks();
    expect(await getRecord('q')).toBeUndefined();
    expect(await getAudio('q')).toBeUndefined();
    expect(await listRecords()).toEqual([]);
  });

  it('a synchronous throw from put (QuotaExceededError) → rejects with it, nothing written', async () => {
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args: any[]) {
      if (this.name === 'audio') throw new DOMException('quota', 'QuotaExceededError');
      return (realPut as any).apply(this, args);
    });
    await expect(putCapture(rec('s', 1), wav(1))).rejects.toMatchObject({ name: 'QuotaExceededError' });
    vi.restoreAllMocks();
    expect(await getRecord('s')).toBeUndefined();
  });

  it('after a failure the same capture can be written (retry)', async () => {
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(() => {
      throw new DOMException('quota', 'QuotaExceededError');
    });
    await expect(putCapture(rec('r', 1), wav(1))).rejects.toBeTruthy();
    vi.restoreAllMocks();
    await putCapture(rec('r', 1), wav(1));
    expect((await listRecords()).map((x) => x.capture_id)).toEqual(['r']);
  });
});

describe('classifyResponse (spec §3.1)', () => {
  it.each([200, 202])('%i → done', (s) => expect(classifyResponse(s).state).toBe('done'));
  it.each([400, 409, 413, 415, 422])('%i → dead (422: same bytes can only fail again)', (s) => expect(classifyResponse(s).state).toBe('dead'));
  it.each([503, 507, 500, 404])('%i → pending (retry)', (s) => expect(classifyResponse(s).state).toBe('pending'));
  it('network error → pending', () => expect(classifyResponse('network', 'TypeError: Failed to fetch')).toMatchObject({ state: 'pending', error: { code: 'NETWORK' } }));
  it('the body retryable flag wins over the status', () => {
    expect(classifyResponse(422, { error: { code: 'AUDIO_MISMATCH', message: 'm', retryable: false } }).state).toBe('dead');
    expect(classifyResponse(409, { error: { code: 'X', message: 'm', retryable: true } }).state).toBe('pending');
  });
  it('keeps the service error code', () => {
    expect(classifyResponse(409, { error: { code: 'ID_CONFLICT', message: 'sha differs', retryable: false } }).error).toEqual({
      code: 'ID_CONFLICT',
      message: 'sha differs',
      status: 409,
    });
  });
});
