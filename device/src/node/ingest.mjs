// ingest(drop): the one path into Live (B2/B3; relay.md §7 seam 1). Source-agnostic: the HTTP server calls it
// for Chrome today; a phone relay calls it the same way later.
//
//   drop = {drop_id, source:"chrome"|"phone"|"mac", title, created_at (ms), file (abs path of the received bytes),
//           pos_policy:"record_start"|"insert_marker", at_beats?, confirmed?}
//   ingest(drop) -> Promise<{http, body, status, track, bar, code?}>
//     body is the contract body (contracts/drop-v2.md): placed / duplicate / {id, code, message, fix}
//
// Steps: read (afconvert if not WAV) -> 5:00 cap -> trim (SILENT) -> atomic write drops/YYYY-MM/<id>/<name>.wav
//        -> FIFO (one insert at a time, >= 250 ms apart) -> position rule D4 -> lom.js -> stored result.
// Idempotent by drop_id: a finished id returns the stored body; an id in flight shares the same promise.
// The set is the ledger: find_arrangement_clip_by_path turns a redelivery into "duplicate".
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { trimSilence } from "./trim.mjs";
import { convertToWav, isWav } from "./convert.mjs";
import { errorBody, FINAL_ERRORS } from "./errors.mjs";
import { WavError } from "./wavio.mjs";

export const MAX_SECONDS = 300;        // D6: 5:00 (a little slack for encoder rounding)
const MAX_SLACK_S = 0.5;
export const STALE_MS = 10 * 60 * 1000; // D5

export function friendlyName(title) {
  let s = String(title ?? "").normalize("NFC");
  s = s.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/[\/\\:*?"<>|]/g, "-").replace(/\s+/g, " ").trim();
  s = s.replace(/^[.\s-]+/, "").replace(/[.\s]+$/, "");
  // #208: a window or tab showing an audio file ("tone.wav") would become "tone.wav.wav"
  s = s.replace(/\.(wav|wave|aiff?|mp3|m4a|aac|flac|ogg|opus|caf)$/i, "").replace(/[.\s]+$/, "");
  const cps = Array.from(s);
  if (cps.length > 100) s = cps.slice(0, 100).join("").trim();
  while (Buffer.byteLength(s + ".wav") > 240) s = Array.from(s).slice(0, -1).join("");
  return s || "Capture";
}

export function barOf(beats, sig) {
  const [n, d] = Array.isArray(sig) && sig[0] > 0 && sig[1] > 0 ? sig : [4, 4];
  return Math.floor(beats / ((4 * n) / d) + 1e-9) + 1;
}

const ID_RE = /^[0-9A-Za-z][0-9A-Za-z-]{7,63}$/;

// The month folder comes from the uuidv7 timestamp, so every retry of one drop gets the same path, even across a
// month boundary (review minor 2). Other ids go to "other".
export function monthOf(id) {
  const hex = String(id).replace(/-/g, "");
  if (!/^[0-9a-fA-F]{32}$/.test(hex) || hex[12] !== "7") return "other";
  const d = new Date(parseInt(hex.slice(0, 12), 16));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createIngest({
  root, lom, log = () => {}, now = () => Date.now(), gapMs = 250, execTimeoutMs = 10000,
  recordPollMs = 1000, recordMaxMs = 60 * 60 * 1000, staleMs = STALE_MS, convert = convertToWav, onState = () => {},
}) {
  const dropsDir = path.join(root, "drops");
  const indexPath = path.join(dropsDir, "index.json");
  const done = new Map();       // id -> {http, body} (final)
  const lastError = new Map();  // id -> {http, body} (retryable; GET shows it)
  const inflight = new Map();   // id -> {promise, state}
  const waiting = new Map();    // id -> drop (stale, waits for "Drop in")
  const flagged = new Map();    // id -> {track_id, orig_name, orig_color}: our "? capture failed" track to reuse
  let queue = Promise.resolve();
  let attempt = 0;

  try {
    const j = JSON.parse(fsSync.readFileSync(indexPath, "utf8"));
    for (const [k, v] of Object.entries(j)) done.set(k, v);
  } catch { /* no index yet */ }

  async function persist() {
    await fs.mkdir(dropsDir, { recursive: true });
    const tmp = indexPath + ".tmp";
    await fs.writeFile(tmp, JSON.stringify(Object.fromEntries(done), null, 1));
    await fs.rename(tmp, indexPath);
  }
  function setState(id, state, extra = {}) {
    const f = inflight.get(id);
    if (f) f.state = state;
    onState({ id, state, ...extra });
  }
  const shape = (r) => ({ ...r, status: r.body.state ?? "error", track: r.body.track_number ?? null, bar: r.body.bar ?? null, code: r.body.code });

  async function finishWith(id, r) {
    if (r.body.state || FINAL_ERRORS.has(r.body.code)) {
      done.set(id, r); lastError.delete(id);
      try { await persist(); } catch (e) { log("ERROR", `index write failed: ${e.message}`); }
    } else lastError.set(id, r);
    return r;
  }

  async function readAudio(drop, dir, name) {
    let buf = await fs.readFile(drop.file);
    if (!isWav(buf)) {
      const conv = path.join(dir, `${name}.conv.wav`);
      await convert(drop.file, conv);
      buf = await fs.readFile(conv);
      await fs.rm(conv, { force: true });
    }
    return buf;
  }

  async function status() {
    const r = await lom.exec({ id: `status.${++attempt}`, mode: "status", ops: [["song_status"]] }, execTimeoutMs);
    if (r.timed_out || !r.song) return null;
    return r.song;
  }

  async function place(drop, wavPath, trim) {
    const id = drop.drop_id;
    const t0 = now();
    for (;;) {
      setState(id, "placing");
      const song = await status();
      if (song === null) return errorBody(id, "LIVE_BUSY");
      // D4: a phone drop always goes to the playhead; a Chrome drop recorded while playing goes to its Record beat
      const usePos = drop.source !== "phone" && drop.pos_policy === "record_start" && song.playing && Number.isFinite(drop.at_beats) ? drop.at_beats : "playhead";
      const req = { id: `${id}.${++attempt}`, mode: "insert", ops: [
        ["find_arrangement_clip_by_path", wavPath],
        flagged.has(id) ? ["reuse_track", flagged.get(id).track_id, flagged.get(id).orig_name, flagged.get(id).orig_color] : ["create_audio_track"],
        ["create_arrangement_clip", "$track", usePos, wavPath], ["set_unwarped", "$clip"], ["readback", {}]] };
      const r = await lom.exec(req, execTimeoutMs);
      if (r.timed_out) return errorBody(id, "LIVE_BUSY");
      if (r.status === "error" && r.error?.code === "RECORDING") {
        if (now() - t0 > recordMaxMs) return errorBody(id, "RECORDING_TOO_LONG");
        setState(id, "waiting_for_recording");
        await sleep(recordPollMs);
        continue;
      }
      const rb = r.readback ?? {};
      if (r.flagged) flagged.set(id, r.flagged);
      else if (r.reused_track !== undefined || r.status !== "error") flagged.delete(id);
      const sig = r.song?.sig ?? song.sig;
      const fields = rb.track_index >= 0 && rb.start_beat !== null && rb.start_beat !== undefined ? {
        track_number: rb.track_index + 1, track_name: rb.track_name, bar: barOf(rb.start_beat, sig), beat_time: rb.start_beat,
        file_path: wavPath, trimmed_ms: { head: trim.head_ms, tail: trim.tail_ms }, dur_s: trim.dur_s,
        ...(typeof rb.arranger_visible === "boolean" ? { arranger_visible: rb.arranger_visible } : {}),
      } : null;
      const code = r.error?.code;
      // #144: EXPIRED = lom.js stopped before its next Live change. No clip -> LIVE_BUSY (a track it made is
      // flagged above, for reuse_track). The clip was already placed but not unwarped -> WARP_STUCK (stored).
      if (code === "EXPIRED") return rb.clip_id && fields ? errorBody(id, "WARP_STUCK", null, fields) : errorBody(id, "LIVE_BUSY");
      if ((r.status === "ok" || r.status === "duplicate") && !fields) return errorBody(id, "LIVE_ERROR", `${r.status} without a track/clip readback`);
      if (r.status === "ok") return { http: 200, body: { id, state: "placed", ...fields } };
      if (r.status === "duplicate") return { http: 200, body: { id, state: "duplicate", ...fields } };
      // The clip IS in Live but a readback check differs (e.g. Live moved it): a stored placed outcome with the
      // actual values and the detail, never LIVE_ERROR (review B1).
      if (code === "READBACK_MISMATCH" && fields && rb.clip_id) {
        return { http: 200, body: { id, state: "placed", ...fields, readback_mismatch: r.error.message } };
      }
      if (code === "WARP_STUCK" || code === "TRACKS_CHANGED") return errorBody(id, code, null, fields ?? {});
      if (code === "CLIP_CREATE_FAILED" || code === "TRACK_CREATE_FAILED") {
        return errorBody(id, "CLIP_CREATE_FAILED", r.error.message, rb.track_index >= 0 ? { track_number: rb.track_index + 1, track_name: rb.track_name } : {});
      }
      return errorBody(id, "LIVE_ERROR", `${code ?? "?"} ${r.error?.message ?? ""}`.trim());
    }
  }

  async function run(drop) {
    const id = drop.drop_id;
    const ym = monthOf(id);
    const dir = path.join(dropsDir, ym, id);
    const name = friendlyName(drop.title);
    const wavPath = path.join(dir, `${name}.wav`);
    setState(id, "saving");
    let buf, trim;
    try {
      await fs.mkdir(dir, { recursive: true });
    } catch (e) { log("ERROR", `mkdir ${dir}: ${e.message}`); return errorBody(id, "DISK"); }
    try { buf = await readAudio(drop, dir, name); }
    catch (e) {
      if (e.code === "BAD_AUDIO") return errorBody(id, "BAD_AUDIO");
      log("ERROR", `read ${drop.file}: ${e.message}`); return errorBody(id, "DISK");
    }
    try { trim = trimSilence(buf); }
    catch (e) { if (e instanceof WavError) return errorBody(id, "BAD_AUDIO"); throw e; }
    if (trim.silent) return errorBody(id, "SILENT");
    if (trim.dur_s > MAX_SECONDS + MAX_SLACK_S) return errorBody(id, "TOO_LONG");   // the trimmed length counts
    try {
      // A retry must not replace the file under a clip Live already plays from (review minor 3).
      const have = await fs.stat(wavPath).catch(() => null);
      if (!have || have.size !== trim.wav.length) {
        const tmp = `${wavPath}.tmp`;
        await fs.writeFile(tmp, trim.wav);
        await fs.rename(tmp, wavPath);
      }
    } catch (e) { log("ERROR", `write ${wavPath}: ${e.message}`); return errorBody(id, "DISK"); }
    await fs.rm(drop.file, { force: true }).catch(() => {});

    // Chrome and Mac Capture never auto-send a stale take themselves (their outbox asks first)
    if (drop.source !== "chrome" && drop.source !== "mac" && !drop.confirmed && Number.isFinite(drop.created_at) && now() - drop.created_at > staleMs) {
      waiting.set(id, { ...drop, file: wavPath, _trim: trim });
      setState(id, "waiting");
      return { http: 202, body: { id, state: "waiting" }, waitingOnly: true };
    }
    return enqueuePlace(drop, wavPath, trim);
  }

  function enqueuePlace(drop, wavPath, trim) {
    const job = queue.then(() => place(drop, wavPath, trim));
    queue = job.catch(() => {}).then(() => sleep(gapMs));
    return job;
  }

  function start(id, work, drop) {
    const f = { state: "saving", promise: null };
    inflight.set(id, f);
    f.promise = work().catch((e) => { log("ERROR", `ingest ${id}: ${e?.stack ?? e}`); return errorBody(id, "LIVE_ERROR", e?.message); })
      .then(async (r) => (r.waitingOnly ? r : finishWith(id, r)))
      .then((r) => { inflight.delete(id); onState({ id, state: "done", title: drop.title, body: r.body }); return r; },
        (e) => { inflight.delete(id); throw e; })
      .then(shape);
    return f.promise;
  }

  return {
    ingest(drop) {
      const id = drop?.drop_id;
      if (typeof id !== "string" || !ID_RE.test(id)) return Promise.resolve(shape(errorBody(String(id ?? ""), "BAD_REQUEST")));
      if (done.has(id)) {
        fs.rm(drop.file, { force: true }).catch(() => {});
        return Promise.resolve(shape(done.get(id)));
      }
      if (inflight.has(id)) return inflight.get(id).promise;
      if (waiting.has(id)) return Promise.resolve(shape({ http: 202, body: { id, state: "waiting" } }));
      return start(id, () => run(drop), drop);
    },
    // GET /v2/drops/{id}
    get(id) {
      if (done.has(id)) return done.get(id);
      const f = inflight.get(id);
      if (f) return { http: 202, body: { id, state: f.state === "waiting_for_recording" ? "waiting_for_recording" : "placing" } };
      if (waiting.has(id)) return { http: 202, body: { id, state: "waiting" } };
      if (lastError.has(id)) return lastError.get(id);
      return null;
    },
    // "Drop in" for a stale drop (D5)
    dropIn(id) {
      const w = waiting.get(id);
      if (!w) return null;
      waiting.delete(id);
      return start(id, () => enqueuePlace(w, w.file, w._trim), w);
    },
    waiting: () => [...waiting.values()].map((w) => ({ id: w.drop_id, title: w.title, source: w.source, created_at: w.created_at })),
    busy: () => inflight.size > 0,
    states: () => [...inflight.entries()].map(([id, f]) => ({ id, state: f.state })),
  };
}
