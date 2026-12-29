import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { _reset, DB_NAME, discardDrop, getAudio, getDrop, isStale, KEEP_MS, listDrops, putDrop, sweep, transition, type DropRecord } from '../../lib/drops';

const rec = (id: string, at: number, state: DropRecord['state'] = 'waiting'): DropRecord => ({
  id, name: id, state, created_at: at, updated_at: at, seconds: 1, peak: 0.5, bytes: 8, sample_rate: 48000, attempts: 0,
});

beforeEach(async () => {
  _reset();
  await new Promise<void>((r) => {
    const d = indexedDB.deleteDatabase(DB_NAME);
    d.onsuccess = d.onerror = d.onblocked = () => r();
  });
});

describe('drops outbox', () => {
  it('stores record and audio together, lists oldest first', async () => {
    await putDrop(rec('b', 2), new Uint8Array([2]).buffer);
    await putDrop(rec('a', 1), new Uint8Array([1]).buffer);
    expect((await listDrops()).map((r) => r.id)).toEqual(['a', 'b']);
    expect(new Uint8Array((await getAudio("a")) as ArrayBuffer)[0]).toBe(1);
  });
  it('transition is compare-and-set', async () => {
    await putDrop(rec('a', 1), new ArrayBuffer(1));
    expect(await transition('a', ['failed'], 'sending')).toBeUndefined();
    expect((await transition('a', ['waiting'], 'sending', { attempts: 1 }, 5))?.state).toBe('sending');
    expect((await getDrop('a'))?.attempts).toBe(1);
    expect((await listDrops('sending')).length).toBe(1);
  });
  it('sweep (B1): only placed takes older than 24 h go; waiting, failed and final are never auto-deleted', async () => {
    for (const st of ['placed', 'waiting', 'failed', 'final'] as const) await putDrop(rec(`old-${st}`, 0, st), new ArrayBuffer(1));
    await putDrop(rec('new-placed', KEEP_MS, 'placed'), new ArrayBuffer(1));
    expect(await sweep(KEEP_MS + 10)).toBe(1);
    expect((await listDrops()).map((r) => r.id).sort()).toEqual(['new-placed', 'old-failed', 'old-final', 'old-waiting']);
    expect(await getAudio('old-placed')).toBeUndefined();
    expect(await getAudio('old-final')).toBeDefined();
  });
  it('discardDrop removes record and audio (explicit user action)', async () => {
    await putDrop(rec('x', 0, 'final'), new ArrayBuffer(1));
    await discardDrop('x');
    expect(await getDrop('x')).toBeUndefined();
    expect(await getAudio('x')).toBeUndefined();
  });
  it('stale after 10 min (D5)', () => {
    expect(isStale({ created_at: 0 }, 10 * 60_000)).toBe(false);
    expect(isStale({ created_at: 0 }, 10 * 60_000 + 1)).toBe(true);
  });
});
