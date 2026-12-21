// Request/response client for the ring worklet's MessagePort. Every query has a timeout and
// close() rejects whatever is still pending, so a dead or stalled worklet can never leave a caller
// (or the serial mark queue behind it) waiting forever. Unit-tested in tests/unit/ring-client.test.ts.

export const RING_QUERY_TIMEOUT_MS = 1000;
/** Reading the whole 180 s ring copies ~65 MB in the audio thread: allow more time than a mark. */
export const RING_READ_TIMEOUT_MS = 5000;

export class RingTimeoutError extends Error {
  readonly code = 'CAPTURE_STALLED';
  constructor(type: string, ms: number) {
    super(`ring worklet did not answer "${type}" within ${ms} ms`);
    this.name = 'RingTimeoutError';
  }
}

export class RingClosedError extends Error {
  readonly code = 'CAPTURE_STOPPED';
  constructor(reason: string) {
    super(`ring closed: ${reason}`);
    this.name = 'RingClosedError';
  }
}

export interface PortLike {
  postMessage(msg: unknown, transfer?: Transferable[]): void;
}

export interface RingClient {
  query<T = any>(msg: { type: string } & Record<string, unknown>, timeoutMs?: number): Promise<T>;
  /** Feed every message the port receives. */
  onMessage(data: { id?: number } & Record<string, unknown>): void;
  /** Reject every pending query and refuse new ones. */
  close(reason?: string): void;
  readonly pendingCount: number;
}

export function createRingClient(port: PortLike): RingClient {
  let seq = 0;
  let closed: string | undefined;
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  return {
    query<T>(msg: { type: string } & Record<string, unknown>, timeoutMs = RING_QUERY_TIMEOUT_MS): Promise<T> {
      if (closed !== undefined) return Promise.reject(new RingClosedError(closed));
      const id = ++seq;
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new RingTimeoutError(msg.type, timeoutMs));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        try {
          port.postMessage({ ...msg, id });
        } catch (e) {
          clearTimeout(timer);
          pending.delete(id);
          reject(e as Error);
        }
      });
    },
    onMessage(data) {
      const p = data?.id !== undefined ? pending.get(data.id) : undefined;
      if (!p) return; // late answer after a timeout: ignored
      clearTimeout(p.timer);
      pending.delete(data.id!);
      p.resolve(data);
    },
    close(reason = 'stopped') {
      closed = reason;
      for (const p of pending.values()) {
        clearTimeout(p.timer);
        p.reject(new RingClosedError(reason));
      }
      pending.clear();
    },
    get pendingCount() {
      return pending.size;
    },
  };
}
