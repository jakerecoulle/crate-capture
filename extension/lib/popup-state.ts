// Pure popup view model: one snapshot from the service worker → what the screen says (draft-pragmatist §4).
// Unit-tested state by state (tests/unit/popup-state.test.ts); the popup only renders what this returns.

import { barOf, clock, COPY, errorCopy, PLACED_HOLD_MS, SILENCE_HINT_MS } from './messages';
import type { DropError, DropResult } from './drops';

export type ConnState = 'connecting' | 'ready' | 'offline' | 'api';
export type Phase = 'sending' | 'placing' | 'waiting_for_recording' | 'placed' | 'landed' | 'error' | 'waiting';

export interface Snapshot {
  conn: ConnState;
  live?: { tempo?: number; bar?: number; playing?: boolean };
  recording?: { startedAt: number; level: number; quietMs: number; tab?: string };
  /** the latest take since the popup's last Record */
  current?: { id: string; phase: Phase; name: string; seconds: number; at: number; result?: DropResult; error?: DropError; notice?: string };
  waiting: number;
  hotkey: string;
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
  id: 'retry' | 'save' | 'dropin' | 'tryagain' | 'dismiss';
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
    return {
      ...base,
      state: 'placed',
      say: COPY.placed(r.track_number ?? 0, bar ?? 1),
      sub: [`“${c.name}”`, extra, note].filter(Boolean).join(' · '),
      ...conn,
      rec: 'record',
      hint: keyHint(s.hotkey, 'Record another'),
      look: 'landed',
    };
  }
  if (c && (c.phase === 'error' || c.phase === 'landed') && c.error) {
    const e = errorCopy(c.error.code, { message: c.error.message, track_number: c.error.track_number ?? c.result?.track_number });
    const buttons: Button[] = e.retry ? [{ id: 'retry', label: 'Retry', primary: true }, { id: 'save', label: 'Save WAV' }] : [{ id: 'dismiss', label: 'OK', primary: true }, ...(e.landed ? [] : [{ id: 'save' as const, label: 'Save WAV' }])];
    return {
      ...base,
      state: 'error',
      say: e.say,
      sub: [e.fix, note].filter(Boolean).join(' · '),
      led: 'err',
      ledText: conn.ledText,
      rec: 'record',
      buttons,
      hint: '',
      look: 'error',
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
      queued: s.waiting ? `${s.waiting} clip${s.waiting === 1 ? '' : 's'} waiting` : undefined,
      look: 'error',
    };
  }
  if (s.conn === 'api') {
    const e = errorCopy('API_MISMATCH');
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
      buttons: [{ id: 'dropin', label: 'Drop in', primary: true }],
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
    look: 'idle',
  };
}

function connLed(c: ConnState): { led: View['led']; ledText: string } {
  switch (c) {
    case 'ready':
      return { led: 'on', ledText: 'Live' };
    case 'offline':
      return { led: 'err', ledText: 'No Live' };
    case 'api':
      return { led: 'err', ledText: 'Old device' };
    default:
      return { led: 'off', ledText: '…' };
  }
}
