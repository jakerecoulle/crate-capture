import { describe, expect, it, vi } from 'vitest';
import { checkDurability, durabilityWarning, MIN_HEADROOM_BYTES } from '../../lib/storage';

const GB = 1024 ** 3;
const fake = (persisted: boolean, quota: number | undefined, usage = 0, persistResult = persisted) => ({
  persisted: vi.fn(async () => persisted),
  persist: vi.fn(async () => persistResult),
  estimate: vi.fn(async () => (quota === undefined ? {} : { quota, usage })),
});

describe('checkDurability (M2)', () => {
  it('persisted → durable', async () => {
    const d = await checkDurability(fake(true, 10 * GB));
    expect([d.durable, d.reason]).toEqual([true, 'persisted']);
  });

  it('requests persistence when asked and uses the answer', async () => {
    const s = fake(false, 1 * GB, 0, true);
    const d = await checkDurability(s, true);
    expect(s.persist).toHaveBeenCalledOnce();
    expect([d.durable, d.reason, d.persisted]).toEqual([true, 'persisted', true]);
    const s2 = fake(false, 1 * GB);
    await checkDurability(s2, false);
    expect(s2.persist).not.toHaveBeenCalled();
  });

  it('not persisted but ample free quota → durable (best effort, headroom)', async () => {
    const d = await checkDurability(fake(false, 1300 * GB, 50 * 1024 ** 2), true);
    expect([d.durable, d.reason, d.persisted]).toEqual([true, 'headroom', false]);
    expect(d.headroom).toBe(1300 * GB - 50 * 1024 ** 2);
    expect(durabilityWarning(d)).toBe('');
  });

  it('not persisted and low headroom → NOT durable, and the popup warns', async () => {
    const d = await checkDurability(fake(false, 3 * GB, 2.5 * GB));
    expect([d.durable, d.reason]).toEqual([false, 'low_headroom']);
    expect(d.headroom).toBeLessThan(MIN_HEADROOM_BYTES);
    expect(durabilityWarning(d)).toMatch(/Low storage \(0\.5 GB free\)/);
  });

  it('APIs missing or throwing → unknown, NOT durable, warns', async () => {
    expect((await checkDurability(undefined)).reason).toBe('unknown');
    const broken = {
      persisted: async () => {
        throw new Error('x');
      },
      estimate: async () => {
        throw new Error('y');
      },
    };
    const d = await checkDurability(broken as any, true);
    expect([d.durable, d.reason, d.persisted]).toEqual([false, 'unknown', null]);
    expect(durabilityWarning(d)).toMatch(/durability unknown/);
    expect((await checkDurability(fake(false, undefined))).reason).toBe('unknown');
  });

  it('no warning when durable or when there is no result yet', () => {
    expect(durabilityWarning(undefined)).toBe('');
    expect(durabilityWarning({ durable: true, reason: 'persisted', headroom: null })).toBe('');
  });
});
