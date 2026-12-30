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

/**
 * The typed-code box also accepts a pasted pair link. A bare code has no key, so it can't pair
 * (the server would burn the single-use code and we could not encrypt): the UI says "scan the QR".
 */
export function parseTypedPairing(input: string): PairFragment {
  const s = input.trim();
  const hashAt = s.indexOf('#');
  if (hashAt >= 0) return parsePairFragment(s.slice(hashAt));
  return { code: normalizeCode(s), k: null, macName: null };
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
