// F10-R04, R05, R06, U11, U12, U31, U35: parser tables.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cleanText, parseKey, parseTempo, parseYear, pageUrl, PITCH_NAMES, youtubeIdFromUrl, youtubeStart } from '../../../lib/scrape';

const NOW = new Date('2026-12-21T00:00:00Z');
const keyPattern = new RegExp(
  JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../../contracts/schemas/common.v1.json'), 'utf8')).$defs.key_name.pattern,
);

describe('parseTempo (R04): valid -> number in 20..400, anything else -> null', () => {
  const ok: [string, number][] = [['85', 85], ['85 BPM', 85], ['85bpm', 85], ['85.5', 85.5], [' 174 ', 174], ['Tempo: 120 bpm', 120], ['20', 20], ['400', 400]];
  const bad = ['8.5', '170-175', '85,5', '~85', '0', '-5', 'N/A', '—', '1e3', '850', '', 'fast', '85 / 170', '19.9', '401', 'Infinity', 'NaN', '85.'];
  for (const [s, v] of ok) it(`"${s}" -> ${v}`, () => expect(parseTempo(s)).toBe(v));
  for (const s of bad) it(`"${s}" -> null`, () => expect(parseTempo(s)).toBeNull());
  it('null -> null', () => expect(parseTempo(null)).toBeNull());
});

describe('parseKey (R05): exactly a key_name or null', () => {
  const tonics: [string, number][] = [['C', 0], ['C#', 1], ['Db', 1], ['D', 2], ['D#', 3], ['Eb', 3], ['E', 4], ['F', 5], ['F#', 6], ['Gb', 6], ['G', 7], ['G#', 8], ['Ab', 8], ['A', 9], ['A#', 10], ['Bb', 10], ['B', 11]];
  it('all 24 project keys round-trip unchanged', () => {
    for (const p of PITCH_NAMES) for (const m of ['major', 'minor']) expect(parseKey(`${p} ${m}`)).toBe(`${p} ${m}`);
  });
  it('enharmonics map to the project spelling, never to the relative key', () => {
    for (const [t, pc] of tonics) {
      expect(parseKey(`${t} minor`)).toBe(`${PITCH_NAMES[pc]} minor`);
      expect(parseKey(`${t} major`)).toBe(`${PITCH_NAMES[pc]} major`);
      expect(parseKey(`${t}m`)).toBe(`${PITCH_NAMES[pc]} minor`);
    }
    expect(parseKey('Cb major')).toBe('B major');
    expect(parseKey('E# minor')).toBe('F minor');
    expect(parseKey('B# major')).toBe('C major');
    expect(parseKey('Fb minor')).toBe('E minor');
  });
  const forms: [string, string][] = [['D minor', 'D minor'], ['Dm', 'D minor'], ['D♯ min', 'Eb minor'], ['Eb major', 'Eb major'], ['D# Minor', 'Eb minor'], ['d minor', 'D minor'], ['  D   minor ', 'D minor'], ['E♭ Maj', 'Eb major'], ['Key: A minor', 'A minor'], ['F#min', 'F# minor']];
  for (const [s, v] of forms) it(`"${s}" -> ${v}`, () => expect(parseKey(s)).toBe(v));
  const bad = ['D', 'DM', 'Open key 7m', 'Camelot 8A', '8A', 'Unknown', '', 'H minor', 'D dorian', 'D minor / F major', 'Dmaj7', 'C## major'];
  for (const s of bad) it(`"${s}" -> null`, () => expect(parseKey(s)).toBeNull());
  it('every non-null output matches common.v1.json key_name', () => {
    for (const [t] of tonics) for (const m of [' major', ' minor', 'm', ' min', ' maj']) {
      const k = parseKey(t + m);
      expect(k).not.toBeNull();
      expect(keyPattern.test(k!)).toBe(true);
    }
  });
});

describe('parseYear (R06)', () => {
  it('valid', () => {
    expect(parseYear('1972', NOW)).toBe(1972);
    expect(parseYear('Released: 1968', NOW)).toBe(1968);
    expect(parseYear('2027', NOW)).toBe(2027);
  });
  for (const s of ['1972-1974', 'c. 1972', '72', '19720', '2028', '0999', 'Unknown', '']) it(`"${s}" -> null`, () => expect(parseYear(s, NOW)).toBeNull());
});

describe('youtubeIdFromUrl (U11)', () => {
  const ok: [string, string][] = [
    ['https://www.youtube.com/watch?v=VIDEO_ID', 'aB3dE5gH7jK'],
    ['https://www.youtube.com/watch?v=VIDEO_ID', 'Zx_9-YwVu8t'],
    ['https://www.youtube.com/watch?v=VIDEO_ID', 'Zx_9-YwVu8t'],
    ['https://www.youtube-nocookie.com/embed/Qw12er34Ty5', 'Qw12er34Ty5'],
    ['https://www.youtube.com/watch?v=VIDEO_ID', 'aB3dE5gH7jK'],
    ['https://www.youtube.com/watch?v=VIDEO_ID', 'aB3dE5gH7jK'],
    ['//www.youtube.com/embed/aB3dE5gH7jK', 'aB3dE5gH7jK'],
  ];
  for (const [u, id] of ok) it(u, () => expect(youtubeIdFromUrl(u)).toBe(id));
  for (const u of ['https://www.youtube.com/watch?v=VIDEO_ID', 'https://evil.com/embed/aB3dE5gH7jK', 'https://youtube.com.evil.com/watch?v=aB3dE5gH7jK', 'https://www.youtube.com/watch?v=VIDEO_ID', 'not a url', '', null])
    it(`rejects ${u}`, () => expect(youtubeIdFromUrl(u)).toBeNull());
  it('start offset', () => {
    expect(youtubeStart('https://www.youtube.com/watch?v=VIDEO_ID')).toBe(37);
    expect(youtubeStart('https://www.youtube.com/watch?v=VIDEO_ID')).toBe(42);
    expect(youtubeStart('https://www.youtube.com/watch?v=VIDEO_ID')).toBeNull();
  });
});

describe('pageUrl (U12) and cleanText (U31, U35)', () => {
  it('drops query and hash', () => {
    expect(pageUrl('https://samplette.io/#x')).toBe('https://samplette.io/');
    expect(pageUrl('garbage')).toBe('');
  });
  it('placeholders are missing, not values', () => {
    for (const s of ['', '   ', 'N/A', 'Unknown', '-', '—', 'none', 'No data', '\u00a0']) expect(cleanText(s)).toBeNull();
  });
  it('NFC, control chars, NBSP, whitespace, 500 cap', () => {
    expect(cleanText('Sigur Ro\u0301s')).toBe('Sigur Rós');
    expect(cleanText(' a\u0007b\u00a0\n c ')).toBe('a b c');
    expect(cleanText('x'.repeat(600))!.length).toBe(500);
    expect(cleanText('Artist, feat. Other & Co')).toBe('Artist, feat. Other & Co'); // U33 verbatim
  });
});

describe('review S1/S5', () => {
  it('caps by code point (no lone surrogate) and strips bidi controls and BOM', () => {
    const t = cleanText('a'.repeat(499) + '🌧🌧')!;
    expect(Array.from(t).length).toBe(500);
    expect(/[\ud800-\udbff](?![\udc00-\udfff])/.test(t)).toBe(false);
    expect(cleanText('\u202eevil\u202c \u2066x\u2069\ufeff')).toBe('evil x');
  });
  it('page_url is capped at 2048 chars', () => {
    expect(pageUrl('https://samplette.io/' + 'a'.repeat(5000)).length).toBe(2048);
  });
});
