// Pure popup view model: one snapshot from the service worker → what the screen says (draft-pragmatist §4).
// Unit-tested state by state (tests/unit/popup-state.test.ts); the popup only renders what this returns.

import { barOf, clock, COPY, errorCopy, PLACED_HOLD_MS, SILENCE_HINT_MS } from './messages';
import type { DropError, DropResult } from './drops';
import type { UpdateInfo } from './update-notice';

export type ConnState = 'connecting' | 'ready' | 'offline' | 'api' | 'forbidden';
export type Phase = 'sending' | 'placing' | 'waiting_for_recording' | 'placed' | 'landed' | 'error' | 'waiting';

export interface Snapshot {
  conn: ConnState;
  live?: { tempo?: number; bar?: number; playing?: boolean };
  recording?: { startedAt: number; level: number; quietMs: number; tab?: string };
  /** the latest take since the popup's last Record */
  current?: { id: string; phase: Phase; name: string; seconds: number; at: number; result?: DropResult; error?: DropError; notice?: string };
  /** waiting + failed takes (can be sent: Drop in) */
  waiting: number;
  /** takes that never reached Live and can't be re-sent (kept until Save WAV / Discard) */
  kept?: number;
  hotkey: string;
  /** #193: a newer release (from the device's /v2/status) */
  update?: UpdateInfo;
}

export type StateName =
  | 'connecting'
  | 'ready'
  | 'offline'
  | 'recording'
  | 'silent'
  | 'sending'
  | 'placing'
  | 'placed'
  | 'waiting_for_recording'
  | 'waiting'
  | 'error';

export interface Button {
  id: 'retry' | 'save' | 'dropin' | 'tryagain' | 'dismiss' | 'discard' | 'review';
  label: string;
  primary?: boolean;
}

export interface View {
  state: StateName;
  say: string;
  sub: string;
  led: 'on' | 'off' | 'err' | 'blink';
  ledText: string;
  rec: 'record' | 'stop' | 'busy';
  hint: string;
  timer?: string;
  /** 0..1 live level for the meter */
  level?: number;
  /** amber hint line under the timer (silence) */
  warn?: string;
  buttons: Button[];
  /** extra line (waiting clips while offline) */
  queued?: string;
  /** codes for the screen decoration */
  look: 'idle' | 'rec' | 'send' | 'landed' | 'error' | 'amber';
}

const keyHint = (hotkey: string, what: string) => (hotkey ? `${what} · ${hotkey}` : what);

export function viewFor(s: Snapshot, now: number): View {
  const base = { buttons: [] as Button[], hint: '', sub: '' };
  const conn = connLed(s.conn);

  if (s.recording) {
    const secs = (now - s.recording.startedAt) / 1000;
    const silent = s.recording.quietMs >= SILENCE_HINT_MS;
    return {
      ...base,
      state: silent ? 'silent' : 'recording',
      say: COPY.recording(secs),
      sub: s.recording.tab ?? '',
      timer: clock(secs),
      level: s.recording.level,
      warn: silent ? COPY.silent : undefined,
      led: 'blink',
      ledText: 'Rec',
      rec: 'stop',
      hint: keyHint(s.hotkey, 'Stop and send'),
      look: silent ? 'amber' : 'rec',
    };
  }

  const c = s.current;
  const note = c?.notice ?? '';
  if (c && (c.phase === 'sending' || c.phase === 'placing')) {
    return {
      ...base,
      state: c.phase,
      say: c.phase === 'sending' ? COPY.sending : COPY.placing,
      sub: [clock(c.seconds), note].filter(Boolean).join(' · '),
      ...conn,
      rec: 'busy',
      hint: 'Hang tight,\nabout a second',
      look: 'send',
    };
  }
  if (c?.phase === 'waiting_for_recording') {
    return { ...base, state: 'waiting_for_recording', say: COPY.waitingForRecording, sub: c.name, ...conn, rec: 'record', hint: keyHint(s.hotkey, 'Record another'), look: 'amber' };
  }
  if (c?.phase === 'placed' && c.result && now - c.at < PLACED_HOLD_MS) {
    const r = c.result;
    const bar = r.bar ?? (r.beat_time !== undefined ? barOf(r.beat_time) : undefined);
    const extra = r.arranger_visible === false ? COPY.arrangerHint : '';
    // m3: never "On track 0": without a track number, say where by name.
    const known = typeof r.track_number === 'number' && r.track_number > 0;
    const mismatch = r.readback_mismatch ? COPY.readbackMismatch : undefined;
    return {
      ...base,
      state: 'placed',
      warn: mismatch,
      say: known ? COPY.placed(r.track_number!, bar ?? 1) : `On a new track “${r.track_name || c.name}”`,
      sub: [known ? `“${c.name}”` : '', extra, note].filter(Boolean).join(' · '),
      ...conn,
      rec: 'record',
      hint: keyHint(s.hotkey, 'Record another'),
      look: 'landed',
    };
  }
  if (c && (c.phase === 'error' || c.phase === 'landed') && c.error) {
    const e = errorCopy(c.error.code, { message: c.error.message, track_number: c.error.track_number ?? c.result?.track_number });
    const fix = e.fix || (e.fixInSay ? '' : c.error.fix || ''); // M2: the device's fix when we have none of our own
    const buttons: Button[] = e.noTake
      ? [{ id: 'dismiss', label: 'OK', primary: true }]
      : e.landed
        ? [{ id: 'dismiss', label: 'OK', primary: true }]
        : e.retry
          ? [{ id: 'retry', label: 'Retry', primary: true }, { id: 'save', label: 'Save WAV' }]
          : [{ id: 'save', label: 'Save WAV', primary: true }, { id: 'discard', label: 'Discard' }]; // B1: kept until the user decides
    // m4: a landed clip (DUPLICATE, WARP_STUCK) is safe in Live: amber, not red.
    return {
      ...base,
      state: 'error',
      say: e.say,
      sub: [fix, note].filter(Boolean).join(' · '),
      led: e.landed ? conn.led : 'err',
      ledText: conn.ledText,
      rec: 'record',
      buttons,
      hint: '',
      look: e.landed ? 'amber' : 'error',
    };
  }

  if (s.conn === 'offline') {
    return {
      ...base,
      state: 'offline',
      say: COPY.offline,
      sub: COPY.offlineFix,
      ...conn,
      rec: 'record',
      hint: keyHint(s.hotkey, 'Record anyway'),
      buttons: [{ id: 'tryagain', label: 'Try again', primary: true }],
      queued: [s.waiting ? `${s.waiting} clip${s.waiting === 1 ? '' : 's'} waiting` : '', keptLine(s) ?? ''].filter(Boolean).join(' · ') || undefined,
      look: 'error',
    };
  }
  if (s.conn === 'api' || s.conn === 'forbidden') {
    // M5: a device that answers 403 is open; "open Live" would loop the user forever.
    const e = errorCopy(s.conn === 'api' ? 'API_MISMATCH' : 'FORBIDDEN');
    return { ...base, state: 'error', say: e.say, sub: e.fix, ...conn, rec: 'record', hint: keyHint(s.hotkey, 'Record anyway'), look: 'error' };
  }
  if (s.waiting > 0 && s.conn === 'ready') {
    return {
      ...base,
      state: 'waiting',
      say: COPY.waiting(s.waiting),
      sub: '',
      ...conn,
      rec: 'record',
      hint: keyHint(s.hotkey, 'Record tab'),
      buttons: [{ id: 'dropin', label: 'Drop in', primary: true }, ...keptButton(s)],
      queued: keptLine(s),
      look: 'amber',
    };
  }
  if (s.conn === 'connecting') {
    return { ...base, state: 'connecting', say: COPY.connecting, ...conn, rec: 'record', hint: keyHint(s.hotkey, 'Record tab'), look: 'idle' };
  }
  return {
    ...base,
    state: 'ready',
    say: COPY.ready(s.live?.tempo, s.live?.bar),
    sub: s.live?.playing ? 'Live is playing' : '',
    ...conn,
    rec: 'record',
    hint: keyHint(s.hotkey, 'Record tab'),
    buttons: keptButton(s),
    queued: keptLine(s),
    look: 'idle',
  };
}

const keptLine = (s: Snapshot) => (s.kept ? COPY.kept(s.kept) : undefined);
const keptButton = (s: Snapshot): Button[] => (s.kept ? [{ id: 'review', label: 'Review' }] : []);

function connLed(c: ConnState): { led: View['led']; ledText: string } {
  switch (c) {
    case 'ready':
      return { led: 'on', ledText: 'Live' };
    case 'offline':
      return { led: 'err', ledText: 'No Live' };
    case 'api':
      return { led: 'err', ledText: 'Old device' };
    case 'forbidden':
      return { led: 'err', ledText: 'Refused' };
    default:
      return { led: 'off', ledText: '…' };
  }
}
