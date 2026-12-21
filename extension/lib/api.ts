// Service HTTP client (spec §3.1). Pure functions over fetch; every call has a timeout so a hung
// service can never wedge the service worker (F9 plan D11).

export const DEFAULT_SERVICE = 'http://127.0.0.1:47823';
export const UPLOAD_TIMEOUT_MS = 4 * 60_000; // below Chrome's 5-min per-event limit
export const POLL_TIMEOUT_MS = 5_000;

export interface NeedsReview {
  red: number;
  yellow: number;
}

/** What the SW keeps from GET /v1/health + /v1/status. */
export interface ServiceStatus {
  ok: boolean; // last /status poll gave valid counts
  reachable: boolean; // last /health answered 2xx (the service is up, even if slow to count)
  failures: number; // consecutive polls with /health unreachable (network, timeout, non-2xx)
  statusFailures: number; // consecutive /status failures while /health answers (review N1)
  at: number; // time of the last poll
  okAt?: number; // time of the last good /status
  failingSince?: number; // first unreachable poll of the current run
  error?: string;
  needs_review?: NeedsReview; // last known good counts; kept through failed polls (review B2)
  calibrating?: boolean; // last known; undefined = never known
  warnings?: string[];
  pipeline?: string;
}

export interface PostResult {
  status: number | 'network';
  body?: unknown;
}

async function withTimeout<T>(ms: number, f: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(new Error(`timeout after ${ms} ms`)), ms);
  try {
    return await f(ac.signal);
  } finally {
    clearTimeout(t);
  }
}

/** Only http://127.0.0.1:<port> (plan D8, test-plan U54): the manifest's host_permissions cover 127.0.0.1 only,
 * so a localhost URL would fail every upload as CORS. */
export function validServiceBase(url: string): string | undefined {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return undefined;
  }
  if (u.protocol !== 'http:' || u.hostname !== '127.0.0.1') return undefined;
  if (u.pathname !== '/' || u.search || u.hash || u.username || u.password) return undefined;
  return `${u.protocol}//${u.host}`;
}

/** POST /v1/captures. Never throws: network errors and timeouts are `status: 'network'`. */
export async function postCapture(
  base: string,
  meta: unknown,
  wav: ArrayBuffer,
  timeoutMs = UPLOAD_TIMEOUT_MS,
  fetchImpl: typeof fetch = fetch,
): Promise<PostResult> {
  const form = new FormData();
  form.append('meta', JSON.stringify(meta));
  form.append('audio', new Blob([wav], { type: 'audio/wav' }), 'buffer.wav');
  try {
    return await withTimeout(timeoutMs, async (signal) => {
      const res = await fetchImpl(`${base}/v1/captures`, { method: 'POST', body: form, signal });
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        body = undefined;
      }
      return { status: res.status, body };
    });
  } catch (e) {
    return { status: 'network', body: String((e as Error)?.message ?? e) };
  }
}

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

/** Validates the part of status/1 the badge relies on. A body without valid counts is an error, never zero (R05). */
export function parseStatus(body: unknown): { needs_review: NeedsReview; warnings: string[]; pipeline?: string } {
  const b = body as Record<string, any> | null;
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw new Error('status: not a JSON object');
  const nr = b.needs_review;
  if (!nr || !isCount(nr.red) || !isCount(nr.yellow)) throw new Error('status: needs_review missing or invalid');
  const warnings = Array.isArray(b.warnings) ? b.warnings.filter((w: unknown) => typeof w === 'string') : [];
  return { needs_review: { red: nr.red, yellow: nr.yellow }, warnings, pipeline: typeof b.pipeline === 'string' ? b.pipeline : undefined };
}

async function getJson(url: string, timeoutMs: number, fetchImpl: typeof fetch): Promise<unknown> {
  return withTimeout(timeoutMs, async (signal) => {
    const res = await fetchImpl(url, { signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  });
}

/**
 * Poll /v1/health (reachability, calibrating) then /v1/status (counts). Leader ruling on review B2: a failed
 * or slow poll never drops what is known; the last good counts stay until a good poll replaces them.
 */
export async function pollService(
  base: string,
  prev: ServiceStatus | undefined,
  now = Date.now(),
  timeoutMs = POLL_TIMEOUT_MS,
  fetchImpl: typeof fetch = fetch,
): Promise<ServiceStatus> {
  const kept: ServiceStatus = {
    ok: false,
    reachable: false,
    failures: prev?.failures ?? 0,
    statusFailures: prev?.statusFailures ?? 0,
    at: now,
    okAt: prev?.okAt,
    needs_review: prev?.needs_review,
    calibrating: prev?.calibrating,
    warnings: prev?.warnings,
    pipeline: prev?.pipeline,
  };
  let health: Response;
  try {
    health = await withTimeout(timeoutMs, (signal) => fetchImpl(`${base}/v1/health`, { signal }));
    if (!health.ok) throw new Error(`/health HTTP ${health.status}`);
  } catch (e) {
    return {
      ...kept,
      failures: kept.failures + 1,
      failingSince: prev && !prev.reachable && prev.failingSince ? prev.failingSince : now,
      error: String((e as Error)?.message ?? e),
    };
  }
  let calibrating = kept.calibrating;
  try {
    const h = (await health.json()) as { calibrating?: unknown };
    if (typeof h?.calibrating === 'boolean') calibrating = h.calibrating;
  } catch {
    /* reachable, but not a crate-capture /health body: keep the last known value */
  }
  try {
    const st = parseStatus(await getJson(`${base}/v1/status`, timeoutMs, fetchImpl));
    return { ...kept, ok: true, reachable: true, failures: 0, statusFailures: 0, okAt: now, needs_review: st.needs_review, warnings: st.warnings, pipeline: st.pipeline, calibrating };
  } catch (e) {
    return {
      ...kept,
      reachable: true,
      failures: 0,
      statusFailures: kept.statusFailures + 1,
      calibrating,
      error: `/status: ${String((e as Error)?.message ?? e)}`,
    };
  }
}

export interface ReviewItem {
  capture_id: string;
  level?: string;
  name?: string;
  reasons: string[];
  created_at?: string;
}

/** GET /v1/captures?needs_review=true. Throws when the service does not answer (the popup says so). */
export async function listReviews(base: string, limit = 20, fetchImpl: typeof fetch = fetch): Promise<ReviewItem[]> {
  const body = (await getJson(`${base}/v1/captures?needs_review=true&limit=${limit}`, POLL_TIMEOUT_MS, fetchImpl)) as {
    captures?: any[];
  };
  if (!Array.isArray(body?.captures)) throw new Error('captures: invalid body');
  return body.captures.map((c) => {
    const r = c?.result ?? {};
    const d = r.display ?? {};
    const name = [d.track_name, d.clip_name].filter((x) => typeof x === 'string' && x).join(' · ') || undefined;
    const reasons: string[] = [
      ...(Array.isArray(r.system?.reasons) ? r.system.reasons : []),
      ...(Array.isArray(r.bpm?.reasons) ? r.bpm.reasons : []),
      ...(Array.isArray(r.key?.reasons) ? r.key.reasons : []),
      ...(Array.isArray(r.downbeat?.reasons) ? r.downbeat.reasons : []),
    ].filter((x) => typeof x === 'string');
    return {
      capture_id: String(c?.capture_id ?? ''),
      level: typeof c?.level === 'string' ? c.level : undefined,
      name: typeof name === 'string' ? name : undefined,
      reasons: [...new Set(reasons)],
      created_at: typeof c?.created_at === 'string' ? c.created_at : undefined,
    };
  });
}

/** Consecutive unreachable polls (30 s apart) before SERVICE_UNREACHABLE (leader ruling on review B2). */
export const POLL_UNREACHABLE_AFTER = 3;
/** Consecutive /status failures with /health fine before STATUS_UNAVAILABLE (leader ruling on review N1). */
export const STATUS_UNAVAILABLE_AFTER = 3;
