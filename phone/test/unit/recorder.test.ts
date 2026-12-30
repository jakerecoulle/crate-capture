import { describe, expect, it } from 'vitest';
import { baseMime, extFor, fmtClock, isIOS, mimeFromName, pickMime } from '../../src/recorder';

describe('recorder mime choice', () => {
  const safari = (t: string) => t.startsWith('audio/mp4');
  const chrome = (t: string) => t.startsWith('audio/webm');
  const both = () => true;
  it('prefers audio/mp4 on iOS and webm/opus elsewhere', () => {
    expect(pickMime(safari, true)).toBe('audio/mp4');
    expect(pickMime(both, true)).toBe('audio/mp4');
    expect(pickMime(both, false)).toBe('audio/webm;codecs=opus');
    expect(pickMime(chrome, false)).toBe('audio/webm;codecs=opus');
    expect(pickMime(safari, false)).toBe('audio/mp4');
    expect(pickMime(() => false, false)).toBe('');
    expect(pickMime(() => { throw new Error('x'); }, true)).toBe('');
  });
  it('detects iOS and iPadOS', () => {
    expect(isIOS('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)')).toBe(true);
    expect(isIOS('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 5)).toBe(true);
    expect(isIOS('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 0)).toBe(false);
    expect(isIOS('Mozilla/5.0 (Linux; Android 14; Pixel 8)')).toBe(false);
  });
  it('mime helpers', () => {
    expect(baseMime('audio/webm;codecs=opus')).toBe('audio/webm');
    expect(extFor('audio/mp4')).toBe('m4a');
    expect(extFor('audio/webm;codecs=opus')).toBe('webm');
    expect(mimeFromName('New Recording 3.m4a')).toBe('audio/mp4');
    expect(mimeFromName('x.unknown')).toBe('application/octet-stream');
    expect(fmtClock(83_400)).toBe('01:23');
  });
});
