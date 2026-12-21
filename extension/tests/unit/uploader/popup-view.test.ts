// F9 popup view: dead letters with Download WAV + Retry, escaping (P12), calibrating (P20/P21), unknown != empty (P24).
import { describe, expect, it } from 'vitest';
import { ago, alertsHtml, esc, lastCaptureHtml, outboxHtml, reviewsHtml, serviceHtml } from '../../../entrypoints/popup/view';
import type { OutboxSummary } from '../../../lib/uploader';

const XSS = '<img src=x onerror=alert(1)>';
const sum = (p: Partial<OutboxSummary> = {}): OutboxSummary => ({ pending: 0, dead: 0, deadUnacked: 0, done: 0, deadList: [], pendingList: [], ...p });
const dl = (id: string, code: string, extra = {}) => ({
  capture_id: id,
  created_at: 1,
  updated_at: 2,
  attempts: 1,
  seconds: 4.2,
  bytes: 47e6,
  error: { code, message: `msg ${XSS}`, status: 413 },
  acknowledged: false,
  audioLost: false,
  ...extra,
});

describe('dead letters (F9-P10/P11)', () => {
  it('lists every dead capture with code, words, Download WAV and Retry', () => {
    const h = outboxHtml(sum({ dead: 2, deadList: [dl('a', 'TOO_LARGE'), dl('b', 'UNSUPPORTED_AUDIO')] }));
    expect(h).toMatch(/2 not sent/);
    for (const id of ['a', 'b']) {
      expect(h).toContain(`data-act="download" data-id="${id}"`);
      expect(h).toContain(`data-act="retry" data-id="${id}"`);
      expect(h).toContain(`data-act="acknowledge" data-id="${id}"`);
    }
    expect(h).toContain('TOO_LARGE');
    expect(h).toContain('47.0 MB');
  });
  it('F9-R16 audio lost: no Download/Retry buttons, says so', () => {
    const h = outboxHtml(sum({ dead: 1, deadList: [dl('a', 'AUDIO_MISSING', { audioLost: true })] }));
    expect(h).toMatch(/Audio lost/);
    expect(h).not.toContain('data-act="download"');
  });
  it('acknowledged letters stay listed without the dismiss button', () => {
    const h = outboxHtml(sum({ dead: 1, deadList: [dl('a', 'TOO_LARGE', { acknowledged: true })] }));
    expect(h).toContain('data-act="retry"');
    expect(h).not.toContain('data-act="acknowledge"');
  });
  it('pending count with the last error and Retry now', () => {
    const h = outboxHtml(sum({ pending: 3, pendingList: [{ capture_id: 'a', created_at: 1, attempts: 4, seconds: 1, last_error: { code: 'NETWORK', message: '' } }] }));
    expect(h).toMatch(/3 waiting to upload/);
    expect(h).toContain('NETWORK');
    expect(h).toContain('data-act="retryNow"');
  });
});

describe('F9-P12 escaping', () => {
  it('no raw service or storage text reaches innerHTML', () => {
    const outs = [
      outboxHtml(sum({ dead: 1, deadList: [dl(`"><b ${XSS}`, XSS)] })),
      alertsHtml([{ code: XSS, message: XSS }]),
      lastCaptureHtml({ capture_id: 'a', state: 'dead', seconds: 1, peak: 0.5, at: 1, error: { code: XSS, message: XSS }, alert: { code: XSS, message: XSS } }),
      reviewsHtml({ ok: true, items: [{ capture_id: XSS, name: XSS, level: XSS, reasons: [XSS] }] }, 'http://127.0.0.1:47823'),
      reviewsHtml({ ok: false, error: XSS }, ''),
      serviceHtml({ ok: false, reachable: false, failures: 1, statusFailures: 0, at: 1, error: XSS }),
    ];
    for (const h of outs) expect(h).not.toMatch(/<img/);
    expect(esc(`'"<>&`)).toBe('&#39;&quot;&lt;&gt;&amp;');
  });
});

describe('alerts (review B1)', () => {
  it('lists every active condition; a dismissed one says it stays red', () => {
    const h = alertsHtml([
      { code: 'SERVICE_UNREACHABLE', message: 'down', dismissed: true },
      { code: 'CAPTURE_STREAM_ENDED', message: 'ended' },
    ]);
    expect(h).toContain('SERVICE_UNREACHABLE');
    expect(h).toMatch(/stays red until it is fixed/);
    expect(h).toContain('data-act="dismissAlert" data-code="CAPTURE_STREAM_ENDED"');
    expect(h).not.toContain('data-code="SERVICE_UNREACHABLE"');
    expect(alertsHtml([])).toBe('');
  });
});

describe('service line', () => {
  it('F9-P20 calibrating shown prominently', () =>
    expect(serviceHtml({ ok: true, reachable: true, failures: 0, statusFailures: 0, at: 1, needs_review: { red: 0, yellow: 0 }, calibrating: true })).toMatch(/calibrating: green is not yet verified/));
  it('F9-P21 unknown calibration is "unknown", never "calibrated"', () => {
    const h = serviceHtml({ ok: false, reachable: false, failures: 1, statusFailures: 0, at: 1, error: 'down' });
    expect(h).toMatch(/Calibration state unknown/);
    expect(h).not.toMatch(/Calibrated\./);
  });
  it('F9-P24/R05 service down: "not answering", review count unknown, last known shown as such', () => {
    const h = serviceHtml({ ok: false, reachable: false, failures: 2, statusFailures: 0, at: 1, failingSince: 1, error: 'Failed to fetch', needs_review: { red: 2, yellow: 1 } });
    expect(h).toMatch(/not answering/);
    expect(h).toMatch(/Review count unknown; last known 2 red, 1 yellow/);
    expect(h).not.toMatch(/Nothing to review/);
  });
  it('review N1: stale counts say when they were last updated', () => {
    const h = serviceHtml({ ok: false, reachable: true, failures: 0, statusFailures: 3, at: 1_000_000 + 3 * 60_000, okAt: 1_000_000, error: '/status: HTTP 500', needs_review: { red: 2, yellow: 0 } });
    expect(h).toMatch(/invalid status/);
    expect(h).toMatch(/last known 2 red, 0 yellow, last updated 3 min ago/);
    expect(ago(10, 0)).toBe('less than a minute ago');
    expect(ago(3 * 3600_000, 0)).toBe('3 h ago');
  });
  it('counts and the stub warning (F9-I05)', () => {
    const h = serviceHtml({ ok: true, reachable: true, failures: 0, statusFailures: 0, at: 1, needs_review: { red: 1, yellow: 2 }, calibrating: false, warnings: ['STUB_PIPELINE'] });
    expect(h).toMatch(/1 red/);
    expect(h).toMatch(/2 yellow/);
    expect(h).toMatch(/stub pipeline/);
  });
  it('F9-P24 review list unavailable is not "empty"', () => {
    expect(reviewsHtml({ ok: false, error: 'x' }, '')).toMatch(/unreachable/);
    expect(reviewsHtml({ ok: true, items: [] }, '')).toMatch(/empty/);
  });
});
