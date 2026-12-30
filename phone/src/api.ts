// Relay v1 HTTP client (contracts/relay-v1.md "HTTP API"). Same origin as the PWA.
import type { DropResult, ServerState } from './status';

export class ApiError extends Error {
  constructor(public status: number, public code: string, message?: string) {
    super(message || code);
  }
}

export type Fetch = typeof fetch;

export interface ClaimResponse { phone_id: string; phone_token: string; mac_id: string; mac_name?: string }
export interface HeaderResponse { state: ServerState; have: number[] }
export interface DropStatus { drop_id: string; state: ServerState; result?: DropResult; mac_online: boolean }

const CODE_BY_STATUS: Record<number, string> = {
  400: 'BAD_REQUEST', 401: 'UNAUTHORIZED', 404: 'NOT_FOUND', 409: 'CONFLICT', 413: 'TOO_LARGE', 429: 'RATE_LIMITED',
};

async function call<T>(f: Fetch, url: string, init: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await f(url, { ...init, cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' });
  } catch (e) {
    throw new ApiError(0, 'NETWORK', (e as Error).message);
  }
  if (res.status === 204) return undefined as T;
  let body: unknown = null;
  try {
    body = await res.json();
  } catch { /* non-JSON body */ }
  if (!res.ok) {
    const b = (body ?? {}) as { code?: string; message?: string };
    // 401 is always "unpaired", whatever code the body carries.
    const code = res.status === 401 ? 'UNAUTHORIZED' : b.code || CODE_BY_STATUS[res.status] || (res.status >= 500 ? 'SERVER' : 'HTTP_' + res.status);
    throw new ApiError(res.status, code, b.message);
  }
  return body as T;
}

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

export class RelayApi {
  constructor(private base = '', private f: Fetch = (...a) => fetch(...a)) {}

  claim(code: string, phone_name: string): Promise<ClaimResponse> {
    return call(this.f, `${this.base}/v1/pair/claim`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, phone_name }),
    });
  }

  putHeader(token: string, dropId: string, xMeta: string, n: number, cipherBytes: number): Promise<HeaderResponse> {
    return call(this.f, `${this.base}/v1/drops/${dropId}`, {
      method: 'PUT',
      headers: { ...auth(token), 'X-Meta': xMeta, 'X-Chunks': String(n), 'X-Bytes': String(cipherBytes) },
    });
  }

  putChunk(token: string, dropId: string, i: number, body: Uint8Array): Promise<{ have_count: number }> {
    return call(this.f, `${this.base}/v1/drops/${dropId}/chunks/${i}`, {
      method: 'PUT', headers: { ...auth(token), 'Content-Type': 'application/octet-stream' }, body: body as BodyInit,
    });
  }

  status(token: string, dropId: string): Promise<DropStatus> {
    return call(this.f, `${this.base}/v1/drops/${dropId}`, { method: 'GET', headers: auth(token) });
  }

  /** POST /v1/reports (no auth): a scrubbed problem report -> {report_id}. */
  report(body: Record<string, unknown>): Promise<{ report_id: string }> {
    return call(this.f, `${this.base}/v1/reports`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
  }

  retry(token: string, dropId: string): Promise<unknown> {
    return call(this.f, `${this.base}/v1/drops/${dropId}/retry`, { method: 'POST', headers: auth(token) });
  }
}
