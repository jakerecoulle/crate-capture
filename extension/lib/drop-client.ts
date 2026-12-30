// HTTP client for the device (contracts/drop-v2.md = draft-pragmatist §1, plus the leader's 2026-12-29
// additions: live.song_beats, X-Drop-At, GET 202 {state: placing|waiting_for_recording}, 200 state:"duplicate").
// Pure: fetch and sleep are injected, so tests/unit/drop-client.test.ts drives every path.

import type { DropError, DropResult } from './drops';

export const DEFAULT_DEVICE = 'http://127.0.0.1:47823';
export const API_VERSION = 2;
export const POST_TIMEOUT_MS = 20_000;
export const STATUS_TIMEOUT_MS = 1500;
export const POLL_MS = 1000;
/** after the POST timed out: how long to poll GET before giving up as TIMEOUT (waiting_for_recording excepted) */
export const POLL_MAX_MS = 60_000;
/** waiting_for_recording can last a whole take; poll at most this long */
export const WAIT_REC_MAX_MS = 30 * 60_000;

export interface LiveStatus {
  api: number;
  device_version?: string;
  live?: { tempo?: number; sig?: [number, number]; playing?: boolean; playhead_bar?: number; song_beats?: number };
  busy?: boolean;
  phone?: unknown;
  /** #193: a newer release, checked by the device once a day; null when up to date or the check is off */
  update?: { latest: string; url: string } | null;
}

export type StatusResult = { ok: true; status: LiveStatus } | { ok: false; code: 'OFFLINE' | 'API_MISMATCH' | 'FORBIDDEN'; error: string; status?: LiveStatus };

export type Progress = 'sending' | 'placing' | 'waiting_for_recording';

export type SendOutcome =
  | { kind: 'placed'; result: DropResult }
  /** in Live, but with a loud note (WARP_STUCK, DUPLICATE) */
  | { kind: 'landed'; result?: DropResult; error: DropError }
  /** connection refused: Live closed or device not loaded */
  | { kind: 'offline'; error: DropError }
  | { kind: 'error'; error: DropError; status?: number };

export interface SendOpts {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  timeoutMs?: number;
  pollMs?: number;
  pollMaxMs?: number;
  onProgress?: (p: Progress) => void;
}

export interface DropHead {
  id: string;
  name: string;
  at_beats?: number;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function validDeviceBase(url: string): string | undefined {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' || u.hostname !== '127.0.0.1' || !u.port || u.pathname !== '/' || u.search) return undefined;
    return `http://127.0.0.1:${u.port}`;
  } catch {
    return undefined;
  }
}

/** The §1 headers. X-Drop-At only when Live was playing at Record (D4). */
export function dropHeaders(d: DropHead): Record<string, string> {
  const h: Record<string, string> = {
    'content-type': 'audio/wav',
    'X-Drop-Id': d.id,
    'X-Drop-Name': encodeURIComponent(d.name),
    'X-Drop-Source': 'chrome',
  };
  if (d.at_beats !== undefined && Number.isFinite(d.at_beats)) h['X-Drop-At'] = String(Math.max(0, d.at_beats));
  return h;
}

async function withTimeout(f: typeof fetch, url: string, init: RequestInit, ms: number): Promise<Response> {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(new DOMException('timeout', 'TimeoutError')), ms);
  try {
    return await f(url, { ...init, signal: ac.signal });
  } finally {
    clearTimeout(t);
  }
}

const isAbort = (e: unknown) => {
  const n = (e as { name?: string })?.name;
  return n === 'AbortError' || n === 'TimeoutError';
};

export async function getStatus(base: string, f: typeof fetch = fetch, ms = STATUS_TIMEOUT_MS): Promise<StatusResult> {
  try {
    const r = await withTimeout(f, `${base}/v2/status`, { cache: 'no-store' }, ms);
    if (!r.ok) {
      // A server that answers but has no /v2 is an older device (api 1).
      // 403: the device is running but refused this browser (Host/Origin/allow-list): not "open Live" (M5).
      return { ok: false, code: r.status === 404 ? 'API_MISMATCH' : r.status === 403 ? 'FORBIDDEN' : 'OFFLINE', error: `HTTP ${r.status}` };
    }
    const s = (await r.json()) as LiveStatus;
    if (s?.api !== API_VERSION) return { ok: false, code: 'API_MISMATCH', error: `device api ${s?.api}`, status: s };
    return { ok: true, status: s };
  } catch (e) {
    return { ok: false, code: 'OFFLINE', error: String((e as Error)?.message ?? e) };
  }
}

async function bodyOf(r: Response): Promise<any> {
  try {
    return await r.json();
  } catch {
    return undefined;
  }
}

/** Map one response (POST or GET) to an outcome; undefined = not final yet (GET 202 / 404). */
function interpret(status: number, body: any, onProgress?: (p: Progress) => void): SendOutcome | 'unknown' | undefined {
  if (status === 200) {
    if (body?.state === 'duplicate')
      return { kind: 'landed', result: body, error: { code: 'DUPLICATE', message: 'already in the set', track_number: body.track_number } };
    if (body?.code === 'WARP_STUCK') return { kind: 'landed', result: body, error: { code: 'WARP_STUCK', message: body.message ?? '' } };
    return { kind: 'placed', result: body as DropResult };
  }
  if (status === 202) {
    if (body?.state === 'placing' || body?.state === 'waiting_for_recording') onProgress?.(body.state);
    return undefined;
  }
  if (status === 404) return 'unknown';
  const error: DropError = {
    code: typeof body?.code === 'string' ? body.code : `HTTP_${status}`,
    message: typeof body?.message === 'string' ? body.message : `HTTP ${status}`,
    fix: typeof body?.fix === 'string' ? body.fix : undefined,
  };
  // m1: WARP_STUCK's body also says where the clip is (track_number, track_name, bar).
  if (error.code === 'WARP_STUCK') return { kind: 'landed', result: body?.track_number !== undefined ? (body as DropResult) : undefined, error };
  return { kind: 'error', error, status };
}

/**
 * POST the take (synchronous: returns once placed). While it runs, GET /v2/drops/{id} tells us when the
 * device moved to "placing". After a 20 s client timeout, poll GET; a 404 there means the device never got
 * it, so POST once more (X-Drop-Id makes a retry safe).
 */
export async function sendDrop(base: string, d: DropHead, wav: Blob | ArrayBuffer, o: SendOpts = {}): Promise<SendOutcome> {
  const f = o.fetch ?? fetch;
  const sleep = o.sleep ?? realSleep;
  const now = o.now ?? Date.now;
  const timeoutMs = o.timeoutMs ?? POST_TIMEOUT_MS;
  const pollMs = o.pollMs ?? POLL_MS;
  const pollMaxMs = o.pollMaxMs ?? POLL_MAX_MS;
  const url = `${base}/v2/drops/${encodeURIComponent(d.id)}`;
  let last: Progress = 'sending';
  const current = (): Progress => last; // read through a function: `last` changes in callbacks
  const progress = (p: Progress) => {
    if (p !== last) {
      last = p;
      o.onProgress?.(p);
    }
  };
  o.onProgress?.('sending');

  for (let attempt = 0; attempt < 2; attempt++) {
    let settled = false;
    // Progress watcher during the POST (best effort; errors ignored).
    const watcher = (async () => {
      while (!settled) {
        await sleep(Math.max(100, Math.round(pollMs / 3)));
        if (settled) break;
        try {
          const r = await withTimeout(f, url, { cache: 'no-store' }, STATUS_TIMEOUT_MS);
          if (!settled && r.status === 202) interpret(202, await bodyOf(r), progress);
        } catch {
          /* the POST result decides */
        }
      }
    })();
    let timedOut = false;
    try {
      const r = await withTimeout(f, `${base}/v2/drops`, { method: 'POST', headers: dropHeaders(d), body: wav }, timeoutMs);
      settled = true;
      const body = await bodyOf(r);
      const bodyOfOnce = Promise.resolve(body);
      const out = interpret(r.status, body, progress);
      if (out && out !== 'unknown') return out;
      if (out === 'unknown') {
        const b = await bodyOfOnce;
        return { kind: 'error', error: { code: typeof b?.code === 'string' ? b.code : 'NOT_FOUND', message: b?.message ?? 'not found', fix: b?.fix }, status: 404 };
      }
      timedOut = true; // a 202 to the POST itself: treat like a timeout and poll
    } catch (e) {
      settled = true;
      if (!isAbort(e)) return { kind: 'offline', error: { code: 'OFFLINE', message: String((e as Error)?.message ?? e) } };
      timedOut = true;
    } finally {
      settled = true;
      await watcher;
    }
    if (!timedOut) break;
    // Poll GET until final.
    const t0 = now();
    let waitingSince: number | undefined;
    let unknown = false;
    for (;;) {
      const waiting = current() === 'waiting_for_recording';
      if (waiting) waitingSince ??= now();
      else waitingSince = undefined;
      if (!waiting && now() - t0 > pollMaxMs) return { kind: 'error', error: { code: 'TIMEOUT', message: `no answer in ${Math.round((timeoutMs + pollMaxMs) / 1000)} s` } };
      if (waiting && now() - (waitingSince ?? t0) > WAIT_REC_MAX_MS) return { kind: 'error', error: { code: 'TIMEOUT', message: 'Live kept recording' } };
      await sleep(pollMs);
      let r: Response;
      try {
        r = await withTimeout(f, url, { cache: 'no-store' }, STATUS_TIMEOUT_MS * 2);
      } catch (e) {
        if (isAbort(e)) continue;
        return { kind: 'offline', error: { code: 'OFFLINE', message: String((e as Error)?.message ?? e) } };
      }
      const out = interpret(r.status, await bodyOf(r), progress);
      if (out === 'unknown') {
        unknown = true;
        break;
      }
      if (out) return out;
    }
    if (!unknown) break;
    progress('sending');
  }
  return { kind: 'error', error: { code: 'TIMEOUT', message: 'the device lost the drop twice' } };
}
