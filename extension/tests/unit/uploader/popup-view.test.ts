// F9 popup view: dead letters with Download WAV + Retry, escaping (P12), calibrating (P20/P21), unknown != empty (P24).
import { describe, expect, it } from 'vitest';
import { ago, alertsHtml, elapsed, esc, historyHtml, inputHtml, shortcutHtml, statusHtml, lastCaptureHtml, outboxHtml, reviewsHtml, serviceHtml } from '../../../entrypoints/popup/view';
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

describe('inputHtml (F3b diagnostics)', () => {
  const base = { no_input: false, reason: null, silent_s: 0, sound_s: 12.3, empty_quanta: 0, track_ready_state: 'live', track_muted: false };
  it('nothing when not armed or no data', () => {
    expect(inputHtml(base, false)).toBe('');
    expect(inputHtml(undefined, true)).toBe('');
  });
  it('receiving audio', () => {
    expect(inputHtml(base, true)).toMatch(/receiving audio.*12\.3 s of sound since arming.*track live, 0 empty blocks/);
  });
  it('silent while the armed tab plays is red; silent with nothing playing is grey', () => {
    const dead = { ...base, no_input: true, reason: 'SILENT', silent_s: 114, sound_s: 0 };
    expect(inputHtml({ ...dead, audible: { armedTab: true, otherTabs: 0 } }, true)).toMatch(/class="bad">silent for 114\.0 s/);
    expect(inputHtml({ ...dead, audible: { armedTab: false, otherTabs: 0 } }, true)).toMatch(/class="muted">silent for 114\.0 s/);
  });
  it('a muted track is shown and the state is escaped', () => {
    expect(inputHtml({ ...base, silent_s: 1, track_muted: true, track_ready_state: '<x>' }, true)).toMatch(/track &lt;x&gt;, <b>muted<\/b>/);
  });
});

describe('statusHtml (F3b: is it recording?)', () => {
  const tab = { label: '"Book Of Verse" (samplette.io)' };
  it('not armed', () => expect(statusHtml({ armed: false }, 1, '⌃⇧S', 0)).toMatch(/Not armed.*⌃⇧S/));
  it('armed names the tab (review B1) and says when it is not this tab', () => {
    expect(statusHtml({ armed: true, tabId: 5, tab }, 5, '⌃⇧S', 0)).toMatch(/Armed: &quot;Book Of Verse&quot; \(samplette.io\)<div class="small">press <kbd>⌃⇧S<\/kbd> to mark/);
    expect(statusHtml({ armed: true, tabId: 5, tab }, 6, '⌃⇧S', 0)).toMatch(/not this tab/);
  });
  it('recording with elapsed time since the in mark', () => {
    expect(statusHtml({ armed: true, tabId: 5, tab, inMark: { at: 1000 } }, 5, '⌃⇧S', 1000 + 75_000)).toMatch(/● Recording: .*samplette.io.*1:15/);
  });
  it('escapes the title', () => expect(statusHtml({ armed: true, tabId: 5, tab: { label: XSS } }, 5, 'k', 0)).not.toContain('<img'));
  it('elapsed', () => expect([elapsed(0), elapsed(61_500), elapsed(-5)]).toEqual(['0:00', '1:01', '0:00']));
});

describe('lastCaptureHtml stale alert (F3b follow-up: no stale reds)', () => {
  const now = new Date(2026, 11, 22, 9, 0).getTime();
  const at = new Date(2026, 11, 21, 12, 5).getTime();
  const last = { capture_id: 'a', state: 'done', seconds: 3, peak: 0, at, alert: { code: 'SILENT_CAPTURE', message: 'silence' } };
  it('a current problem is red', () => expect(lastCaptureHtml(last, now)).toContain('class="bad"'));
  it('a past capture problem is grey history with its time: "12:05 yesterday: silent"', () => {
    const h = lastCaptureHtml({ ...last, alertStale: true }, now);
    expect(h).not.toContain('class="bad"');
    expect(h).toMatch(/class="row muted">12:05 PM yesterday: silent|class="row muted">12:05 yesterday: silent/);
  });
});

describe('historyHtml', () => {
  const now = new Date(2026, 11, 22, 9, 0).getTime();
  it('cleared alerts are grey, with time and reason, at most 3', () => {
    const at = new Date(2026, 11, 21, 12, 5).getTime();
    const h = historyHtml([{ code: 'CAPTURE_STREAM_ENDED', at, why: 'extension restarted' }, ...Array(5).fill({ code: 'X', at })], now);
    expect(h).toMatch(/muted small">Earlier problems, cleared:<div>12:05( PM)? yesterday: capture stopped <span class="small">\(extension restarted\)/);
    expect(h).not.toContain('class="bad"');
    expect(h.match(/<div>/g)).toHaveLength(3);
    expect(historyHtml([], now)).toBe('');
  });
});

describe('re-review should-fixes', () => {
  const tab = { label: '"Book Of Verse" (samplette.io)' };
  it('1: no input → "⚠ No sound reaching the recorder", never "● Recording"; Recording once audio flows', () => {
    const rec = { armed: true, tabId: 5, tab, inMark: { at: 0 } };
    const dead = statusHtml({ ...rec, input: { no_input: true, sound_s: 0 } }, 5, '⌃⇧S', 5000);
    expect(dead).toContain('⚠ No sound reaching the recorder');
    expect(dead).not.toContain('Recording');
    const never = statusHtml({ ...rec, input: { no_input: false, sound_s: 0 } }, 5, '⌃⇧S', 5000); // nothing heard yet
    expect(never).toContain('⚠ No sound reaching the recorder');
    const armedDead = statusHtml({ armed: true, tabId: 5, tab, input: { no_input: true, sound_s: 0 } }, 5, '⌃⇧S', 0);
    expect(armedDead).toContain('⚠ No sound reaching the recorder');
    const live = statusHtml({ ...rec, input: { no_input: false, sound_s: 4.2 } }, 5, '⌃⇧S', 5000);
    expect(live).toMatch(/● Recording: .*0:05/);
  });
  it('2: the bound shortcut is shown; none bound → link to set one, and no key anywhere', () => {
    expect(shortcutHtml('⌃⇧S')).toBe('<kbd>⌃⇧S</kbd>');
    expect(shortcutHtml(undefined)).toBe('…');
    const unbound = shortcutHtml('');
    expect(unbound).toMatch(/data-act="shortcuts".*No shortcut set: click here to set one/);
    for (const st of [{ armed: false }, { armed: true, tabId: 5, tab }, { armed: true, tabId: 5, tab, inMark: { at: 0 } }]) {
      const h = statusHtml(st, 5, '', 0);
      expect(h).toContain('No shortcut set: click here to set one');
      expect(h).not.toMatch(/⌃|⌥|⌘|Shift|press/);
    }
    expect(statusHtml({ armed: true, tabId: 5, tab }, 5, 'Ctrl+Shift+M', 0)).toContain('press <kbd>Ctrl+Shift+M</kbd> to mark');
  });
});
