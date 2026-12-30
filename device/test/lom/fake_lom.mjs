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
    // v2 (arrangement inserts): Track.create_audio_clip(path, beats), transport, views
    autoWarp = true, arrangementApi = true, returnsClipId = true, playing = false, songTime = 0, startTime = 0,
    recordMode = 0, metronome = 1, sig = [4, 4], view = "Arranger", arrangerVisible = true, undoApi = false,
    loopingNever = false, clipCreateError = null, existingClips = 0, resolveFile = null,
  } = {}) {
    Object.assign(this, { engine, files, tempo, slots, minMarkers, warpingDelayMs, warpingNever, autoBeats,
      refuseRemove, palette, failAdds, nameMaxLen, refuseRegion, initialLooping,
      autoWarp, arrangementApi, returnsClipId, recordMode, metronome, sig, view, arrangerVisible, undoApi,
      loopingNever, clipCreateError, resolveFile });
    this.playing = playing; this.songTime0 = songTime; this.playT0 = 0; this.startTime = startTime;
    this.backToArranger = 0; this.selectedTrack = null; this.recordingTracks = new Set();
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
    for (let i = 0; i < existingClips && this.tracks.length; i++) {
      this.putArrangementClip(this.tracks[0], `/existing/clip${i}.wav`, i * 16, { lengthSec: 4 });
    }
  }

  // song position in beats; advances on the virtual clock while playing
  get songTime() { return this.playing ? this.songTime0 + ((this.time - this.playT0) / 60000) * this.tempo : this.songTime0; }
  set songTime(v) { this.songTime0 = v; this.playT0 = this.time; }
  startPlaying() { if (!this.playing) { this.songTime0 = this.startTime; this.playT0 = this.time; this.playing = true; } }
  stopPlaying() { if (this.playing) { this.playing = false; this.songTime0 = this.startTime; } }
  putArrangementClip(track, p, beats, fileOverride) {
    const f = fileOverride ?? this.files[p] ?? this.resolveFile?.(p);
    if (!f) return null;
    const B = f.autoBeats ?? this.autoBeats;
    const lenBeats = this.autoWarp ? B : (f.lengthSec / 60) * this.tempo;
    const clip = {
      kind: "clip", name: path.basename(p, path.extname(p)), color: 0x878787, color_index: 20, file_path: p,
      warping: this.autoWarp ? 1 : 0, looping: this.initialLooping, start_time: beats, end_time: beats + lenBeats,
      length: lenBeats, is_audio_clip: 1, sample_rate: f.sampleRate ?? 44100, guessSpb: f.lengthSec / B, markers: [],
      loop_start: 0, loop_end: lenBeats, start_marker: 0, end_marker: lenBeats, track,
    };
    this._id(clip);
    track.arr.push(clip);
    track.arr.sort((a, b) => a.start_time - b.start_time);
    return clip;
  }

  _id(o) { const id = this.nextId++; o.id = id; this.objs.set(id, o); return id; }
  newTrack(name, { type = "audio", slots = this.slots } = {}) {
    const t = { kind: "track", type, name, color: 0, slots: [], arr: [], mute: 0, arm: 0 };
    this._id(t);
    t.volume = { kind: "param", name: "Track Volume", value: 0.85, min: 0, max: 1 };
    this._id(t.volume);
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
    if (p === "live_set view") return { kind: "songview", id: 3 };
    if (p === "live_set view selected_track") return this.selectedTrack;
    if (p === "live_app view") return { kind: "appview", id: 4 };
    if (t[0] !== "live_set" || t[1] !== "tracks") return null;
    const tr = this.tracks[Number(t[2])];
    if (!tr) return null;
    if (t.length === 3) return tr;
    if (t.length === 5 && t[3] === "mixer_device" && t[4] === "volume") return tr.volume;
    if (t[3] === "arrangement_clips") return tr.arr[Number(t[4])] ?? null;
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
      get info() {
        const o = this.o; if (!o) return "No object";
        const fns = { song: ["create_audio_track", "start_playing", "stop_playing"].concat(fake.undoApi ? ["begin_undo_step", "end_undo_step"] : []),
          track: fake.arrangementApi ? ["create_audio_clip"] : [], slot: ["create_audio_clip", "fire", "stop"] }[o.kind] ?? [];
        return `id ${o.id}\ntype ${o.kind}\n` + fns.map((f) => `function ${f}`).join("\n") + "\ndone";
      }
      getcount(what) {
        if (what === "tracks") return fake.tracks.length;
        if (what === "clip_slots") return this.o.slots.length;
        if (what === "arrangement_clips") return this.o.arr.length;
        throw new Error("getcount " + what);
      }
      get(prop) {
        const o = this.o;
        if (!o) throw new Error("get on missing object " + this.path);
        if (o.kind === "song") {
          if (prop === "tracks") return fake.tracks.flatMap((t) => ["id", t.id]);
          if (prop === "tempo") return [fake.tempo];
          if (prop === "is_playing") return [fake.playing ? 1 : 0];
          if (prop === "current_song_time") return [fake.songTime];
          if (prop === "start_time") return [fake.startTime];
          if (prop === "record_mode") return [fake.recordMode];
          if (prop === "metronome") return [fake.metronome];
          if (prop === "back_to_arranger") return [fake.backToArranger];
          if (prop === "signature_numerator") return [fake.sig[0]];
          if (prop === "signature_denominator") return [fake.sig[1]];
        }
        if (o.kind === "songview" && prop === "selected_track") return fake.selectedTrack ? ["id", fake.selectedTrack.id] : ["id", 0];
        if (o.kind === "appview" && prop === "focused_document_view") return [fake.view];
        if (o.kind === "track" && prop === "arrangement_clips") {
          if (o.type === "group") throw new Error("group tracks have no arrangement_clips");   // modelled; lom.js copes
          return o.arr.flatMap((c) => ["id", c.id]);
        }
        if (o.kind === "track" && prop === "can_be_armed") return [o.type === "audio" || o.type === "midi" ? 1 : 0];
        if (o.kind === "track" && prop === "has_audio_input") return [o.type === "audio" ? 1 : 0];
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
        if (o.kind === "song") {
          if (prop === "current_song_time") { fake.songTime = Number(v); return; }
          if (prop === "metronome") { fake.metronome = Number(v); return; }
          if (prop === "back_to_arranger") { fake.backToArranger = Number(v) ? 1 : 0; return; }
          if (prop === "record_mode") { fake.recordMode = Number(v); return; }
          throw new Error("set " + prop + " on song is not modelled");
        }
        if (o.kind === "param" && prop === "value") { o.value = Math.max(o.min, Math.min(o.max, Number(v))); return; }
        if (o.kind === "track" && (prop === "mute" || prop === "arm")) { o[prop] = Number(v) ? 1 : 0; return; }
        if (o.kind === "clip" && prop === "looping" && fake.loopingNever) return;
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
        if (o?.kind === "appview") {
          if (fn === "is_view_visible") return [args[0] === "Arranger" ? (fake.arrangerVisible ? 1 : 0) : (fake.arrangerVisible ? 0 : 1)];
          if (fn === "show_view") { fake.view = args[0]; fake.arrangerVisible = args[0] === "Arranger"; return; }
        }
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
        if (o.kind === "song" && fn === "start_playing") { fake.startPlaying(); return; }
        if (o.kind === "song" && fn === "stop_playing") { fake.stopPlaying(); return; }
        if (o.kind === "song" && (fn === "begin_undo_step" || fn === "end_undo_step")) {
          if (!fake.undoApi) throw new Error("no " + fn); return;
        }
        if (o.kind === "track" && fn === "create_audio_clip") {
          if (!fake.arrangementApi) throw new Error("Track has no create_audio_clip");
          if (fake.clipCreateError) throw new Error(fake.clipCreateError);
          if (fake.recordingTracks.has(o.id)) throw new Error("track is being recorded into");
          if (o.type !== "audio") throw new Error("not an audio track");
          const pos = Number(args[1]);
          if (!(pos >= 0 && pos <= 1576800)) throw new Error("position out of range");
          const c = fake.putArrangementClip(o, args[0], pos);
          if (!c) return ["id", 0];
          if (fake.playing && fake.view === "Session") fake.backToArranger = 1;   // unverified; spike S1 checks it
          return fake.returnsClipId ? ["id", c.id] : ["id", 0];
        }
        if (o.kind === "slot" && (fn === "fire" || fn === "stop")) { if (fn === "fire" && fake.playing) fake.backToArranger = 1; return; }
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
      mute: t.mute, arm: t.arm, volume: t.volume.value,
      slots: t.slots.map((s) => s.clip && Object.fromEntries(Object.entries(s.clip).filter(([k]) => k !== "track"))),
      arr: t.arr.map((c) => Object.fromEntries(Object.entries(c).filter(([k]) => k !== "track"))),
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
