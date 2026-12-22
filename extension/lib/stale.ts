// F3b follow-up "no stale reds after reload" (pure, unit-tested in tests/unit/stale.test.ts).
// - Red means "true right now". A capture-path alert belongs to a capture session; when the extension starts
//   with no offscreen document (reload, update, browser restart) that session is gone, so its alerts move to
//   grey history instead of staying red.
// - Messages never hardcode a key: '{shortcut}' is filled with the shortcut actually bound to 'mark'.
import * as A from './alerts';

export const SHORTCUT_TOKEN = '{shortcut}';
export const HISTORY_MAX = 10;

/** The bound shortcut, or how to get one. */
export function shortcutText(bound: string | undefined): string {
  return bound ? bound : 'your mark shortcut (none set: set one in chrome://extensions/shortcuts)';
}

export function fillShortcut(message: string, bound: string | undefined): string {
  return message.split(SHORTCUT_TOKEN).join(shortcutText(bound));
}

export interface HistoryEntry {
  code: string;
  message: string;
  at: number; // first raised
  cleared: number;
  why: string;
}

/** Move every capture-only alert to history (the capture session it described no longer exists). */
export function endCaptureSession(set: A.AlertSet, history: HistoryEntry[] | undefined, now: number, why: string) {
  const r = A.resolveSource(set, 'capture');
  const moved = r.cleared.map((code) => ({ code, message: set[code].message, at: set[code].at, cleared: now, why }));
  return { set: r.set, cleared: r.cleared, history: [...moved, ...(history ?? [])].slice(0, HISTORY_MAX) };
}

/** "12:05", "12:05 yesterday" or "Dec 20 12:05" (local time). */
export function whenText(at: number, now: number): string {
  const d = new Date(at);
  const n = new Date(now);
  const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((day(n) - day(d)) / 86_400_000);
  if (days <= 0) return hm;
  if (days === 1) return `${hm} yesterday`;
  return `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${hm}`;
}
