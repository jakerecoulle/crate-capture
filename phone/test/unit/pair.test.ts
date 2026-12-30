import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { defaultPhoneName, displayCode, normalizeCode, parsePairFragment, parseTypedPairing } from '../../src/pair';

const k = () => randomBytes(32).toString('base64url');

describe('pair fragment', () => {
  it('reads c, k and m (m urlencoded)', () => {
    const key = k();
    const f = parsePairFragment(`#c=K7Q4MZ&k=${key}&m=${encodeURIComponent("Jo's Studio Mac")}`);
    expect(f).toEqual({ code: 'K7Q4MZ', k: key, macName: "Jo's Studio Mac" });
  });
  it('accepts no leading #, a dashed or lowercase code, and + as space in m', () => {
    const key = k();
    expect(parsePairFragment(`c=k7q-4mz&k=${key}&m=Studio+Mac`)).toEqual({ code: 'K7Q4MZ', k: key, macName: 'Studio Mac' });
  });
  it('nulls missing or invalid parts', () => {
    expect(parsePairFragment('')).toEqual({ code: null, k: null, macName: null });
    expect(parsePairFragment('#c=K7Q4M1&k=short&m=')).toEqual({ code: null, k: null, macName: null }); // 1 is not in the alphabet
    expect(parsePairFragment(`#c=K7Q4MZ&k=${randomBytes(16).toString('base64url')}`).k).toBeNull();
  });
  it('caps a long mac name', () => {
    expect(parsePairFragment(`#m=${'x'.repeat(200)}`).macName).toHaveLength(64);
  });
});

describe('codes', () => {
  it('normalizes to 6 chars from the alphabet', () => {
    expect(normalizeCode(' k7q 4mz ')).toBe('K7Q4MZ');
    expect(normalizeCode('K7Q-4MZ')).toBe('K7Q4MZ');
    expect(normalizeCode('K7Q4M')).toBeNull();
    expect(normalizeCode('K7Q4MO')).toBeNull(); // O is excluded
    expect(normalizeCode('K7Q4MZZ')).toBeNull();
    expect(displayCode('K7Q4MZ')).toBe('K7Q-4MZ');
  });
  it('a typed code has no key; a pasted link does', () => {
    expect(parseTypedPairing('k7q-4mz')).toEqual({ code: 'K7Q4MZ', k: null, macName: null });
    const key = k();
    expect(parseTypedPairing(`https://drop.example/p#c=K7Q4MZ&k=${key}&m=Mac`)).toEqual({ code: 'K7Q4MZ', k: key, macName: 'Mac' });
  });
});

describe('default phone name', () => {
  it('names iPhone, iPad and Android models', () => {
    expect(defaultPhoneName('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)')).toBe('iPhone');
    expect(defaultPhoneName('Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)')).toBe('iPad');
    expect(defaultPhoneName('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36')).toBe('Pixel 8');
    expect(defaultPhoneName('Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36')).toBe('Android phone');
    expect(defaultPhoneName('Mozilla/5.0 (X11; Linux x86_64)')).toBe('Phone');
  });
});
