// F10 (review B4): ordered delivery of timeline messages.
// Every message carries a monotonic `seq` (microseconds since the epoch, strictly increasing per page and
// increasing across reloads of the same tab). A retry keeps its original seq. The receiver keeps the last
// applied seq per tab and drops anything <= it, so a late retry can never overwrite a newer track.

import type { TimelineMessage } from './meta';

/** Strictly increasing seq source. `clock` returns ms (default performance.timeOrigin + performance.now()). */
export function seqSource(clock: () => number = () => performance.timeOrigin + performance.now()): () => number {
  let last = 0;
  return () => {
    last = Math.max(last + 1, Math.round(clock() * 1000));
    return last;
  };
}

/** Receiver rule: apply only messages newer than the last applied one. A message without seq (old sender) is applied. */
export function isNewer(lastApplied: number | null | undefined, seq: number | null | undefined): boolean {
  if (seq == null || lastApplied == null) return true;
  return seq > lastApplied;
}

export interface SenderOptions {
  transport(m: TimelineMessage): Promise<unknown>;
  /** Called with the error when the extension context is gone (orphaned script). */
  onOrphaned?(e: unknown): void;
  retryDelayMs?: number;
  wait?(ms: number): Promise<void>;
  seq?: () => number;
}

/**
 * Stamps a seq on each message and sends it, retrying once. A retry is skipped when a newer message has
 * already been delivered (the receiver would drop it anyway).
 */
export function makeSender(o: SenderOptions): (m: TimelineMessage) => Promise<void> {
  const nextSeq = o.seq ?? seqSource();
  const wait = o.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let delivered = 0;
  let orphaned = false;
  return async (m: TimelineMessage) => {
    if (orphaned) return;
    const msg: TimelineMessage = { ...m, seq: nextSeq() };
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0 && delivered > (msg.seq as number)) return;
      try {
        await o.transport(msg);
        delivered = Math.max(delivered, msg.seq as number);
        return;
      } catch (e) {
        if (/context invalidated/i.test(String(e))) {
          orphaned = true;
          o.onOrphaned?.(e);
          return;
        }
        if (attempt === 0) await wait(o.retryDelayMs ?? 200);
        else console.warn('[crate-capture] timeline message failed', String(e));
      }
    }
  };
}
