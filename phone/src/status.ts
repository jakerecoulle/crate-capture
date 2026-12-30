// What the phone says for each drop state. The strings are the ones in relay.md §3 (phone table).

export type ServerState =
  | 'uploading' | 'uploaded' | 'delivering' | 'placed' | 'duplicate' | 'waiting' | 'failed' | 'expired';

/** `local` = not yet accepted by the relay (header PUT not done). */
export type DropState = 'local' | ServerState;

export interface DropResult {
  status?: string;
  track_number?: number;
  bar?: number;
  code?: string;
  message?: string;
  retryable?: boolean; // leader ruling 1: only retryable failures get a Retry button
}

/** A local error that stopped the upload or a status call (not a device result). */
export interface LocalError {
  code: string; // UNAUTHORIZED | TOO_LARGE | RELAY_FULL | RATE_LIMITED | DAILY_LIMIT | RELAY_PAUSED | NETWORK | NOT_FOUND | …
  message?: string;
}

export interface StatusInput {
  state: DropState;
  progress?: number; // 0..1 while uploading
  mac_online?: boolean;
  result?: DropResult;
  error?: LocalError;
}

export type Tone = 'busy' | 'ok' | 'wait' | 'err';

export interface StatusLine {
  say: string;
  sub?: string;
  tone: Tone;
  retry: boolean; // show a Retry button
}

export const FINAL_STATES: ReadonlySet<DropState> = new Set(['placed', 'duplicate', 'expired']);

/** States the phone stops polling for (failed needs a Retry from the user). */
export const isSettled = (s: DropState): boolean => FINAL_STATES.has(s) || s === 'failed';

export const pct = (p: number | undefined): number => Math.max(0, Math.min(100, Math.floor((p ?? 0) * 100)));

export const WARP_NOTE = 'Placed, but Live warped it. Turn Warp off on the clip.';

const trimDot = (s: string): string => s.trim().replace(/[.\s]+$/, '');

export function statusLine(d: StatusInput): StatusLine {
  if (d.error) return errorLine(d.error, d.progress);
  switch (d.state) {
    case 'local':
    case 'uploading':
      return { say: `Uploading… ${pct(d.progress)}%`, tone: 'busy', retry: false };
    case 'uploaded':
    case 'delivering':
      if (d.mac_online === false) {
        return { say: 'Sent. Your Mac is offline. It drops in when Live opens with Crate Capture', tone: 'wait', retry: false };
      }
      return { say: 'Your Mac is getting it…', tone: 'busy', retry: false };
    case 'waiting':
      return { say: 'Waiting on your Mac: press Drop in', tone: 'wait', retry: false };
    case 'placed':
    case 'duplicate': {
      // Rule 9: acks carry no names. Rule 8: WARP_STUCK is placed, with a note and no Retry.
      const r = d.result ?? {};
      const sub = r.code === 'WARP_STUCK' ? WARP_NOTE : undefined;
      const say = r.track_number != null && r.bar != null ? `On track ${r.track_number} · bar ${r.bar} ✓` : 'In Live ✓';
      return { say, sub, tone: 'ok', retry: false };
    }
    case 'failed': {
      const reason = trimDot(d.result?.message || d.result?.code || 'unknown error');
      if (d.result?.retryable) return { say: `Live couldn't add it: ${reason}. Retry`, tone: 'err', retry: true };
      return { say: `Live couldn't add it: ${reason}`, tone: 'err', retry: false };
    }
    case 'expired':
      return { say: 'Expired after 7 days', sub: "Your Mac wasn't online for 7 days", tone: 'err', retry: false };
  }
}

const SAVED = 'Your recording is saved on this phone.';

function errorLine(e: LocalError, progress?: number): StatusLine {
  switch (e.code) {
    case 'UNAUTHORIZED':
      return { say: 'This phone was unpaired', sub: 'Scan a new QR code on your Mac to pair again.', tone: 'err', retry: false };
    case 'TOO_LARGE':
      return { say: 'Too big to send: 100 MB max per drop', tone: 'err', retry: false };
    case 'RELAY_FULL':
      return { say: "Your Mac's inbox is full. Open Live with Crate Capture so it can empty, then try again.", tone: 'err', retry: true };
    case 'RATE_LIMITED':
      return { say: 'Too many drops this hour', sub: 'Wait a bit, then Retry.', tone: 'err', retry: true };
    case 'DAILY_LIMIT':
      return { say: 'Daily limit reached — try again tomorrow.', sub: SAVED, tone: 'err', retry: true };
    case 'RELAY_PAUSED':
      return { say: 'The shared relay is paused. Try again later.', sub: SAVED, tone: 'err', retry: true };
    case 'NOT_FOUND':
      return { say: 'The relay lost this drop', sub: 'Retry sends it again.', tone: 'err', retry: true };
    default: {
      const at = progress != null && progress > 0 ? ` at ${pct(progress)}%` : '';
      return { say: `Upload stopped${at}. Retry`, sub: "Couldn't reach the relay.", tone: 'err', retry: true };
    }
  }
}
