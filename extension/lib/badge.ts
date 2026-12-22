// The one badge renderer (test-plan R15): every badge write goes through badgeFor(), computed from state.
// Precedence (wave2-rulings F9, highest first):
//   1. unresolved red alert (lastAlert → ERR, silent last capture → SIL)
//   2. unacknowledged dead letters (N!)
//   3. NO♪ (amber) while armed with no sound reaching the recorder (F3b quality), else
//      REC (red) while a mark is open: transient and user-initiated (leader D5 ruling; F3b: REC, so the
//      user sees that it is recording; errors above still win)
//   4. needs_review: red count on red, else yellow count on amber
//   5. calibrating dot (appended to the idle text)
//   6. idle: pending count ↑N, else ON / OFF
// Review B2 ruling: a failed or slow /status poll never downgrades the badge. The last known counts stay
// until a good poll replaces them; with no known counts and the service not answering, a grey '?' shows
// (never ON/OFF). After 3 unreachable polls SERVICE_UNREACHABLE (level 1) takes over.

export const COLORS = {
  red: '#FF3636',
  amber: '#F5A623',
  grey: '#555555',
  green: '#3DC300',
} as const;

export interface BadgeInput {
  armed: boolean;
  inMark: boolean;
  /** armed, but no sound is reaching the recorder (input-guard noSound: same signal as the popup banner) */
  noInput?: boolean;
  pending: number; // pending + uploading
  dead: number; // dead letters not yet acknowledged
  alert?: { code: string; message?: string }; // newest active alert condition
  alerts?: number; // number of active alert conditions
  silent?: boolean; // last capture is SILENT_CAPTURE
  /** last known needs_review (kept through failed polls) */
  review?: { red: number; yellow: number };
  /** the last /status poll gave these counts (false = they are the last known ones) */
  statusOk: boolean;
  /** the service is not answering /health (at least one failed poll in a row) */
  unreachable?: boolean;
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
  if (s.dead > 0) notes.push(`${plural(s.dead, 'capture')} rejected`);
  if (s.review && (s.review.red || s.review.yellow))
    notes.push(`${s.review.red} red, ${s.review.yellow} yellow to review${s.statusOk ? '' : ' (last known)'}`);
  else if (!s.statusOk) notes.push('review count unknown (service not answering)');
  if (s.pending > 0) notes.push(`${plural(s.pending, 'capture')} waiting to upload`);
  if (s.armed) notes.push(s.inMark ? 'armed, in mark set' : 'armed');
  else notes.push('not armed');
  const tail = ` · ${notes.join(' · ')}`;

  if (s.silent || s.alert) {
    const silentOnly = s.silent && !s.alert;
    const more = (s.alerts ?? 0) > 1 ? ` (+${(s.alerts ?? 1) - 1} more)` : '';
    const what = s.alert ? `${s.alert.code}${s.alert.message ? `: ${s.alert.message}` : ''}${more}` : 'SILENT_CAPTURE: the last capture is digital silence';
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
  if (s.armed && s.noInput) {
    // Quality review: never REC (or ON) while nothing is being recorded. Red errors and dead letters still win.
    return { text: 'NO♪', color: COLORS.amber, title: `crate-capture: no sound reaching the recorder${s.inMark ? ' (in mark set)' : ''}: play the sample in the armed tab, or re-arm it${tail}`, level: 3 };
  }
  if (s.armed && s.inMark) {
    return { text: 'REC', color: COLORS.red, title: `crate-capture: recording (in mark set), mark again to save${tail}`, level: 3 };
  }
  if (s.review && s.review.red > 0) {
    return { text: count(s.review.red), color: COLORS.red, title: `crate-capture: ${plural(s.review.red, 'red capture')} need review${tail}`, level: 4 };
  }
  if (s.review && s.review.yellow > 0) {
    return {
      text: count(s.review.yellow),
      color: COLORS.amber,
      title: `crate-capture: ${plural(s.review.yellow, 'yellow capture')} need review${tail}`,
      level: 4,
    };
  }
  if (!s.review && s.unreachable) {
    return { text: '?', color: COLORS.grey, title: `crate-capture: service not answering yet${tail}`, level: 4 };
  }
  const idle = s.pending > 0 ? `↑${count(s.pending)}` : s.armed ? 'ON' : 'OFF';
  if (s.calibrating) {
    return { text: `${idle}•`, color: COLORS.grey, title: `crate-capture: calibrating (green results are not yet verified)${tail}`, level: 5 };
  }
  return { text: idle, color: COLORS.grey, title: `crate-capture${tail}`, level: 6 };
}
