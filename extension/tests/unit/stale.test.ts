import { describe, expect, it } from 'vitest';
import * as A from '../../lib/alerts';
import { endCaptureSession, fillShortcut, HISTORY_MAX, shortcutText, whenText } from '../../lib/stale';

describe('shortcut in messages (never a hardcoded key)', () => {
  it('bound shortcut, or how to set one', () => {
    expect(shortcutText('⌃⇧S')).toBe('⌃⇧S');
    expect(shortcutText('')).toMatch(/none set: set one in chrome:\/\/extensions\/shortcuts/);
    expect(fillShortcut('Re-arm with {shortcut}.', '⌃⇧S')).toBe('Re-arm with ⌃⇧S.');
    const unbound = fillShortcut('Tab capture stopped. Re-arm with {shortcut}.', undefined);
    expect(unbound).not.toMatch(/[⌥⌃⌘]/);
    expect(unbound).toMatch(/set one/);
  });
});

describe('endCaptureSession (reload / restart)', () => {
  it('moves capture-only alerts to history; service alerts stay red', () => {
    let set: A.AlertSet = {};
    set = A.raise(set, 'CAPTURE_STREAM_ENDED', 'Tab capture stopped (track ended). Re-arm with ⌥⇧S.', 'capture', 1).set;
    set = A.raise(set, 'SERVICE_UNREACHABLE', 'down', 'poll', 2).set;
    const r = endCaptureSession(set, undefined, 99, 'extension restarted');
    expect(Object.keys(r.set)).toEqual(['SERVICE_UNREACHABLE']);
    expect(r.cleared).toEqual(['CAPTURE_STREAM_ENDED']);
    expect(r.history[0]).toMatchObject({ code: 'CAPTURE_STREAM_ENDED', at: 1, cleared: 99, why: 'extension restarted' });
  });
  it('history is capped, newest first', () => {
    const old = Array.from({ length: HISTORY_MAX }, (_, i) => ({ code: `O${i}`, message: '', at: 0, cleared: 0, why: '' }));
    const set = A.raise({}, 'CAPTURE_STALLED', 'm', 'capture', 5).set;
    const r = endCaptureSession(set, old, 6, 'w');
    expect(r.history).toHaveLength(HISTORY_MAX);
    expect(r.history[0].code).toBe('CAPTURE_STALLED');
  });
});

describe('whenText', () => {
  const now = new Date(2026, 11, 22, 9, 0).getTime();
  it('today, yesterday, older', () => {
    expect(whenText(new Date(2026, 11, 22, 8, 30).getTime(), now)).not.toMatch(/yesterday/);
    expect(whenText(new Date(2026, 11, 21, 12, 5).getTime(), now)).toMatch(/12:05.*yesterday/);
    expect(whenText(new Date(2026, 11, 19, 12, 5).getTime(), now)).toMatch(/Dec 19/);
  });
});
