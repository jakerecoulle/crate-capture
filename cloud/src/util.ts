// Shared helpers and constants for the relay (contracts/relay-v1.md).

export const CHUNK = 1024 * 1024; // plaintext chunk size
export const TAG = 16; // AES-GCM tag
export const MAX_CT_CHUNK = CHUNK + TAG;
/** 100 MB of audio per drop: at most 100 chunks, so at most 100 MiB + 100 tags of ciphertext. */
export const MAX_CHUNKS = 100;
export const MAX_DROP_BYTES = MAX_CHUNKS * MAX_CT_CHUNK;
/** Hardening (2027-01): audio waiting for one Mac, all drops together. */
export const MAX_PENDING_BYTES = 500 * 1024 * 1024; // 500 MiB pending per Mac
export const DROPS_PER_HOUR = 60;
export const REDELIVER_MS = 60_000;
export const KEEP_MS = 7 * 24 * 3600_000; // undelivered audio and status rows
export const PAIR_MS = 10 * 60_000;
export const PAIR_TRIES = 5;
export const MINUTE = 60_000;
export const HOUR = 3600_000;
export const DAY = 24 * HOUR;

// ---- Hardening limits (contracts/relay-v1.md "Hardening"). Free-plan friendly: plain counters in the DOs. ----
/** New Macs per client (salted, daily-rotated hash of CF-Connecting-IP). */
export const SIGNUPS_PER_CLIENT_HOUR = 5;
export const SIGNUPS_PER_CLIENT_DAY = 20;
/** New Macs per UTC day for the whole relay. */
export const SIGNUPS_PER_DAY = 500;
/** Pair-claim tries per client per 10 minutes (each code also allows PAIR_TRIES). */
export const CLAIMS_PER_CLIENT = 20;
export const CLAIM_WINDOW_MS = 10 * MINUTE;
/** Per Mac, per UTC day: drops started and ciphertext bytes declared. */
export const DROPS_PER_MAC_DAY = 200;
export const BYTES_PER_MAC_DAY = 2 * 1024 * 1024 * 1024;
/** A Mac whose device has not opened its socket for this long is deleted. */
export const IDLE_MS = 60 * DAY;

export type RelayMode = 'on' | 'paused' | 'off';
/** RELAY_MODE from wrangler.toml [vars]. Missing or empty = on; anything unknown = off (fail closed). */
export function relayMode(v: unknown): RelayMode {
  if (v === undefined || v === null) return 'on';
  const s = String(v).trim().toLowerCase();
  if (s === '' || s === 'on') return 'on';
  if (s === 'paused') return 'paused';
  return 'off';
}

/** UTC calendar day, e.g. 2027-01-05. */
export const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const dayStart = (ms: number) => Math.floor(ms / DAY) * DAY;
export const nextMidnight = (ms: number) => dayStart(ms) + DAY;
/** Whole seconds until `at`, at least 1. */
export const secsUntil = (at: number, now: number) => Math.max(1, Math.ceil((at - now) / 1000));
export const MAX_META = 4096; // X-Meta header, base64url
export const MAX_NAME = 64;

export const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export const ID_RE = /^[A-Za-z0-9_-]{22}$/; // 16 bytes base64url
export const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/; // 32 bytes base64url
export const CODE_RE = /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/;
export const UUID7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const B64URL_RE = /^[A-Za-z0-9_-]+$/;

export type Err = { ok: false; status: number; code: string; message: string; retry_after?: number };
export type Ok<T> = { ok: true; v: T };
export type Res<T> = Ok<T> | Err;

export const ok = <T>(v: T): Ok<T> => ({ ok: true, v });
export const err = (status: number, code: string, message: string, retry_after?: number): Err =>
  retry_after === undefined ? { ok: false, status, code, message } : { ok: false, status, code, message, retry_after };
export const E = {
  bad: (m = 'Bad request') => err(400, 'BAD_REQUEST', m),
  unauth: () => err(401, 'UNAUTHORIZED', 'Unauthorized'),
  notFound: (m = 'Not found') => err(404, 'NOT_FOUND', m),
  pairCode: () => err(404, 'PAIR_CODE', 'That code is wrong or expired'),
  conflict: (m = 'Conflict') => err(409, 'CONFLICT', m),
  tooLarge: () => err(413, 'TOO_LARGE', 'Too large: 100 MB per drop'),
  rate: (m = 'Too many requests', retryAfter?: number) => err(429, 'RATE_LIMITED', m, retryAfter),
  full: (retryAfter: number) => err(429, 'RELAY_FULL', 'The relay is full for this Mac: 500 MB waiting', retryAfter),
  daily: (m: string, retryAfter: number) => err(429, 'DAILY_LIMIT', m, retryAfter),
  paused: (mode: 'paused' | 'off') => err(503, 'RELAY_PAUSED',
    mode === 'off' ? 'The shared relay is off for now' : 'The shared relay is paused: no new uploads or sign-ups', 3600),
};

export function b64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(s: string): Uint8Array {
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}

/** Client-visible times are ISO 8601 UTC with ms (ruling 3); SQLite keeps epoch ms. */
export const iso = (ms: number) => new Date(ms).toISOString();

export const randomBytes = (n: number) => crypto.getRandomValues(new Uint8Array(n));
export const newId = () => b64url(randomBytes(16));
export const newToken = () => b64url(randomBytes(32));

export function newCode(): string {
  // 31 symbols: reject bytes >= 248 (8 * 31) so every symbol is equally likely.
  let out = '';
  while (out.length < 6) {
    for (const b of randomBytes(12)) {
      if (b < 248 && out.length < 6) out += CODE_ALPHABET[b % 31];
    }
  }
  return out;
}

/** SHA-256 of the token's UTF-8 string, hex. Only this is stored. */
export async function sha256hex(s: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  return Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Constant-time compare of two hex digests of equal length. */
export function sameHash(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  if (x.byteLength !== y.byteLength) return false;
  return crypto.subtle.timingSafeEqual(x, y);
}

export function bearer(req: Request): string | null {
  const h = req.headers.get('Authorization') ?? '';
  const m = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(h);
  return m ? m[1] : null;
}

/** Normalizes a typed pairing code: uppercase, no dash or spaces. */
export const normCode = (c: unknown) => (typeof c === 'string' ? c.toUpperCase().replace(/[-\s]/g, '') : '');

export function cleanName(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const s = v.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!s || s.length > MAX_NAME) return null;
  return s;
}
