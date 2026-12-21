// F3b: input health while armed (R1). The ring keeps advancing even when the tab stream carries no audio,
// so a dead input was only found at mark out (SILENT_CAPTURE, after the user had already played the sample).
// The worklet meters its input (public/ring-worklet.js InputMeter); the offscreen document samples it every
// INPUT_POLL_MS and the background turns a dead input into a red CAPTURE_NO_INPUT before the user marks.
// Pure and unit-tested (tests/unit/input-guard.test.ts).

/** Silence (exact zeros) longer than this while armed is "no input" (leader rule F3b). */
export const NO_INPUT_AFTER_MS = 3000;
export const INPUT_POLL_MS = 500;
/** While no input, the offscreen re-sends the state this often (the background re-checks audible tabs). */
export const NO_INPUT_RESEND_MS = 2000;

/** What the worklet reports (InputMeter.snapshot). */
export interface MeterSample {
  emptyQuanta: number;
  silentFrames: number;
  soundFrames: number;
  inputChannels: number;
}

export interface TrackInfo {
  readyState: string;
  muted: boolean;
  enabled: boolean;
}

/** capture_health.input (capture-meta/1, optional) and the popup diagnostics. */
export interface InputHealth {
  /** true: the input is absent (empty quanta climbing) or digital silence for >= NO_INPUT_AFTER_MS */
  no_input: boolean;
  /** EMPTY_INPUT: the worklet input has no channels; SILENT: channels present, all zeros */
  reason: 'EMPTY_INPUT' | 'SILENT' | null;
  /** quanta with no input channels since arming (= capture_health.dropped_quanta) */
  empty_quanta: number;
  /** empty quanta that appeared after the ring started (the part that means a broken graph) */
  empty_quanta_since_start: number;
  /** current run of exact zeros, seconds */
  silent_s: number;
  /** seconds of non-zero input since arming */
  sound_s: number;
  input_channels: number;
  track_ready_state: string | null;
  track_muted: boolean | null;
  track_enabled: boolean | null;
}

const r3 = (x: number) => Math.round(x * 1000) / 1000;

/**
 * Health of the input from one meter sample. `baseEmpty` is the empty-quanta count once the ring was running
 * (quanta rendered before the source was connected are not a fault).
 */
export function inputHealth(s: MeterSample, sampleRate: number, track: TrackInfo | undefined, baseEmpty: number): InputHealth {
  const since = Math.max(0, s.emptyQuanta - baseEmpty);
  const silentMs = (s.silentFrames / sampleRate) * 1000;
  const reason = since > 0 ? 'EMPTY_INPUT' : silentMs >= NO_INPUT_AFTER_MS ? 'SILENT' : null;
  return {
    no_input: reason !== null,
    reason,
    empty_quanta: s.emptyQuanta,
    empty_quanta_since_start: since,
    silent_s: r3(silentMs / 1000),
    sound_s: r3(s.soundFrames / sampleRate),
    input_channels: s.inputChannels,
    track_ready_state: track?.readyState ?? null,
    track_muted: track ? track.muted : null,
    track_enabled: track ? track.enabled : null,
  };
}

/** Send the state to the background now? On every change of no_input, and every NO_INPUT_RESEND_MS while no input. */
export function shouldReport(prev: { noInput: boolean; at: number } | undefined, h: InputHealth, now: number): boolean {
  if (!prev) return true;
  if (prev.noInput !== h.no_input) return true;
  return h.no_input && now - prev.at >= NO_INPUT_RESEND_MS;
}

/**
 * Background decision (needs chrome.tabs, so it is not made in the offscreen document). Silence alone is
 * normal (the sample is paused): it is red only when Chrome reports sound somewhere. Empty quanta are
 * always red (the audio graph is broken).
 */
export function noInputAlert(
  h: Pick<InputHealth, 'no_input' | 'reason' | 'silent_s' | 'empty_quanta_since_start' | 'track_ready_state' | 'track_muted'>,
  audible: { armedTab: boolean; otherTabs: number },
): string | undefined {
  if (!h.no_input) return undefined;
  const track = `track ${h.track_ready_state ?? '?'}${h.track_muted ? ', muted (no audio delivered)' : ''}`;
  if (h.reason === 'EMPTY_INPUT') {
    return `The capture gets no input (${h.empty_quanta_since_start} empty audio blocks; ${track}). Nothing is being recorded. Re-arm the tab (⌥⇧S on it).`;
  }
  const s = Math.round(h.silent_s);
  if (audible.armedTab) {
    return `Chrome says the armed tab is playing, but the capture has received only silence for ${s} s (${track}). Nothing is being recorded. Re-arm the tab (⌥⇧S on it); if it persists, reload the page.`;
  }
  if (audible.otherTabs > 0) {
    return `Sound is playing in another tab, but the armed tab has been silent for ${s} s. Arm the tab that plays (⌥⇧S on it).`;
  }
  return undefined; // nothing plays anywhere: silence is expected
}
