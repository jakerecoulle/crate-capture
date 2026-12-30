// The phone's words, exactly as relay.md §3.
import { describe, expect, it } from 'vitest';
import { isSettled, statusLine } from '../../src/status';

const say = (x: Parameters<typeof statusLine>[0]) => statusLine(x).say;

describe('status strings (relay.md §3)', () => {
  it('uploading shows a whole percent', () => {
    expect(say({ state: 'uploading', progress: 0.625 })).toBe('Uploading… 62%');
    expect(say({ state: 'local' })).toBe('Uploading… 0%');
    expect(say({ state: 'uploading', progress: 1 })).toBe('Uploading… 100%');
  });
  it('offline Mac', () => {
    for (const state of ['uploaded', 'delivering'] as const) {
      expect(say({ state, mac_online: false })).toBe('Sent. Your Mac is offline. It drops in when Live opens with Crate Capture');
    }
  });
  it('Mac getting it', () => {
    expect(say({ state: 'delivering', mac_online: true })).toBe('Your Mac is getting it…');
    expect(say({ state: 'uploaded', mac_online: true })).toBe('Your Mac is getting it…');
  });
  it('waiting', () => {
    expect(say({ state: 'waiting', mac_online: true })).toBe('Waiting on your Mac: press Drop in');
  });
  it('placed and duplicate', () => {
    const result = { status: 'placed', track_number: 7, bar: 33 };
    expect(say({ state: 'placed', result })).toBe('On track 7 · bar 33 ✓');
    expect(say({ state: 'duplicate', result: { ...result, status: 'duplicate' } })).toBe('On track 7 · bar 33 ✓');
    expect(statusLine({ state: 'placed', result }).tone).toBe('ok');
    expect(say({ state: 'placed' })).toBe('In Live ✓');
    expect(statusLine({ state: 'placed', result }).sub).toBeUndefined(); // rule 9: no names
  });
  it('rule 8: placed + WARP_STUCK keeps the placed line, adds the note, no Retry', () => {
    const l = statusLine({ state: 'placed', result: { status: 'placed', code: 'WARP_STUCK', message: 'x', track_number: 2, bar: 5 } });
    expect(l).toEqual({ say: 'On track 2 · bar 5 ✓', sub: 'Placed, but Live warped it. Turn Warp off on the clip.', tone: 'ok', retry: false });
  });
  it('failed: Retry only when the result is retryable (leader ruling 1)', () => {
    const l = statusLine({ state: 'failed', result: { status: 'failed', code: 'LIVE_BUSY', message: 'Live is busy.', retryable: true } });
    expect(l.say).toBe("Live couldn't add it: Live is busy. Retry");
    expect(l.retry).toBe(true);
    const n = statusLine({ state: 'failed', result: { status: 'failed', code: 'BAD_AUDIO', message: "Couldn't read that audio", retryable: false } });
    expect(n.say).toBe("Live couldn't add it: Couldn't read that audio");
    expect(n.retry).toBe(false);
    expect(statusLine({ state: 'failed', result: { code: 'SILENT' } })).toMatchObject({ say: "Live couldn't add it: SILENT", retry: false });
  });
  it('expired and unpaired', () => {
    expect(say({ state: 'expired' })).toBe('Expired after 7 days');
    const u = statusLine({ state: 'uploading', error: { code: 'UNAUTHORIZED' } });
    expect(u.say).toBe('This phone was unpaired');
    expect(u.retry).toBe(false);
  });
  it('relay errors', () => {
    expect(statusLine({ state: 'local', error: { code: 'TOO_LARGE' } })).toMatchObject({ say: 'Too big to send: 100 MB max per drop', retry: false });
    expect(statusLine({ state: 'local', error: { code: 'RELAY_FULL' } })).toMatchObject({ say: "Your Mac's inbox is full. Open Live with Crate Capture so it can empty, then try again.", retry: true });
    expect(statusLine({ state: 'local', error: { code: 'RATE_LIMITED' } }).retry).toBe(true);
    expect(statusLine({ state: 'local', error: { code: 'DAILY_LIMIT' } })).toMatchObject({
      say: 'Daily limit reached — try again tomorrow.', sub: 'Your recording is saved on this phone.', retry: true });
    expect(statusLine({ state: 'uploading', progress: 0.5, error: { code: 'RELAY_PAUSED' } })).toMatchObject({
      say: 'The shared relay is paused. Try again later.', sub: 'Your recording is saved on this phone.', retry: true });
    expect(say({ state: 'uploading', progress: 0.5, error: { code: 'NETWORK' } })).toBe('Upload stopped at 50%. Retry');
    expect(say({ state: 'local', error: { code: 'NETWORK' } })).toBe('Upload stopped. Retry');
  });
  it('settled states stop polling', () => {
    expect(['placed', 'duplicate', 'expired', 'failed'].every((s) => isSettled(s as never))).toBe(true);
    expect(['local', 'uploading', 'uploaded', 'delivering', 'waiting'].some((s) => isSettled(s as never))).toBe(false);
  });
});
