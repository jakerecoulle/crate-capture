// Pure HTML builders for the popup (unit-tested in tests/unit/uploader/popup-view.test.ts).
// Every string that comes from storage or the service goes through esc() (test-plan P12).
import type { ServiceStatus, ReviewItem } from '../../lib/api';
import type { OutboxSummary } from '../../lib/uploader';
import { explain } from '../../lib/uploader';

export function esc(s: unknown): string {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

const time = (t: number) => new Date(t).toLocaleTimeString();
const mb = (b: number) => `${(b / 1e6).toFixed(1)} MB`;

export interface LastCaptureView {
  capture_id: string;
  state: string;
  seconds: number;
  peak: number;
  at: number;
  error?: { code: string; message: string };
  alert?: { code: string; message: string };
}

function dbfs(peak: number) {
  return peak > 0 ? `${(20 * Math.log10(peak)).toFixed(1)} dBFS` : 'silence';
}

export function lastCaptureHtml(last: LastCaptureView | undefined): string {
  if (!last) return 'No capture yet.';
  const state =
    last.state === 'done' ? '<span class="ok">sent</span>' : last.state === 'dead' ? '<b>not sent</b>' : 'waiting to send';
  let html = `Last capture ${esc(time(last.at))}: ${Number(last.seconds).toFixed(1)} s, peak ${esc(dbfs(last.peak))}, ${state}.`;
  if (last.alert) html += `<div class="bad">${esc(last.alert.code)}: ${esc(last.alert.message)}</div>`;
  if (last.error) html += `<div class="row">${esc(last.error.code)}: ${esc(last.error.message)}</div>`;
  return html;
}

export function alertHtml(a: { code: string; message: string; at?: number } | undefined): string {
  if (!a) return '';
  return `<div class="bad">${esc(a.code)}: ${esc(a.message)}<button class="link" data-act="dismissAlert">Dismiss</button></div>`;
}

/** Service line: review counts, calibrating, stub warning. Never shows "0 to review" when unknown (R05, P24). */
export function serviceHtml(s: ServiceStatus | undefined): string {
  if (!s) return '<div class="muted">Service: not checked yet.</div>';
  const parts: string[] = [];
  if (!s.ok) {
    const since = s.failingSince ? ` since ${esc(time(s.failingSince))}` : '';
    parts.push(`<div class="warn">Service not answering${since} (${esc(s.error ?? 'error')}). Review count unknown${s.needs_review ? `; last known ${s.needs_review.red} red, ${s.needs_review.yellow} yellow` : ''}.</div>`);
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
