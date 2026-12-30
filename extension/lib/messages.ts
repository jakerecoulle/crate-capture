// v2 user-facing copy. The strings follow draft-pragmatist §4 (states) and §5 (failures) word for word;
// tests/unit/messages.test.ts and the e2e suite assert them exactly. Change the spec first, then here.

export interface ErrorCopy {
  /** one line on the screen */
  say: string;
  /** the fix, under it ('' when the line says it all) */
  fix: string;
  /** Retry can help (the send is idempotent) */
  retry: boolean;
  /** the clip did land in Live (WARP_STUCK, DUPLICATE): no Retry, the drop is done */
  landed?: boolean;
  /** no take behind the error (arm/capture failed): OK only */
  noTake?: boolean;
  /** §5's one line already holds the fix: never add the device's fix under it */
  fixInSay?: boolean;
}

export const MAX_SECONDS = 300;
export const PLACED_HOLD_MS = 4000;
export const STALE_MS = 10 * 60_000;
export const SILENCE_HINT_MS = 3000;
/** −60 dBFS */
export const SILENCE_LEVEL = 0.001;

export const COPY = {
  connecting: 'Looking for Live…',
  ready: (bpm?: number, bar?: number) =>
    ['Live is listening', bpm !== undefined ? `${fmtBpm(bpm)} BPM` : '', bar !== undefined ? `bar ${bar}` : ''].filter(Boolean).join(' · '),
  offline: "Live isn't listening",
  offlineFix: 'Open Live and add Crate Capture to any track.',
  recording: (s: number) => `Recording… ${clock(s)}`,
  silent: 'Hearing nothing — is the tab playing?',
  sending: 'Sending to Live…',
  placing: 'Placing in Live…',
  placed: (track: number, bar: number) => `On track ${track} at bar ${bar}`,
  arrangerHint: 'press Tab to see it',
  readbackMismatch: 'Placed — check the clip in Live',
  waitingForRecording: 'Live is recording — it drops in when you stop',
  waiting: (n: number) => `${n} clip${n === 1 ? '' : 's'} waiting · Drop in`,
  maxLength: 'Stopped at 5:00 (max).',
  streamEnded: 'Chrome stopped the recording. What was captured is kept.',
  pairSoon: 'Pair phone · coming soon',
  kept: (n: number) => `${n} take${n === 1 ? '' : 's'} didn't reach Live`,
} as const;

/**
 * §5 copy, keyed by the device's `code` (contracts/drop-v2.md error table), plus client codes OFFLINE,
 * API_MISMATCH, TIMEOUT, CAPTURE_FAILED, STREAM_ENDED. Where §5 has one line that already holds the fix,
 * `fix` is ''. The popup falls back to the device's `fix` whenever the local one is empty (review M2).
 *   retry:  Retry can help (the same X-Drop-Id is sent again)
 *   landed: the clip IS in Live (WARP_STUCK, DUPLICATE)
 *   noTake: no take exists behind the error (arm/capture failures): no Retry, no Save WAV
 */
export function errorCopy(code: string, detail: { message?: string; track_number?: number } = {}): ErrorCopy {
  const d = detail.message || 'unknown error';
  switch (code) {
    case 'OFFLINE':
      return { say: COPY.offline, fix: COPY.offlineFix, retry: true };
    case 'SILENT':
      return { say: 'That was silent — nothing was added to Live.', fix: 'Check the tab is playing, then record again.', retry: false };
    case 'DISK':
      return { say: "Couldn't save the audio on this Mac (disk full?).", fix: 'Free some disk space, then Retry.', retry: true };
    case 'LIVE_BUSY':
    case 'TIMEOUT':
      return { say: "Live didn't answer — close any open dialog in Live, then Retry.", fix: '', retry: true, fixInSay: true };
    case 'WARP_STUCK':
      return { say: 'Placed, but Live warped it — turn Warp off in the clip.', fix: '', retry: false, landed: true, fixInSay: true };
    case 'DUPLICATE':
      return { say: `Already in Live on track ${detail.track_number ?? '?'}.`, fix: '', retry: false, landed: true, fixInSay: true };
    case 'CLIP_CREATE_FAILED':
      // Retry is the designed recovery: the device reuses its flagged track (review M1).
      return { say: `Live couldn't place the clip: ${d}.`, fix: 'The empty track is flagged "? capture failed"; delete it, then Retry.', retry: true };
    case 'TRACKS_CHANGED':
      return { say: 'Something unexpected changed — check Undo.', fix: '', retry: false, fixInSay: true };
    case 'API_MISMATCH':
      return { say: 'Update the Crate Capture device.', fix: 'See SETUP.md in the crate-capture repo.', retry: false };
    case 'BAD_REQUEST':
      return { say: "The device didn't understand this take.", fix: 'Update the extension.', retry: false };
    case 'FORBIDDEN':
      return { say: "Crate Capture in Live didn't accept this browser — reload the extension.", fix: 'Only the Crate Capture extension can send.', retry: false };
    case 'NOT_FOUND':
      return { say: 'Live lost track of this take.', fix: 'Send the drop again.', retry: true };
    case 'TOO_LARGE':
      return { say: 'That take is too big for Live (over 200 MB).', fix: 'Record a shorter clip.', retry: false };
    case 'TOO_LONG':
      return { say: 'Longer than 5:00 — nothing was added to Live.', fix: 'Record a shorter clip.', retry: false };
    case 'BAD_AUDIO':
      return { say: "Live couldn't read that audio.", fix: 'Record again; if it repeats, report it.', retry: false };
    case 'LIVE_ERROR':
      return { say: `Live refused the insert: ${d}.`, fix: 'Retry; if it repeats, report it.', retry: true };
    case 'RECORDING_TOO_LONG':
      return { say: 'Live was recording for over an hour — nothing was added.', fix: 'Stop recording in Live, then Retry.', retry: true };
    case 'STREAM_ENDED':
      return { say: COPY.streamEnded, fix: '', retry: false, noTake: true };
    case 'CAPTURE_FAILED':
      return { say: detail.message || "Couldn't record this tab.", fix: 'Click Record to try again.', retry: false, noTake: true };
    default:
      // Every device error has code, message and fix (§5): show them as sent, never a silent failure.
      return { say: detail.message || `Something went wrong (${code}).`, fix: '', retry: true };
  }
}

export function clock(s: number): string {
  const t = Math.max(0, Math.floor(s));
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
}

function fmtBpm(b: number): string {
  return Number.isInteger(b) ? String(b) : b.toFixed(1).replace(/\.0$/, '');
}

/** §1 bar shown to the user: floor(beats / (4·n/d)) + 1 (one time signature assumed). */
export function barOf(beats: number, sig: [number, number] = [4, 4]): number {
  const perBar = (4 * sig[0]) / sig[1];
  return Math.floor(beats / perBar) + 1;
}
