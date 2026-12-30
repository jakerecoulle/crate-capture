// Pairing helpers: the QR fragment `#c=<code>&k=<k_e2e>&m=<mac_name>` and typed codes.
// The fragment is read here and never sent anywhere (only `code` goes to POST /v1/pair/claim).
import { isValidKey } from './crypto';

export const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const CODE_RE = new RegExp(`^[${CODE_ALPHABET}]{6}$`);

/** "k7q-4mz", "K7Q 4MZ" → "K7Q4MZ"; null if it isn't a valid code. */
export function normalizeCode(input: string): string | null {
  const c = input.toUpperCase().replace(/[\s-]/g, '');
  return CODE_RE.test(c) ? c : null;
}

/** "K7Q4MZ" → "K7Q-4MZ" */
export const displayCode = (c: string): string => (c.length === 6 ? `${c.slice(0, 3)}-${c.slice(3)}` : c);

export interface PairFragment {
  code: string | null; // normalized, or null if missing/invalid
  k: string | null; // base64url 32-byte key, or null if missing/invalid
  macName: string | null;
}

/** Parse `location.hash` (with or without the leading '#'). */
export function parsePairFragment(hash: string): PairFragment {
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  const rawK = params.get('k');
  const m = params.get('m');
  return {
    code: normalizeCode(params.get('c') ?? ''),
    k: isValidKey(rawK) ? rawK : null,
    macName: m && m.trim() ? m.trim().slice(0, 64) : null,
  };
}

/** A sensible default phone name from the user agent. */
export function defaultPhoneName(ua: string): string {
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  const m = /Android[^;)]*;\s*([^;)]+?)(?:\s+Build\/[^;)]*)?\)/.exec(ua);
  if (m && m[1] && m[1] !== 'K' && !/^wv$/.test(m[1])) return m[1].trim().slice(0, 40);
  if (/Android/.test(ua)) return 'Android phone';
  return 'Phone';
}

// ---------- where pairing may happen (#165) ----------

export interface Env {
  ua: string;
  maxTouchPoints: number;
  navigatorStandalone: boolean | undefined; // iOS Safari only: true inside a Home Screen web app
  displayModeStandalone: boolean; // matchMedia('(display-mode: standalone)') (or fullscreen)
}

const iosUa = (ua: string, touch: number) => /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && touch > 1);

/** True inside an installed (Home Screen) app. */
export const isStandalone = (e: Env): boolean => e.navigatorStandalone === true || e.displayModeStandalone;

/**
 * iOS keeps a Home Screen web app's storage apart from Safari's, so a pairing claimed in Safari is
 * invisible to the installed app. On iOS, pair only inside the installed app (its own QR scanner);
 * in Safari show the install steps. Android and desktop Chrome share storage: claim from the link.
 */
export function pairMode(e: Env): 'claim' | 'install-first' {
  return iosUa(e.ua, e.maxTouchPoints) && !isStandalone(e) ? 'install-first' : 'claim';
}

export function currentEnv(): Env {
  const mm = (q: string) => typeof matchMedia === 'function' && matchMedia(q).matches;
  return {
    ua: navigator.userAgent,
    maxTouchPoints: navigator.maxTouchPoints ?? 0,
    navigatorStandalone: (navigator as Navigator & { standalone?: boolean }).standalone,
    displayModeStandalone: mm('(display-mode: standalone)') || mm('(display-mode: fullscreen)'),
  };
}

/** A scanned QR string → pair fragment, only if it is a pair link for this origin's /p. */
export function parseScanned(text: string, origin: string): PairFragment | null {
  let u: URL;
  try {
    u = new URL(text.trim());
  } catch {
    return null;
  }
  if (u.origin !== origin || u.pathname.replace(/\/+$/, '') !== '/p') return null;
  const f = parsePairFragment(u.hash);
  return f.code && f.k ? f : null;
}
