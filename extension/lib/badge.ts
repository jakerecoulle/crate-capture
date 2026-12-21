// The one badge renderer (test-plan R15): every badge write goes through badgeFor(), computed from state.
// Precedence (wave2-rulings F9, highest first):
//   1. unresolved red alert (lastAlert → ERR, silent last capture → SIL)
//   2. unacknowledged dead letters (N!)
//   3. IN (green) while a mark is open: transient and user-initiated (leader D5 ruling)
//   4. needs_review: red count on red, else yellow count on amber
//   5. calibrating dot (appended to the idle text)
//   6. idle: pending count ↑N, else ON / OFF
// A failed /status poll never shows counts as zero: the title says the count is unknown (plan D4).

export const COLORS = {
  red: '#FF3636',
  amber: '#F5A623',
  grey: '#555555',
  green: '#3DC300',
} as const;

export interface BadgeInput {
  armed: boolean;
  inMark: boolean;
  pending: number; // pending + uploading
  dead: number; // dead letters not yet acknowledged
  alert?: { code: string; message?: string }; // lastAlert
  silent?: boolean; // last capture is SILENT_CAPTURE
  /** last known needs_review; `statusOk=false` means it is stale or never known */
  review?: { red: number; yellow: number };
  statusOk: boolean;
  calibrating?: boolean;
}

export interface Badge {
  text: string;
  color: string;
  title: string;
  level: 1 | 2 | 3 | 4 | 5 | 6;
}

export function count(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '?';
  return n > 99 ? '99+' : String(Math.floor(n));
}

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

export function badgeFor(s: BadgeInput): Badge {
  const notes: string[] = [];
  if (s.pending > 0) notes.push(`${plural(s.pending, 'capture')} waiting to upload`);
  if (!s.statusOk) notes.push('review count unknown (service not answering)');
  if (s.armed) notes.push(s.inMark ? 'armed, in mark set' : 'armed');
  else notes.push('not armed');
  const tail = notes.length ? ` · ${notes.join(' · ')}` : '';

  if (s.silent || s.alert) {
    const silentOnly = s.silent && !s.alert;
    const what = s.alert ? `${s.alert.code}${s.alert.message ? `: ${s.alert.message}` : ''}` : 'SILENT_CAPTURE: the last capture is digital silence';
    return { text: silentOnly ? 'SIL' : 'ERR', color: COLORS.red, title: `crate-capture: ${what}${tail}`, level: 1 };
  }
  if (s.dead > 0) {
    return {
      text: `${count(s.dead)}!`,
      color: COLORS.red,
      title: `crate-capture: ${plural(s.dead, 'capture')} rejected by the service (open the popup: Download WAV / Retry)${tail}`,
      level: 2,
    };
  }
  if (s.armed && s.inMark) {
    return { text: 'IN', color: COLORS.green, title: `crate-capture: in mark set, press ⌥⇧S again to mark out${tail}`, level: 3 };
  }
  if (s.statusOk && s.review && s.review.red > 0) {
    return { text: count(s.review.red), color: COLORS.red, title: `crate-capture: ${plural(s.review.red, 'red capture')} need review${tail}`, level: 4 };
  }
  if (s.statusOk && s.review && s.review.yellow > 0) {
    return {
      text: count(s.review.yellow),
      color: COLORS.amber,
      title: `crate-capture: ${plural(s.review.yellow, 'yellow capture')} need review${tail}`,
      level: 4,
    };
  }
  const idle = s.pending > 0 ? `↑${count(s.pending)}` : s.armed ? 'ON' : 'OFF';
  const idleColor = COLORS.grey;
  if (s.calibrating && s.statusOk) {
    return { text: `${idle}•`, color: idleColor, title: `crate-capture: calibrating (green results are not yet verified)${tail}`, level: 5 };
  }
  return { text: idle, color: idleColor, title: `crate-capture${tail}`, level: 6 };
}
