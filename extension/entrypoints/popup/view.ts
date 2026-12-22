// Pure HTML builders for the popup (unit-tested in tests/unit/uploader/popup-view.test.ts).
// Every string that comes from storage or the service goes through esc() (test-plan P12).
import type { ServiceStatus, ReviewItem } from '../../lib/api';
import type { OutboxSummary } from '../../lib/uploader';
import { explain } from '../../lib/uploader';
import { noSound, RECEIVING_MAX_SILENT_S } from '../../lib/input-guard';
import { whenText } from '../../lib/stale';

export function esc(s: unknown): string {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

const time = (t: number) => new Date(t).toLocaleTimeString();
/** "3 min ago" / "less than a minute ago" (stale review counts, review N1). */
export function ago(now: number, then: number): string {
  const m = Math.floor((now - then) / 60_000);
  return m < 1 ? 'less than a minute ago' : m < 120 ? `${m} min ago` : `${Math.floor(m / 60)} h ago`;
}
const mb = (b: number) => `${(b / 1e6).toFixed(1)} MB`;

export interface LastCaptureView {
  capture_id: string;
  state: string;
  seconds: number;
  peak: number;
  at: number;
  error?: { code: string; message: string };
  alert?: { code: string; message: string };
  alertStale?: boolean;
}

function dbfs(peak: number) {
  return peak > 0 ? `${(20 * Math.log10(peak)).toFixed(1)} dBFS` : 'silence';
}

const PAST: Record<string, string> = { SILENT_CAPTURE: 'silent', CAPTURE_STREAM_ENDED: 'capture stopped', CAPTURE_NO_INPUT: 'no sound reached the recorder' };

export function lastCaptureHtml(last: LastCaptureView | undefined, now = Date.now()): string {
  if (!last) return 'No capture yet.';
  const state =
    last.state === 'done' ? '<span class="ok">sent</span>' : last.state === 'dead' ? '<b>not sent</b>' : 'waiting to send';
  let html = `Last capture ${esc(whenText(last.at, now))}: ${Number(last.seconds).toFixed(1)} s, peak ${esc(dbfs(last.peak))}, ${state}.`;
  // F3b follow-up: once its capture session is over (re-arm, restart, healthy input since), a past capture's
  // problem is grey history with its time, never the big red box.
  if (last.alert && last.alertStale) html += `<div class="row muted">${esc(whenText(last.at, now))}: ${esc(PAST[last.alert.code] ?? last.alert.code)}</div>`;
  else if (last.alert) html += `<div class="bad">${esc(last.alert.code)}: ${esc(last.alert.message)}</div>`;
  if (last.error) html += `<div class="row">${esc(last.error.code)}: ${esc(last.error.message)}</div>`;
  return html;
}

/** m:ss */
export function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/**
 * F3b (user: "it doesn't inform me when it's recording"): the big status line at the top of the popup.
 * Recording (in mark set) / Armed / Not armed, naming the armed tab (review B1).
 */
/** The bound mark shortcut, or a link to set one (re-review: never show a key that does nothing). */
export function shortcutHtml(hotkey: string | null | undefined): string {
  if (hotkey === undefined) return '…';
  if (!hotkey) return `<a href="#" data-act="shortcuts" class="setkey">No shortcut set: click here to set one</a>`;
  return `<kbd>${esc(hotkey)}</kbd>`;
}

/**
 * hotkey: the shortcut bound to 'mark' (chrome.commands.getAll), '' when none is bound, undefined while loading.
 * input: the live input health; no input (or nothing heard since arming) shows the warning, never Recording.
 */
export function statusHtml(
  st:
    | { armed?: boolean; tabId?: number; inMark?: { at: number }; tab?: { label: string }; input?: { no_input?: boolean; sound_s?: number } }
    | undefined,
  activeTabId: number | undefined,
  hotkey: string | null | undefined,
  now: number,
): string {
  const key = shortcutHtml(hotkey);
  const press = (what: string) => (hotkey ? `press ${key} ${what}` : key);
  if (!st?.armed) return `<div class="status off">Not armed<div class="small">${press('on the tab that plays')}</div></div>`;
  const where = esc(st.tab?.label ?? `tab ${st.tabId}`);
  const other = activeTabId !== undefined && st.tabId !== activeTabId ? ' <span class="small">(not this tab)</span>' : '';
  const dead = noSound(st.input);
  const time = st.inMark ? ` <span class="time">${elapsed(now - st.inMark.at)}</span>` : '';
  if (dead) {
    return `<div class="status nosound">⚠ No sound reaching the recorder${time}<div class="small">Armed: ${where}${other}. Play the sample in this tab; if it is playing, re-arm it${hotkey ? ` (${key})` : ''}.</div></div>`;
  }
  if (st.inMark) {
    return `<div class="status rec">● Recording: ${where}${other}${time}<div class="small">${press('again to save')}</div></div>`;
  }
  return `<div class="status armed">Armed: ${where}${other}<div class="small">${press('to mark')}</div></div>`;
}

/** F3b diagnostics: what the armed tab's capture input is receiving (the worklet meter + the track). */
export function inputHtml(
  h:
    | {
        no_input?: boolean;
        reason?: string | null;
        silent_s?: number;
        sound_s?: number;
        empty_quanta?: number;
        track_ready_state?: string | null;
        track_muted?: boolean | null;
        audible?: { armedTab: boolean; otherTabs: number };
      }
    | undefined,
  armed: boolean,
): string {
  if (!armed || !h || h.silent_s === undefined) return '';
  const track = `track ${esc(h.track_ready_state ?? '?')}${h.track_muted ? ', <b>muted</b>' : ''}, ${Number(h.empty_quanta ?? 0)} empty blocks`;
  const heard = `${Number(h.sound_s ?? 0).toFixed(1)} s of sound since arming`;
  if (h.silent_s < RECEIVING_MAX_SILENT_S && !h.no_input) return `Input: <span class="ok">receiving audio</span> (${heard}; ${track}).`;
  const cls = h.no_input && (h.reason === 'EMPTY_INPUT' || h.audible?.armedTab || (h.audible?.otherTabs ?? 0) > 0) ? 'bad' : 'muted';
  return `Input: <span class="${cls}">silent for ${Number(h.silent_s).toFixed(1)} s</span> (${heard}; ${track}).`;
}

/** Cleared problems (grey history with their time): "12:05 yesterday: capture stopped". */
export function historyHtml(list: { code: string; at: number; why?: string }[] | undefined, now = Date.now()): string {
  if (!list?.length) return '';
  const rows = list
    .slice(0, 3)
    .map((h) => `<div>${esc(whenText(h.at, now))}: ${esc(PAST[h.code] ?? h.code)}${h.why ? ` <span class="small">(${esc(h.why)})</span>` : ''}</div>`)
    .join('');
  return `<div class="row muted small">Earlier problems, cleared:${rows}</div>`;
}

/** Every active alert condition. Dismiss only silences the notification; the alert stays until fixed. */
export function alertsHtml(list: { code: string; message: string; dismissed?: boolean }[] | undefined): string {
  if (!list?.length) return '';
  return list
    .map(
      (a) =>
        `<div class="bad">${esc(a.code)}: ${esc(a.message)}` +
        (a.dismissed
          ? '<div class="small">Notification dismissed. This stays red until it is fixed.</div>'
          : `<button class="link" data-act="dismissAlert" data-code="${esc(a.code)}">Dismiss notification</button>`) +
        '</div>',
    )
    .join('');
}

/** Service line: review counts, calibrating, stub warning. Never shows "0 to review" when unknown (R05, P24). */
export function serviceHtml(s: ServiceStatus | undefined): string {
  if (!s) return '<div class="muted">Service: not checked yet.</div>';
  const parts: string[] = [];
  if (!s.ok) {
    const since = !s.reachable && s.failingSince ? ` since ${esc(time(s.failingSince))}` : '';
    const what = s.reachable ? 'Service answered with an invalid status' : 'Service not answering';
    const age = s.okAt ? `, last updated ${ago(s.at, s.okAt)}` : '';
    parts.push(`<div class="warn">${what}${since} (${esc(s.error ?? 'error')}). Review count unknown${s.needs_review ? `; last known ${s.needs_review.red} red, ${s.needs_review.yellow} yellow${age}` : ''}.</div>`);
  } else {
    const nr = s.needs_review!;
    parts.push(
      nr.red || nr.yellow
        ? `<div>Needs review: <b class="red">${nr.red} red</b>, <b class="amber">${nr.yellow} yellow</b>.</div>`
        : '<div class="ok">Nothing to review.</div>',
    );
  }
  if (s.calibrating === true) parts.push('<div class="calib">● calibrating: green is not yet verified on your labels.</div>');
  else if (s.calibrating === undefined) parts.push('<div class="muted">Calibration state unknown.</div>');
  else parts.push('<div class="muted">Calibrated.</div>');
  if (s.ok && s.warnings?.includes('STUB_PIPELINE')) parts.push('<div class="warn">Service runs the stub pipeline: results are placeholders, not analysis.</div>');
  return parts.join('');
}

export function outboxHtml(o: OutboxSummary | undefined): string {
  if (!o) return '';
  const out: string[] = [];
  if (o.pending) {
    const oldest = o.pendingList[0];
    const why = oldest?.last_error ? ` Last try: ${esc(oldest.last_error.code)}.` : '';
    out.push(`<div class="row">${o.pending} waiting to upload (oldest ${esc(time(oldest.created_at))}).${why} <button class="link" data-act="retryNow">Retry now</button></div>`);
  }
  if (o.deadList.length) {
    out.push(`<div class="row"><b>${o.deadList.length} not sent (rejected by the service):</b></div>`);
    for (const d of o.deadList) {
      const code = d.error?.code ?? 'REJECTED';
      out.push(
        `<div class="dead${d.acknowledged ? ' acked' : ''}" data-id="${esc(d.capture_id)}">` +
          `<div>${esc(time(d.created_at))}, ${d.seconds.toFixed(1)} s, ${esc(mb(d.bytes))}: <b>${esc(code)}</b></div>` +
          `<div class="muted">${esc(explain(d.error))}</div>` +
          (d.audioLost
            ? '<div class="bad">Audio lost: this capture cannot be recovered.</div>'
            : `<button data-act="download" data-id="${esc(d.capture_id)}">Download WAV</button>` +
              `<button data-act="retry" data-id="${esc(d.capture_id)}">Retry</button>`) +
          (d.acknowledged ? '' : `<button class="link" data-act="acknowledge" data-id="${esc(d.capture_id)}">Dismiss from badge</button>`) +
          '</div>',
      );
    }
  }
  return out.join('');
}

export function reviewsHtml(r: { ok: boolean; items?: ReviewItem[]; error?: string } | undefined, base: string): string {
  if (!r) return '<div class="muted">Loading review list…</div>';
  if (!r.ok) return `<div class="warn">Review list unavailable: service unreachable (${esc(r.error)}).</div>`;
  if (!r.items?.length) return '<div class="ok">Review list is empty.</div>';
  return r.items
    .map(
      (i) =>
        `<div class="review ${esc(i.level)}"><a href="${esc(base)}/label?capture_id=${encodeURIComponent(i.capture_id)}" target="_blank">` +
        `${esc(i.name ?? i.capture_id)}</a> <span class="muted">${esc(i.level ?? '')} ${esc(i.reasons.join(', '))}</span></div>`,
    )
    .join('');
}
