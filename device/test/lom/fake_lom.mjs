// FakeLom: a small model of the Live Object Model that lom.js uses, plus a loader that
// runs lom.js the way Max does (a global script in a vm context with LiveAPI, Task, Dict,
// File, post and outlet). F8 can reuse it for its node tests (T15).
//
// It models the Live 12.4.16 behaviour that S2 observed (see docs/live-api-notes.md):
//   * a new audio clip gets auto warp markers (0 @ 0), (B @ len) at a guessed tempo (B beats over the file)
//   * warp_markers always also reports a TAIL pseudo-marker 1/32 beat after the last real marker,
//     spaced at Live's guessed tempo. It can't be removed and it follows the last marker
//     (Live 12.4.16 SELFTEST: 32.03125b@16.2661s after 32b@16.25s)
//   * remove_warp_marker is ignored while the clip REPORTS <= minMarkers (2) markers, tail included,
//     i.e. the last real marker can't be removed
//   * add_warp_marker on an occupied beat is ignored; out-of-order or out-of-range adds are ignored
//   * add_warp_marker accepts form B (one JSON string) in both engines; form A (object) only in v8
//   * sample_time is in seconds
//   * colors snap to a palette index
//   * M1: looping, loop_start/loop_end and start_marker/end_marker (beats). A set that would make
//     start >= end is ignored (order matters); a negative start_marker/loop_start is ignored (Live run
//     2026-12-22); `refuseRegion` ignores every region set
// It is NOT ground truth for Live. The in-Live SELFTEST is.
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const LOM_PATH = path.resolve(here, "../../src/live/lom.js");

// A small fake palette: [index, rgb]. Live snaps any RGB to the nearest entry. The spec colours
// snap to the indices measured in Live 12.4.16 (SELFTEST 2026-12-21): green 19, yellow 59, red 14.
export const PALETTE = [
  [0, 0xff94a6], [13, 0x00bfaf], [14, 0xff3636], [16, 0xffa529], [19, 0x3dc300],
  [20, 0x878787], [59, 0xffe600], [61, 0x539f31],
];
function snapWith(palette, rgb) {
  const c = (v) => [(v >> 16) & 255, (v >> 8) & 255, v & 255];
  const [r, g, b] = c(rgb);
  let best = palette[0], bd = Infinity;
  for (const p of palette) {
    const [r2, g2, b2] = c(p[1]);
    const d = (r - r2) ** 2 + (g - g2) ** 2 + (b - b2) ** 2;
    if (d < bd) { bd = d; best = p; }
  }
  return best;
}

const REGION_PAIRS = {
  looping: ["looping", true], loop_start: ["loop_end", true], loop_end: ["loop_start", false],
  start_marker: ["end_marker", true], end_marker: ["start_marker", false],
};

export class FakeLive {
  constructor({
    engine = "v8", files = {}, tempo = 120, slots = 8, minMarkers = 2,
    warpingDelayMs = 0, warpingNever = false, existingTracks = 2, autoBeats = 32,
    refuseRemove = false, palette = PALETTE, failAdds = 0, nameMaxLen = Infinity,
    refuseRegion = false, initialLooping = 1,
  } = {}) {
    Object.assign(this, { engine, files, tempo, slots, minMarkers, warpingDelayMs, warpingNever, autoBeats,
      refuseRemove, palette, failAdds, nameMaxLen, refuseRegion, initialLooping });
    this.nextId = 100;
    this.objs = new Map();
    this.tracks = [];
    this.calls = [];      // every mutation: {kind, name, args, id, role}
    this.time = 0;        // virtual ms
    this.timers = [];
    this.console = [];
    this.out = [];
    this.fsFiles = {};
    this.inObserver = false;
    this.selected = null;
    for (let i = 0; i < existingTracks; i++) this.newTrack(`${i + 1} Audio`);
  }

  _id(o) { const id = this.nextId++; o.id = id; this.objs.set(id, o); return id; }
  newTrack(name, { type = "audio", slots = this.slots } = {}) {
    const t = { kind: "track", type, name, color: 0, slots: [] };
    this._id(t);
    for (let s = 0; s < slots; s++) { const sl = { kind: "slot", clip: null, track: t }; this._id(sl); t.slots.push(sl); }
    this.tracks.push(t);
    return t;
  }
  putClip(track, slotIdx, p, extra = {}) {
    const f = this.files[p];
    if (!f) return null; // Live prints an error; the slot stays empty
    const len = f.lengthSec;
    const B = f.autoBeats ?? this.autoBeats;
    const spb = len / B;
    const clip = {
      kind: "clip", name: path.basename(p, path.extname(p)), color: 0x878787, color_index: 20,
      file_path: p, warping: 0, sample_rate: f.sampleRate ?? 44100, length: len, is_audio_clip: 1,
      guessSpb: spb,
      looping: this.initialLooping, loop_start: 0, loop_end: B, start_marker: 0, end_marker: B,
      markers: [
        { beat_time: 0, sample_time: 0 },
        { beat_time: B, sample_time: len },
      ],
      ...extra,
    };
    this._id(clip);
    track.slots[slotIdx].clip = clip;
    return clip;
  }
  putMidiClip(track, slotIdx) {
    const clip = { kind: "clip", name: "midi", is_audio_clip: 0, color: 0, color_index: 0 };
    this._id(clip);
    track.slots[slotIdx].clip = clip;
    return clip;
  }

  resolve(p) {
    const t = String(p).trim().split(/\s+/);
    if (t[0] === "id") return this.objs.get(Number(t[1])) ?? null;
    if (p === "live_set") return { kind: "song", id: 1 };
    if (p === "live_app") return { kind: "app", id: 2 };
    if (p === "live_set view detail_clip") return this.selected;
    if (t[0] !== "live_set" || t[1] !== "tracks") return null;
    const tr = this.tracks[Number(t[2])];
    if (!tr) return null;
    if (t.length === 3) return tr;
    const sl = tr.slots[Number(t[4])];
    if (!sl) return null;
    if (t.length === 5) return sl;
    if (t.length === 6 && t[5] === "clip") return sl.clip;
    return null;
  }

  // virtual clock
  schedule(fn, ms) { this.timers.push({ at: this.time + ms, fn, seq: this.seq = (this.seq ?? 0) + 1 }); }
  runAll(limit = 100000) {
    let n = 0;
    while (this.timers.length && n++ < limit) {
      this.timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
      const t = this.timers.shift();
      this.time = Math.max(this.time, t.at);
      t.fn();
    }
  }

  mutations() { return this.calls; }

  // what Live reports: the real markers plus the tail pseudo-marker
  static reported(clip) {
    const m = clip.markers;
    if (!m.length) return [];
    const last = m[m.length - 1];
    return m.concat([{ beat_time: last.beat_time + 0.03125, sample_time: last.sample_time + 0.03125 * clip.guessSpb }]);
  }

  liveAPIClass() {
    const fake = this;
    return class LiveAPI {
      constructor(a, b) {
        this.path = typeof a === "string" ? a : b;
        const o = fake.resolve(this.path);
        this.o = o;
        this.id = o ? o.id : 0;
      }
      getcount(what) {
        if (what === "tracks") return fake.tracks.length;
        if (what === "clip_slots") return this.o.slots.length;
        throw new Error("getcount " + what);
      }
      get(prop) {
        const o = this.o;
        if (!o) throw new Error("get on missing object " + this.path);
        if (o.kind === "song") {
          if (prop === "tracks") return fake.tracks.flatMap((t) => ["id", t.id]);
          if (prop === "tempo") return [fake.tempo];
        }
        if (o.kind === "slot" && prop === "has_clip") return [o.clip ? 1 : 0];
        if (o.kind === "clip" && prop === "warp_markers") {
          if (!o.is_audio_clip) throw new Error("warp_markers on a MIDI clip");
          return [JSON.stringify({ warp_markers: FakeLive.reported(o) })];
        }
        if (o.kind === "clip" && prop === "file_path" && !o.is_audio_clip) throw new Error("file_path on a MIDI clip");
        if (prop in o) return [o[prop]];
        throw new Error("get " + prop + " on " + o.kind);
      }
      set(prop, v) {
        const o = this.o;
        if (fake.inObserver) throw new Error("Changes cannot be triggered by notifications");
        fake.calls.push({ kind: "set", name: prop, args: [v], id: this.id, role: o?.kind });
        if (o.kind === "clip" && prop === "warping") {
          if (fake.warpingNever) return;
          if (fake.warpingDelayMs > 0) { fake.schedule(() => { o.warping = v; }, fake.warpingDelayMs); return; }
          o.warping = v; return;
        }
        if (prop === "color" && (o.kind === "clip" || o.kind === "track")) {
          const [idx, rgb] = snapWith(fake.palette, v); o.color = rgb; o.color_index = idx; return;
        }
        if ((o.kind === "clip" || o.kind === "track") && prop === "name") { o.name = String(v).slice(0, fake.nameMaxLen); return; }
        if (o.kind === "clip" && REGION_PAIRS[prop]) {
          if (fake.refuseRegion) return;
          if (prop === "looping") { o.looping = v ? 1 : 0; return; }
          const x = Number(v), [other, isLow] = REGION_PAIRS[prop];
          if (x < 0 && (prop === "start_marker" || prop === "loop_start")) return;   // Live 12 refuses a negative start (M1 Live run)
          if (isLow ? !(x < o[other]) : !(x > o[other])) return;   // Live keeps start < end
          o[prop] = x; return;
        }
        throw new Error("set " + prop + " on " + o.kind + " is not modelled");
      }
      call(fn, ...args) {
        const o = this.o;
        if (o?.kind === "app") {
          if (fn === "get_major_version") return [12];
          if (fn === "get_minor_version") return [4];
          if (fn === "get_bugfix_version") return [16];
        }
        if (fake.inObserver) throw new Error("Changes cannot be triggered by notifications");
        fake.calls.push({ kind: "call", name: fn, args, id: this.id, role: o?.kind });
        if (o.kind === "song" && fn === "create_audio_track") {
          if (args[0] !== -1) throw new Error("test expects index -1");
          fake.newTrack(`${fake.tracks.length + 1} Audio`); return;
        }
        if (o.kind === "slot" && fn === "create_audio_clip") { fake.putClip(o.track, o.track.slots.indexOf(o), args[0]); return; }
        if (o.kind === "clip" && fn === "remove_warp_marker") {
          if (fake.refuseRemove || FakeLive.reported(o).length <= fake.minMarkers) return;
          o.markers = o.markers.filter((m) => Math.abs(m.beat_time - Number(args[0])) > 1e-9);
          return;
        }
        if (o.kind === "clip" && fn === "add_warp_marker") {
          if (o.warping !== 1) return;
          if (fake.failAdds > 0) { fake.failAdds--; return; }
          let m = null;
          if (args.length === 1 && typeof args[0] === "string" && args[0].startsWith("{")) m = JSON.parse(args[0]);
          else if (args.length === 1 && typeof args[0] === "object" && fake.engine === "v8") m = args[0];
          if (!m) return;
          const b = Number(m.beat_time), s = Number(m.sample_time);
          if (!(s >= 0 && s <= o.length + 1)) return;
          if (o.markers.some((x) => Math.abs(x.beat_time - b) < 1e-9)) return;
          const lower = o.markers.filter((x) => x.beat_time < b).pop();
          const upper = o.markers.find((x) => x.beat_time > b);
          if ((lower && lower.sample_time >= s) || (upper && upper.sample_time <= s)) return;
          o.markers = o.markers.concat([{ beat_time: b, sample_time: s }]).sort((x, y) => x.beat_time - y.beat_time);
          return;
        }
        throw new Error(`call ${fn} on ${o?.kind} is not modelled`);
      }
    };
  }

  snapshot(exceptIds = []) {
    return JSON.stringify(this.tracks.filter((t) => !exceptIds.includes(t.id)).map((t) => ({
      id: t.id, name: t.name, color: t.color, type: t.type,
      slots: t.slots.map((s) => s.clip && Object.fromEntries(Object.entries(s.clip).filter(([k]) => k !== "track"))),
    })));
  }
}

// Load lom.js into a fresh vm context bound to `fake`. Returns { ctx, results, logs, send }.
export function loadLom(fake, { patcherPath = "/repo/device", src } = {}) {
  const code = src ?? fs.readFileSync(LOM_PATH, "utf8");
  const results = [];
  const logs = [];
  const fsFiles = fake.fsFiles;
  class Task {
    constructor(fn, self) { this.fn = fn; this.self = self; }
    schedule(ms) { fake.schedule(() => this.fn.call(this.self), ms || 0); }
  }
  class Dict {
    constructor() { this.obj = {}; }
    import_json(p) { this.obj = JSON.parse(fs.readFileSync(p, "utf8")); }
    stringify() { return JSON.stringify(this.obj); }
  }
  class File {
    constructor(p) { this.p = p; this.isopen = true; if (!fsFiles[p]) fsFiles[p] = []; this.eof = fsFiles[p].length; this.position = 0; }
    writeline(s) { fsFiles[this.p].push(s); }
    close() { this.isopen = false; }
  }
  const ctx = {
    jsarguments: ["lom.js", fake.engine],
    LiveAPI: fake.liveAPIClass(), Task, Dict, File,
    post: (s) => fake.console.push(String(s)),
    outlet: (_n, addr, v) => {
      if (addr === "/lom/result") results.push(JSON.parse(v));
      else if (addr === "/lom/log") logs.push(v);
      fake.out.push([addr, v]);
    },
    messagename: "",
    patcher: { filepath: patcherPath },
  };
  vm.createContext(ctx);
  vm.runInContext(code, ctx, { filename: "lom.js" });
  const send = (msg, ...args) => { ctx.messagename = msg; ctx[msg](...args); fake.runAll(); };
  return { ctx, results, logs, send };
}

export function fixtureFiles(manifest, dir) {
  const files = {};
  for (const f of manifest.fixtures) files[`${dir}/fixtures/${f.file}`] = { lengthSec: f.duration_s, sampleRate: f.sample_rate };
  return files;
}
