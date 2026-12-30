import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { defaultPhoneName, displayCode, isStandalone, normalizeCode, pairMode, parsePairFragment, parseScanned } from '../../src/pair';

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

describe('where pairing happens (#165)', () => {
  const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1';
  const ipadOS = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15';
  const pixel = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36';
  const env = (ua: string, o: Partial<import('../../src/pair').Env> = {}) =>
    ({ ua, maxTouchPoints: 5, navigatorStandalone: undefined, displayModeStandalone: false, ...o });

  it('iOS Safari (not installed): install first, never claim', () => {
    expect(pairMode(env(iphone, { navigatorStandalone: false }))).toBe('install-first');
    expect(pairMode(env(iphone))).toBe('install-first');
    expect(pairMode(env(ipadOS, { navigatorStandalone: false }))).toBe('install-first');
  });
  it('iOS Home Screen app: claim (navigator.standalone or display-mode)', () => {
    expect(pairMode(env(iphone, { navigatorStandalone: true }))).toBe('claim');
    expect(pairMode(env(iphone, { displayModeStandalone: true }))).toBe('claim');
    expect(isStandalone(env(iphone, { navigatorStandalone: true }))).toBe(true);
  });
  it('Android and desktop claim from the link', () => {
    expect(pairMode(env(pixel))).toBe('claim');
    expect(pairMode(env(pixel, { displayModeStandalone: true }))).toBe('claim');
    expect(pairMode(env(ipadOS, { maxTouchPoints: 0 }))).toBe('claim'); // a real Mac
  });
  it('a scanned QR must be this origin\'s /p link with code and key', () => {
    const key = k();
    expect(parseScanned(`https://drop.example/p#c=K7Q4MZ&k=${key}&m=Mac`, 'https://drop.example')).toEqual({ code: 'K7Q4MZ', k: key, macName: 'Mac' });
    expect(parseScanned(`https://evil.example/p#c=K7Q4MZ&k=${key}`, 'https://drop.example')).toBeNull();
    expect(parseScanned(`https://drop.example/x#c=K7Q4MZ&k=${key}`, 'https://drop.example')).toBeNull();
    expect(parseScanned('https://drop.example/p#c=K7Q4MZ', 'https://drop.example')).toBeNull();
    expect(parseScanned('hello', 'https://drop.example')).toBeNull();
  });
});
