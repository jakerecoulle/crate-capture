// Pure mark logic: in/out toggling and region resolution in absolute ring frames.

export type MarkedWith = 'hotkey' | 'global_hotkey' | 'popup' | 'last30';

export const LAST_SECONDS = 30;

export interface InMark {
  frame: number; // absolute ring frame (ring.total at the mark)
  at: number; // wall clock ms
  via: MarkedWith;
}

export interface Region {
  /** absolute ring frames, [inFrame, outFrame) */
  inFrame: number;
  outFrame: number;
  markedWith: MarkedWith;
  /** the in mark fell out of the ring and was moved to the oldest held frame */
  clamped: boolean;
}

/**
 * Resolve the region for an out mark.
 * - With an in mark: [in, out), the start clamped to the oldest frame the ring still holds.
 * - With no in mark: the last 30 s before out (or whatever the ring holds), marked_with = last30.
 * Returns null for an empty region (out <= in).
 */
export function resolveRegion(
  inMark: InMark | undefined,
  outFrame: number,
  sampleRate: number,
  oldest: number,
  outVia: MarkedWith,
): Region | null {
  let start: number;
  let via: MarkedWith;
  if (inMark) {
    start = inMark.frame;
    via = outVia;
  } else {
    start = outFrame - Math.round(LAST_SECONDS * sampleRate);
    via = 'last30';
  }
  const clamped = start < oldest;
  start = Math.max(start, oldest);
  if (outFrame <= start) return null;
  // A last-30 that the ring could only partly fill is not "clamped" from the user's point of view.
  return { inFrame: start, outFrame, markedWith: via, clamped: inMark ? clamped : false };
}

/** Region in frames relative to the start of the uploaded buffer [bufferStart, …). */
export function toBufferFrames(region: Region, bufferStart: number): { in_frame: number; out_frame: number } {
  return { in_frame: region.inFrame - bufferStart, out_frame: region.outFrame - bufferStart };
}
