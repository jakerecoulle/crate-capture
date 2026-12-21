import { describe, expect, it } from 'vitest';
import { UUIDV7_RE, uuidv7 } from '../../lib/uuidv7';

describe('uuidv7', () => {
  it('has version 7, variant 10 and the ms timestamp in the first 48 bits', () => {
    const t = Date.UTC(2026, 11, 20, 22, 10, 0, 123);
    const id = uuidv7(t);
    expect(id).toMatch(UUIDV7_RE);
    expect(parseInt(id.slice(0, 8) + id.slice(9, 13), 16)).toBe(t);
  });

  it('sorts by time and is unique', () => {
    const ids = Array.from({ length: 1000 }, (_, i) => uuidv7(1_700_000_000_000 + i));
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(1000);
  });

  it('is deterministic with injected randomness', () => {
    const zero = (n: number) => new Uint8Array(n);
    expect(uuidv7(0, zero)).toBe('00000000-0000-7000-8000-000000000000');
  });
});
