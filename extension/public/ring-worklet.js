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

if (typeof registerProcessor === 'function') {
  class RingProcessor extends AudioWorkletProcessor {
    constructor(options) {
      super();
      const seconds = options.processorOptions?.seconds ?? 180;
      this.ring = new Ring(Math.round(seconds * sampleRate), 2);
      this.emptyQuanta = 0;
      this.port.onmessage = (ev) => {
        const m = ev.data;
        if (m.type === 'mark') {
          this.port.postMessage({
            type: 'mark',
            id: m.id,
            frame: this.ring.total,
            oldest: this.ring.oldest,
            emptyQuanta: this.emptyQuanta,
            currentFrame,
          });
        } else if (m.type === 'read') {
          const r = this.ring.read(m.start, m.end);
          this.port.postMessage(
            { type: 'read', id: m.id, ...r, emptyQuanta: this.emptyQuanta },
            r.channels.map((b) => b.buffer),
          );
        }
      };
    }

    process(inputs) {
      const input = inputs[0];
      if (!input || input.length === 0) this.emptyQuanta++;
      this.ring.write(input || [], 128);
      return true;
    }
  }
  registerProcessor('ring', RingProcessor);
}
