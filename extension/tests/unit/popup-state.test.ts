// Every §4 state from one snapshot (lib/popup-state).
import { describe, expect, it } from 'vitest';
import { viewFor, type Snapshot } from '../../lib/popup-state';

const NOW = 1_000_000;
const base: Snapshot = { conn: 'ready', waiting: 0, hotkey: '⌃⇧S', live: { tempo: 120, bar: 33 } };
const cur = (phase: any, extra: any = {}) => ({ id: 'd1', phase, name: 'Book of Verse', seconds: 18, at: NOW - 100, ...extra });

describe('viewFor', () => {
  it('connecting', () => {
    const v = viewFor({ ...base, conn: 'connecting' }, NOW);
    expect([v.state, v.say]).toEqual(['connecting', 'Looking for Live…']);
  });
  it('ready', () => {
    const v = viewFor(base, NOW);
    expect([v.state, v.say, v.led, v.rec]).toEqual(['ready', 'Live is listening · 120 BPM · bar 33', 'on', 'record']);
    expect(v.hint).toBe('Record tab · ⌃⇧S');
  });
  it('no hotkey bound: no key shown', () => expect(viewFor({ ...base, hotkey: '' }, NOW).hint).toBe('Record tab'));
  it('offline: grey/err, fix, Record still works, waiting count', () => {
    const v = viewFor({ ...base, conn: 'offline', waiting: 1 }, NOW);
    expect([v.state, v.say, v.sub, v.rec]).toEqual(['offline', "Live isn't listening", 'Open Live and add Crate Capture to any track.', 'record']);
    expect(v.queued).toBe('1 clip waiting');
    expect(v.buttons.map((b) => b.id)).toEqual(['tryagain']);
  });
  it('recording with timer and level', () => {
    const v = viewFor({ ...base, recording: { startedAt: NOW - 7900, level: 0.5, quietMs: 0 } }, NOW);
    expect([v.state, v.say, v.timer, v.rec, v.level]).toEqual(['recording', 'Recording… 0:07', '0:07', 'stop', 0.5]);
    expect(v.warn).toBeUndefined();
  });
  it('silent after 3 s quiet: hint, still recording', () => {
    const v = viewFor({ ...base, recording: { startedAt: NOW - 5000, level: 0, quietMs: 3000 } }, NOW);
    expect([v.state, v.warn, v.rec, v.say]).toEqual(['silent', 'Hearing nothing — is the tab playing?', 'stop', 'Recording… 0:05']);
    expect(viewFor({ ...base, recording: { startedAt: NOW - 5000, level: 0, quietMs: 2999 } }, NOW).state).toBe('recording');
  });
  it('recording wins over an old error', () => {
    expect(viewFor({ ...base, recording: { startedAt: NOW, level: 0, quietMs: 0 }, current: cur('error', { error: { code: 'DISK', message: '' } }) }, NOW).state).toBe('recording');
  });
  it('sending / placing: busy Record, notice shown', () => {
    const s = viewFor({ ...base, current: cur('sending', { notice: 'Stopped at 5:00 (max).' }) }, NOW);
    expect([s.state, s.say, s.rec, s.sub]).toEqual(['sending', 'Sending to Live…', 'busy', '0:18 · Stopped at 5:00 (max).']);
    const p = viewFor({ ...base, current: cur('placing') }, NOW);
    expect([p.state, p.say]).toEqual(['placing', 'Placing in Live…']);
  });
  it('placed: held 4 s then ready', () => {
    const c = cur('placed', { result: { id: 'd1', state: 'placed', track_number: 7, bar: 33 } });
    const v = viewFor({ ...base, current: c }, NOW);
    expect([v.state, v.say, v.sub]).toEqual(['placed', 'On track 7 at bar 33', '“Book of Verse”']);
    expect(viewFor({ ...base, current: { ...c, at: NOW - 4001 } }, NOW).state).toBe('ready');
  });
  it('placed: bar from beat_time; Arranger hidden hint', () => {
    const c = cur('placed', { result: { id: 'd1', state: 'placed', track_number: 2, beat_time: 64, arranger_visible: false } });
    const v = viewFor({ ...base, current: c }, NOW);
    expect(v.say).toBe('On track 2 at bar 17');
    expect(v.sub).toBe('“Book of Verse” · press Tab to see it');
  });
  it('waiting_for_recording', () => {
    const v = viewFor({ ...base, current: cur('waiting_for_recording') }, NOW);
    expect([v.state, v.say]).toEqual(['waiting_for_recording', 'Live is recording — it drops in when you stop']);
  });
  it('waiting: Drop in when Live is back', () => {
    const v = viewFor({ ...base, waiting: 1, current: cur('waiting') }, NOW);
    expect([v.state, v.say]).toEqual(['waiting', '1 clip waiting · Drop in']);
    expect(v.buttons.map((b) => b.id)).toEqual(['dropin']);
  });
  it('error: retryable gets Retry + Save WAV', () => {
    const v = viewFor({ ...base, current: cur('error', { error: { code: 'LIVE_BUSY', message: 'exec timeout' } }) }, NOW);
    expect([v.state, v.say, v.led]).toEqual(['error', "Live didn't answer — close any open dialog in Live, then Retry.", 'err']);
    expect(v.buttons.map((b) => b.id)).toEqual(['retry', 'save']);
  });
  it('error: final (never reached Live) gets Save WAV + Discard, and the fix line', () => {
    const v = viewFor({ ...base, current: cur('error', { error: { code: 'SILENT', message: '' } }) }, NOW);
    expect(v.buttons.map((b) => b.id)).toEqual(['save', 'discard']);
    expect(v.sub).toBe('Check the tab is playing, then record again.');
  });
  it('landed (DUPLICATE) is amber with OK only', () => {
    const d = viewFor({ ...base, current: cur('landed', { error: { code: 'DUPLICATE', message: '', track_number: 7 } }) }, NOW);
    expect(d.say).toBe('Already in Live on track 7.');
    expect(d.buttons.map((b) => b.id)).toEqual(['dismiss']);
    expect([d.look, d.led]).toEqual(['amber', 'on']);
  });
  it('CLIP_CREATE_FAILED offers Retry (M1)', () => {
    const v = viewFor({ ...base, current: cur('error', { error: { code: 'CLIP_CREATE_FAILED', message: 'frozen' } }) }, NOW);
    expect(v.buttons.map((b) => b.id)).toEqual(['retry', 'save']);
  });
  it('unknown code: device message and device fix (M2)', () => {
    const v = viewFor({ ...base, current: cur('error', { error: { code: 'NEW', message: 'Live said no', fix: 'Try turning it off and on' } }) }, NOW);
    expect([v.say, v.sub]).toEqual(['Live said no', 'Try turning it off and on']);
  });
  it('capture failure: OK only (m2)', () => {
    const v = viewFor({ ...base, current: { id: '', phase: 'error', name: '', seconds: 0, at: NOW, error: { code: 'CAPTURE_FAILED', message: "Couldn't record x: denied" } } }, NOW);
    expect(v.buttons.map((b) => b.id)).toEqual(['dismiss']);
    expect(v.sub).toBe('Click Record to try again.');
  });
  it('placed without a track number never says "track 0" (m3)', () => {
    const v = viewFor({ ...base, current: cur('placed', { result: { id: 'd1', state: 'placed', track_name: 'Book' } }) }, NOW);
    expect(v.say).toBe('On a new track “Book”');
  });
  it('forbidden status: the FORBIDDEN copy, not "open Live" (M5)', () => {
    const v = viewFor({ ...base, conn: 'forbidden' }, NOW);
    expect([v.state, v.say]).toEqual(['error', "Crate Capture in Live didn't accept this browser — reload the extension."]);
  });
  it('kept takes are visible from ready and waiting (B1/B2)', () => {
    const r = viewFor({ ...base, kept: 2 }, NOW);
    expect(r.queued).toBe("2 takes didn't reach Live");
    expect(r.buttons.map((b) => b.id)).toEqual(['review']);
    const w = viewFor({ ...base, waiting: 1, kept: 1 }, NOW);
    expect(w.buttons.map((b) => b.id)).toEqual(['dropin', 'review']);
  });
  it('api mismatch', () => {
    const v = viewFor({ ...base, conn: 'api' }, NOW);
    expect([v.state, v.say]).toEqual(['error', 'Update the Crate Capture device.']);
  });
});

describe('fix line', () => {
  it('one-line §5 copies never repeat the device fix', () => {
    const v = viewFor({ ...base, current: cur('error', { error: { code: 'LIVE_BUSY', message: '', fix: 'Close any open dialog in Live, then Retry.' } }) }, NOW);
    expect(v.sub).toBe('');
  });
});

describe('readback_mismatch', () => {
  it('placed with a small amber note', () => {
    const c = cur('placed', { result: { id: 'd1', state: 'placed', track_number: 7, bar: 34, readback_mismatch: 'start_beat 132 != 128' } });
    const v = viewFor({ ...base, current: c }, NOW);
    expect([v.state, v.say, v.warn]).toEqual(['placed', 'On track 7 at bar 34', 'Placed — check the clip in Live']);
    expect(viewFor({ ...base, current: cur('placed', { result: { id: 'd1', state: 'placed', track_number: 7, bar: 34 } }) }, NOW).warn).toBeUndefined();
  });
});
