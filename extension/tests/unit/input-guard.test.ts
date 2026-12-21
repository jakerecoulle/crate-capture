// F3b: input meter (worklet) + input health / CAPTURE_NO_INPUT decision.
import { describe, expect, it } from 'vitest';
import { InputMeter } from '../../public/ring-worklet.js';
import { inputHealth, NO_INPUT_AFTER_MS, noInputAlert, shouldReport, NO_INPUT_RESEND_MS } from '../../lib/input-guard';

const SR = 44100;
const q = (v: number) => [new Float32Array(128).fill(v), new Float32Array(128).fill(v)];
const live = { readyState: 'live', muted: false, enabled: true };

function feedSeconds(m: any, seconds: number, chs: Float32Array[] | undefined) {
  for (let f = 0; f < seconds * SR; f += 128) m.feed(chs, 128);
}

describe('InputMeter', () => {
  it('counts empty quanta, silent run and sound', () => {
    const m = new InputMeter();
    m.feed([], 128);
    m.feed(undefined as any, 128);
    expect(m.snapshot()).toMatchObject({ emptyQuanta: 2, silentFrames: 256, soundFrames: 0, inputChannels: 0 });
    m.feed(q(0.1), 128);
    expect(m.snapshot()).toMatchObject({ emptyQuanta: 2, silentFrames: 0, soundFrames: 128, inputChannels: 2 });
    m.feed(q(0), 128);
    m.feed(q(0), 128);
    expect(m.snapshot().silentFrames).toBe(256);
  });

  it('one non-zero sample in one channel is sound', () => {
    const m = new InputMeter();
    const [l, r] = q(0);
    r[127] = 1e-9;
    m.feed([l, r], 128);
    expect(m.snapshot()).toMatchObject({ silentFrames: 0, soundFrames: 128 });
  });
});

describe('inputHealth', () => {
  it('the user report: channels present, 114 s of exact zeros, no empty quanta → SILENT no_input', () => {
    const m = new InputMeter();
    feedSeconds(m, 114, q(0));
    const h = inputHealth(m.snapshot(), SR, live, 0);
    expect(h).toMatchObject({ no_input: true, reason: 'SILENT', empty_quanta: 0, sound_s: 0, track_ready_state: 'live', track_muted: false });
    expect(h.silent_s).toBeGreaterThan(113.9);
  });

  it('silence under 3 s is fine; at 3 s it is no input', () => {
    const m = new InputMeter();
    feedSeconds(m, 2.9, q(0));
    expect(inputHealth(m.snapshot(), SR, live, 0).no_input).toBe(false);
    feedSeconds(m, (NO_INPUT_AFTER_MS / 1000) - 2.9 + 0.01, q(0));
    expect(inputHealth(m.snapshot(), SR, live, 0).no_input).toBe(true);
  });

  it('sound resets the silent run', () => {
    const m = new InputMeter();
    feedSeconds(m, 5, q(0));
    m.feed(q(0.2), 128);
    expect(inputHealth(m.snapshot(), SR, live, 0)).toMatchObject({ no_input: false, reason: null });
  });

  it('empty quanta after the ring started are no input at once; startup ones are not', () => {
    const m = new InputMeter();
    m.feed([], 128); // before the source was connected
    m.feed(q(0.3), 128);
    const base = m.snapshot().emptyQuanta;
    expect(inputHealth(m.snapshot(), SR, live, base).no_input).toBe(false);
    m.feed([], 128);
    expect(inputHealth(m.snapshot(), SR, live, base)).toMatchObject({ no_input: true, reason: 'EMPTY_INPUT', empty_quanta_since_start: 1 });
  });

  it('reports the track state (no track → nulls)', () => {
    const h = inputHealth({ emptyQuanta: 0, silentFrames: 0, soundFrames: 0, inputChannels: 2 }, SR, undefined, 0);
    expect([h.track_ready_state, h.track_muted, h.track_enabled]).toEqual([null, null, null]);
    const t = inputHealth({ emptyQuanta: 0, silentFrames: 0, soundFrames: 0, inputChannels: 2 }, SR, { readyState: 'ended', muted: true, enabled: true }, 0);
    expect([t.track_ready_state, t.track_muted]).toEqual(['ended', true]);
  });
});

describe('shouldReport', () => {
  const h = (no_input: boolean) => ({ no_input }) as any;
  it('first sample, every change, and every 2 s while no input', () => {
    expect(shouldReport(undefined, h(false), 0)).toBe(true);
    expect(shouldReport({ noInput: false, at: 0 }, h(false), 60_000)).toBe(false);
    expect(shouldReport({ noInput: false, at: 0 }, h(true), 10)).toBe(true);
    expect(shouldReport({ noInput: true, at: 0 }, h(true), NO_INPUT_RESEND_MS - 1)).toBe(false);
    expect(shouldReport({ noInput: true, at: 0 }, h(true), NO_INPUT_RESEND_MS)).toBe(true);
    expect(shouldReport({ noInput: true, at: 0 }, h(false), 1)).toBe(true);
  });
});

describe('noInputAlert (CAPTURE_NO_INPUT)', () => {
  const silent = { no_input: true, reason: 'SILENT' as const, silent_s: 12.4, empty_quanta_since_start: 0, track_ready_state: 'live', track_muted: false };
  it('red when the armed tab is audible but the input is silent (the user report)', () => {
    expect(noInputAlert(silent, { armedTab: true, otherTabs: 0 })).toMatch(/armed tab is playing.*silence for 12 s/);
  });
  it('red when another tab plays and the armed one is silent (wrong tab armed)', () => {
    expect(noInputAlert(silent, { armedTab: false, otherTabs: 1 })).toMatch(/another tab/);
  });
  it('not red when nothing plays anywhere (paused sample)', () => {
    expect(noInputAlert(silent, { armedTab: false, otherTabs: 0 })).toBeUndefined();
  });
  it('empty input is always red', () => {
    expect(noInputAlert({ ...silent, reason: 'EMPTY_INPUT', empty_quanta_since_start: 7 }, { armedTab: false, otherTabs: 0 })).toMatch(/7 empty audio blocks/);
  });
  it('a muted track is named', () => {
    expect(noInputAlert({ ...silent, track_muted: true }, { armedTab: true, otherTabs: 0 })).toMatch(/muted \(no audio delivered\)/);
  });
  it('healthy input: no alert', () => {
    expect(noInputAlert({ ...silent, no_input: false, reason: null }, { armedTab: true, otherTabs: 3 })).toBeUndefined();
  });
});
