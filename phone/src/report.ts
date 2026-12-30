// "Report a problem" on the phone (#183, contracts/relay-v1.md "Reports"). Phone-side state only: the app
// version, the browser, paired-Mac count and status, recent drops' outcomes and error codes, and this session's
// event log. Everything goes through scrub.mjs (titles and Mac names become hashes; tokens and keys never go).
import { scrubReport, scrubText, MAX_NOTE } from './scrub.mjs';
import type { DropRecord, MacRecord } from './db';

declare const __APP_VERSION__: string;
export const APP_VERSION = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.0.0';

const LOG_MAX = 100;
const events: string[] = [];
/** One line in this session's log (memory only). */
export function phoneLog(msg: string, now = new Date()) {
  events.push(`${now.toISOString()} ${msg}`);
  if (events.length > LOG_MAX) events.shift();
}
export const phoneEvents = () => [...events];

export interface PhoneState {
  macs: MacRecord[];
  drops: DropRecord[];
  online: Record<string, boolean | undefined>;
  ua: string;
  standalone: boolean;
  now?: Date;
  log?: string[];
}

const codeOf = (d: DropRecord) => d.error?.code ?? d.result?.code ?? (d.state === 'failed' || d.state === 'expired' ? d.state.toUpperCase() : undefined);
const msSince = (d: DropRecord) => {
  const t = Date.parse(d.created_at);
  return Number.isFinite(t) && Number.isFinite(d.updated_at) ? Math.max(0, d.updated_at - t) : null;
};

export function buildPhoneReport(s: PhoneState): Record<string, unknown> {
  const drops = s.drops.slice(0, 20);
  const raw = {
    source: 'phone',
    created_at: (s.now ?? new Date()).toISOString(),
    versions: { app: APP_VERSION },
    os: { user_agent: s.ua.slice(0, 300), standalone: s.standalone },
    note: '',
    errors: drops.filter(codeOf).map((d) => ({ code: codeOf(d), at: d.created_at, state: d.state, ms: msSince(d), title: d.title })),
    drops: drops.map((d) => ({ at: d.created_at, state: d.state, bytes: d.bytes, chunks: d.n, ms: msSince(d), title: d.title, code: codeOf(d) ?? null })),
    status: {
      macs: s.macs.length,
      unpaired: s.macs.filter((m) => m.unpaired).length,
      online: s.macs.filter((m) => s.online[m.mac_id]).length,
    },
    log_tail: s.log ?? phoneEvents(),
  };
  return scrubReport(raw, { titles: drops.map((d) => d.title), secrets: s.macs.flatMap((m) => [m.mac_name, m.phone_name]) });
}

export function withNote(report: Record<string, unknown>, note: string, s: Pick<PhoneState, 'macs' | 'drops'>) {
  const n = scrubText(String(note ?? '').slice(0, MAX_NOTE * 2), {
    titles: s.drops.map((d) => d.title), secrets: s.macs.flatMap((m) => [m.mac_name, m.phone_name]), max: MAX_NOTE,
  }).trim();
  return { ...report, note: n };
}

/** A failed send in plain words. */
export function reportErrorText(code: string): string {
  switch (code) {
    case 'REPORTS_OFF': return 'Reports are turned off on this relay. Nothing was sent.';
    case 'RATE_LIMITED': return 'Too many reports from this network today. Try again tomorrow.';
    case 'RELAY_PAUSED': return 'The shared relay is off for now. Try again later.';
    case 'NETWORK': return "Couldn't reach the relay. Check your connection and try again.";
    case 'REPORTS_FAILED': return "The relay couldn't file it. Try again in a few minutes.";
    default: return `That didn't work (${code}). Try again later.`;
  }
}
