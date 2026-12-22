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
/** The popup says "receiving audio" when the current zero run is shorter than this. */
export const RECEIVING_MAX_SILENT_S = 0.5;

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
  /** true: the input has been absent or exact digital silence for >= NO_INPUT_AFTER_MS, right now */
  no_input: boolean;
  /** EMPTY_INPUT: no input channels at the moment; SILENT: channels present, all zeros. Stateful: it clears
   *  as soon as a non-zero sample arrives (review B2: never latched) */
  reason: 'EMPTY_INPUT' | 'SILENT' | null;
  /** quanta with no input channels since arming (= capture_health.dropped_quanta) */
  empty_quanta: number;
  /** diagnostic only: empty quanta that appeared after the ring started */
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
  // Review B2: judged on the CURRENT run only (silentFrames resets on any non-zero sample, and counts empty
  // quanta too), so one empty block never turns anything red and recovery clears it.
  const reason = silentMs < NO_INPUT_AFTER_MS ? null : s.inputChannels === 0 ? 'EMPTY_INPUT' : 'SILENT';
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
/** The popup banner and the badge say "no sound" when this is true (one signal for both, quality review). */
export function noSound(h: { no_input?: boolean; sound_s?: number } | undefined): boolean {
  return !!h && (h.no_input === true || h.sound_s === 0);
}

export function shouldReport(prev: { noInput: boolean; at: number; noSound?: boolean } | undefined, h: InputHealth, now: number): boolean {
  if (!prev) return true;
  if (prev.noInput !== h.no_input) return true;
  if (prev.noSound !== undefined && prev.noSound !== noSound(h)) return true; // first sound since arming: badge update
  return h.no_input && now - prev.at >= NO_INPUT_RESEND_MS;
}

/**
 * Background decision (needs chrome.tabs, so it is not made in the offscreen document). Silence alone is
 * normal (the sample is paused): it is red only when Chrome reports sound somewhere. Empty quanta are
 * always red (the audio graph is broken).
 */
/** "Title (host)" of a tab for messages; title truncated. */
export function tabLabel(t: { title?: string; url?: string } | undefined): string {
  if (!t) return 'an unknown tab';
  let host = '';
  try {
    host = t.url ? new URL(t.url).host : '';
  } catch {
    host = '';
  }
  const title = (t.title ?? '').trim();
  const short = title.length > 60 ? `${title.slice(0, 57)}…` : title;
  return short && host ? `"${short}" (${host})` : short ? `"${short}"` : host || 'an untitled tab';
}

export function noInputAlert(
  h: InputHealth,
  audible: { armedTab: boolean; otherTabs: number; armedLabel?: string; otherLabels?: string[] },
  hotkey = '⌃⇧S',
): string | undefined {
  if (!h.no_input) return undefined;
  const armed = audible.armedLabel ?? 'the armed tab';
  const track = `track ${h.track_ready_state ?? '?'}${h.track_muted ? ', muted (no audio delivered)' : ''}`;
  const s = Math.round(h.silent_s);
  if (h.reason === 'EMPTY_INPUT') {
    return `The capture of ${armed} has had no input for ${s} s (${track}). Nothing is being recorded. Re-arm the tab (${hotkey} on it).`;
  }
  if (audible.armedTab) {
    return `Chrome says ${armed} is playing, but the capture has received only silence for ${s} s (${track}). Nothing is being recorded. Re-arm the tab (${hotkey} on it); if it persists, reload the page.`;
  }
  // Review S4: once the armed tab has played, the user picked the right tab; a paused sample with music
  // elsewhere is not an alert.
  if (audible.otherTabs > 0 && h.sound_s === 0) {
    const where = audible.otherLabels?.length ? audible.otherLabels.join(', ') : 'another tab';
    return `Sound is playing in ${where}, but the armed tab ${armed} has been silent since arming. Arm the tab that plays (${hotkey} on it).`;
  }
  return undefined; // nothing plays anywhere, or a paused sample: silence is expected
}
