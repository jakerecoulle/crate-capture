// AudioWorklet that keeps the last N seconds of tab audio in a Float32 ring buffer.
// Plain JS (served as-is from public/) so it can be loaded with audioWorklet.addModule.
// The Ring class is exported for unit tests; registerProcessor only exists in the worklet scope.

export class Ring {
  /** @param {number} capacity frames  @param {number} channels */
  constructor(capacity, channels) {
    this.capacity = capacity;
    this.channels = channels;
    this.data = Array.from({ length: channels }, () => new Float32Array(capacity));
    /** total frames ever written (monotonic absolute frame counter) */
    this.total = 0;
  }

  get oldest() {
    return Math.max(0, this.total - this.capacity);
  }

  /** @param {Float32Array[]} chs input channels (may be fewer than this.channels, or empty = silence) @param {number} n */
  write(chs, n) {
    const pos = this.total % this.capacity;
    const first = Math.min(n, this.capacity - pos);
    for (let c = 0; c < this.channels; c++) {
      const dst = this.data[c];
      const src = chs.length ? chs[Math.min(c, chs.length - 1)] : null;
      if (!src) {
        dst.fill(0, pos, pos + first);
        if (first < n) dst.fill(0, 0, n - first);
        continue;
      }
      dst.set(src.subarray(0, first), pos);
      if (first < n) dst.set(src.subarray(first, n), 0);
    }
    this.total += n;
  }

  /** Copy absolute frames [start, end), clamped to what the ring still holds. */
  read(start, end) {
    const s = Math.max(start, this.oldest);
    const e = Math.min(end, this.total);
    const n = Math.max(0, e - s);
    const out = [];
    for (let c = 0; c < this.channels; c++) {
      const buf = new Float32Array(n);
      const pos = s % this.capacity;
      const first = Math.min(n, this.capacity - pos);
      buf.set(this.data[c].subarray(pos, pos + first), 0);
      if (first < n) buf.set(this.data[c].subarray(0, n - first), first);
      out.push(buf);
    }
    return { start: s, end: e, channels: out };
  }
}

/**
 * F3b input meter: how long the input has been pure digital silence (or absent), measured in the worklet so
 * the capture can go red while armed, before any mark. Exported for unit tests.
 */
/** −60 dBFS: below this the tab counts as quiet (draft-pragmatist §4 "silent"). */
export const QUIET = 0.001;

export class InputMeter {
  constructor() {
    /** quanta with no input channels at all (inputs[0] empty: the source is disconnected or inactive) */
    this.emptyQuanta = 0;
    /** consecutive frames of exact zeros (or no input), up to now */
    this.silentFrames = 0;
    /** frames that carried any non-zero sample since arming */
    this.soundFrames = 0;
    /** channels seen on the last quantum */
    this.inputChannels = 0;
    /** v2: consecutive frames below QUIET (−60 dBFS), for the "Hearing nothing" hint */
    this.quietFrames = 0;
    /** v2: highest |sample| since the last takePeak() (level meter) */
    this.peak = 0;
  }

  /** v2 level meter: the peak since the last call, then reset. */
  takePeak() {
    const p = this.peak;
    this.peak = 0;
    return p;
  }

  /** @param {Float32Array[] | undefined} chs  @param {number} n */
  feed(chs, n) {
    this.inputChannels = chs ? chs.length : 0;
    if (!chs || chs.length === 0) {
      this.emptyQuanta++;
      this.silentFrames += n;
      this.quietFrames += n;
      return;
    }
    let loud = false;
    let max = 0;
    for (const c of chs) {
      for (let i = 0; i < n; i++) {
        const a = c[i] < 0 ? -c[i] : c[i];
        if (a !== 0) loud = true;
        if (a > max) max = a;
      }
    }
    if (max > this.peak) this.peak = max;
    if (max < QUIET) this.quietFrames += n;
    else this.quietFrames = 0;
    if (loud) {
      this.silentFrames = 0;
      this.soundFrames += n;
    } else this.silentFrames += n;
  }

  snapshot() {
    return { emptyQuanta: this.emptyQuanta, silentFrames: this.silentFrames, soundFrames: this.soundFrames, inputChannels: this.inputChannels, quietFrames: this.quietFrames };
  }
}

if (typeof registerProcessor === 'function') {
  class RingProcessor extends AudioWorkletProcessor {
    constructor(options) {
      super();
      const seconds = options.processorOptions?.seconds ?? 310;
      this.ring = new Ring(Math.round(seconds * sampleRate), 2);
      this.meter = new InputMeter();
      this.port.onmessage = (ev) => {
        const m = ev.data;
        if (m.type === 'mark') {
          this.port.postMessage({
            type: 'mark',
            id: m.id,
            frame: this.ring.total,
            oldest: this.ring.oldest,
            ...this.meter.snapshot(),
            currentFrame,
          });
        } else if (m.type === 'level') {
          this.port.postMessage({ type: 'level', id: m.id, frame: this.ring.total, peak: this.meter.takePeak(), ...this.meter.snapshot() });
        } else if (m.type === 'read') {
          const r = this.ring.read(m.start, m.end);
          this.port.postMessage(
            { type: 'read', id: m.id, ...r, ...this.meter.snapshot() },
            r.channels.map((b) => b.buffer),
          );
        }
      };
    }

    process(inputs) {
      const input = inputs[0];
      this.meter.feed(input, 128);
      this.ring.write(input || [], 128);
      return true;
    }
  }
  registerProcessor('ring', RingProcessor);
}
