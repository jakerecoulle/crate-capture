// How a Record / Stop was triggered, and the in mark type the capture guard works on (v2).

export type MarkedWith = 'hotkey' | 'global_hotkey' | 'popup';

export interface InMark {
  frame: number; // absolute worklet frame at the mark
  at: number; // wall clock ms
  via: MarkedWith;
}
