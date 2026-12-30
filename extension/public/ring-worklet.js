// AudioWorklet for v2 takes: a frame counter and input meter while armed, and a Take buffer from Record to
// Stop only (no always-on ring: review M4). Plain JS (served as-is from public/) so it can be loaded with
// audioWorklet.addModule. Take and InputMeter are exported for unit tests; registerProcessor only exists
// in the worklet scope.

/**
 * v2 take recorder (review M4): buffers from Record only, nothing while idle. Interleaved Int16 in 1-second
 * chunks, so a 5:00 stereo take at 48 kHz is 57.6 MB and the chunks transfer to the offscreen document
 * without a copy. Exported for unit tests.
 */
export class Take {
  /** @param {number} sampleRate  @param {number} maxFrames  @param {number} channels */
  constructor(sampleRate, maxFrames, channels = 2) {
    this.channels = channels;
    this.chunkFrames = Math.max(128, Math.round(sampleRate));
    this.maxFrames = maxFrames;
    /** @type {Int16Array[]} full chunks */
    this.chunks = [];
    this.cur = new Int16Array(this.chunkFrames * channels);
    this.pos = 0; // frames in cur
    this.frames = 0;
    this.peak = 0;
  }

  get full() {
    return this.frames >= this.maxFrames;
  }

  /** @param {Float32Array[]} chs  @param {number} n */
  write(chs, n) {
    const nch = this.channels;
    for (let i = 0; i < n && this.frames < this.maxFrames; i++) {
      for (let c = 0; c < nch; c++) {
        const src = chs.length ? chs[Math.min(c, chs.length - 1)] : null;
        let x = src ? src[i] : 0;
        const a = x < 0 ? -x : x;
        if (a > this.peak) this.peak = a;
        x = x > 1 ? 1 : x < -1 ? -1 : x;
        this.cur[this.pos * nch + c] = Math.round(x * 0x7fff);
      }
      this.pos++;
      this.frames++;
      if (this.pos === this.chunkFrames) {
        this.chunks.push(this.cur);
        this.cur = new Int16Array(this.chunkFrames * nch);
        this.pos = 0;
      }
    }
  }

  /** Every recorded frame as interleaved Int16 chunks (the last one trimmed). */
  finish() {
    const out = this.chunks.slice();
    if (this.pos) out.push(this.cur.slice(0, this.pos * this.channels));
    return { chunks: out, frames: this.frames, peak: this.peak };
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
    constructor() {
      super();
      this.total = 0;
      this.meter = new InputMeter();
      /** @type {Take | undefined} */
      this.take = undefined;
      this.port.onmessage = (ev) => {
        const m = ev.data;
        if (m.type === 'mark') {
          this.port.postMessage({ type: 'mark', id: m.id, frame: this.total, ...this.meter.snapshot() });
        } else if (m.type === 'level') {
          this.port.postMessage({ type: 'level', id: m.id, frame: this.total, peak: this.meter.takePeak(), recFrames: this.take?.frames ?? 0, ...this.meter.snapshot() });
        } else if (m.type === 'rec-start') {
          this.take = new Take(sampleRate, m.maxFrames, 2);
          this.port.postMessage({ type: 'rec-start', id: m.id, frame: this.total });
        } else if (m.type === 'rec-stop') {
          const t = this.take;
          this.take = undefined;
          const r = t ? t.finish() : { chunks: [], frames: 0, peak: 0 };
          this.port.postMessage({ type: 'rec-stop', id: m.id, frame: this.total, ...r }, r.chunks.map((c) => c.buffer));
        }
      };
    }

    process(inputs) {
      const input = inputs[0];
      this.meter.feed(input, 128);
      if (this.take) this.take.write(input || [], 128);
      this.total += 128;
      return true;
    }
  }
  registerProcessor('ring', RingProcessor);
}
