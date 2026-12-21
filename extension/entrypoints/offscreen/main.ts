// Offscreen document (USER_MEDIA): owns ALL capture state, because the service worker is
// suspended after ~30 s idle and loses its memory. The SW asks this document (`ping`).
//
// tab stream → AudioContext (output device rate) → destination (tab stays audible)
//                                                 → ring worklet (180 s, absolute frame counter)
// mark out → whole ring [oldest, out) → WAV s24le → sha256 → capture-meta/1 → IndexedDB outbox.
import { encodeWav, peakOf, sha256Hex, sliceWav } from '../../lib/wav';
import { resolveRegion, type InMark, type MarkedWith } from '../../lib/mark';
import { buildCaptureMeta, isSilentCapture, type SampletteMeta, type StampedEvent, type TimelineMessage } from '../../lib/meta';
import { getAudio, getRecord, putCapture, type OutboxRecord } from '../../lib/outbox';
import { uuidv7 } from '../../lib/uuidv7';
import { log } from '../../lib/log';

const RING_SECONDS = 180;
const MAX_EVENTS = 64;

let ctx: AudioContext | undefined;
let node: AudioWorkletNode | undefined;
let stream: MediaStream | undefined;
let armedTabId: number | undefined;
let inMark: InMark | undefined;
let events: StampedEvent[] = [];
let samplette: SampletteMeta | undefined;
let tabMuted = false;
let mutedSeen = false; // the tab was muted at some point since the last in mark / capture
let seq = 0;
const pending = new Map<number, (v: any) => void>();
const blobUrls: string[] = [];

interface RingState {
  frame: number;
  oldest: number;
  emptyQuanta: number;
}

function ask<T = any>(msg: Record<string, unknown>): Promise<T> {
  const id = ++seq;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    node!.port.postMessage({ ...msg, id });
  });
}

async function start(m: { streamId: string; tabId: number; muted?: boolean; lastTrack?: TimelineMessage }) {
  stop();
  stream = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: m.streamId } } as any,
    video: false,
  });
  ctx = new AudioContext(); // default = output device rate; the WAV is written at ctx.sampleRate
  await ctx.audioWorklet.addModule(chrome.runtime.getURL('/ring-worklet.js'));
  const src = ctx.createMediaStreamSource(stream);
  node = new AudioWorkletNode(ctx, 'ring', {
    numberOfInputs: 1,
    numberOfOutputs: 0,
    channelCount: 2,
    channelCountMode: 'explicit',
    processorOptions: { seconds: RING_SECONDS },
  });
  node.port.onmessage = (ev) => {
    const r = pending.get(ev.data.id);
    if (r) {
      pending.delete(ev.data.id);
      r(ev.data);
    }
  };
  src.connect(ctx.destination); // tab capture mutes the tab locally; route it back so it stays audible
  src.connect(node);
  armedTabId = m.tabId;
  tabMuted = mutedSeen = !!m.muted;
  // What was already playing when we armed: stamped at frame 0.
  if (m.lastTrack) {
    events.push({ ...m.lastTrack.event, absFrame: 0 });
    samplette = m.lastTrack.samplette;
  }
  const track = stream.getAudioTracks()[0];
  track.addEventListener('ended', () => void log('warn', 'tab capture track ended', { tabId: armedTabId }));
  return { ok: true, tabId: armedTabId, sampleRate: ctx.sampleRate, trackSettings: track.getSettings(), ringSeconds: RING_SECONDS };
}

function stop() {
  stream?.getTracks().forEach((t) => t.stop());
  void ctx?.close();
  ctx = undefined;
  node = undefined;
  stream = undefined;
  armedTabId = undefined;
  inMark = undefined;
  events = [];
  samplette = undefined;
  tabMuted = mutedSeen = false;
}

function status() {
  return {
    ok: true,
    armed: !!ctx,
    tabId: armedTabId,
    inMark,
    sampleRate: ctx?.sampleRate,
    state: ctx?.state,
    tabMuted,
  };
}

async function timeline(m: TimelineMessage) {
  if (!node) return { ok: false, error: 'not armed' };
  const s = await ask<RingState>({ type: 'mark' });
  events.push({ ...m.event, absFrame: s.frame });
  if (events.length > MAX_EVENTS) events = events.slice(-MAX_EVENTS);
  if (m.samplette) samplette = m.samplette;
  return { ok: true, frame: s.frame };
}

/** Hotkey / popup toggle: first press = in, second = out (capture). */
async function mark(via: MarkedWith, swTime: number) {
  if (!node || !ctx) return { ok: false, phase: 'not-armed' };
  const s = await ask<RingState>({ type: 'mark' });
  if (!inMark) {
    inMark = { frame: s.frame, at: swTime, via };
    mutedSeen = tabMuted;
    return { ok: true, phase: 'in', frame: s.frame, sampleRate: ctx.sampleRate };
  }
  const im = inMark;
  inMark = undefined;
  return capture(im, s.frame, via, swTime);
}

/** Out with no in: the last 30 s. A pending in mark is left alone. */
async function last30(swTime: number) {
  if (!node || !ctx) return { ok: false, phase: 'not-armed' };
  const s = await ask<RingState>({ type: 'mark' });
  return capture(undefined, s.frame, 'last30', swTime);
}

async function capture(im: InMark | undefined, outFrame: number, via: MarkedWith, swTime: number) {
  const t0 = performance.now();
  const sr = ctx!.sampleRate;
  // The whole ring up to the out mark (R2: the service segments it). The worklet clamps the start
  // to the oldest frame it still holds at read time.
  const r = await ask<{ start: number; end: number; channels: Float32Array[]; emptyQuanta: number }>({
    type: 'read',
    start: 0,
    end: outFrame,
  });
  const region = resolveRegion(im, outFrame, sr, r.start, via);
  if (!region) return { ok: false, phase: 'empty', error: 'empty region (out at or before in)' };
  const wav = encodeWav(r.channels, sr, 24);
  const tEncode = performance.now();
  const sha = await sha256Hex(wav);
  const tSha = performance.now();
  const peak = peakOf(r.channels, region.inFrame - r.start, region.outFrame - r.start);
  const muted = mutedSeen || tabMuted;
  mutedSeen = tabMuted;
  const captureId = uuidv7();
  const meta = buildCaptureMeta({
    captureId,
    capturedAt: new Date(),
    sha256: sha,
    sampleRate: sr,
    channels: r.channels.length,
    bufferStart: r.start,
    bufferEnd: r.end,
    region,
    events,
    droppedQuanta: r.emptyQuanta,
    peak,
    tabMuted: muted,
    samplette,
  });
  // SILENT_CAPTURE: still uploaded (capture_health.peak / tab_muted tell the service to go red and
  // skip analysis), and raised loudly here as well. Never a normal capture.
  const silent = isSilentCapture(meta.capture_health);
  const now = Date.now();
  const rec: OutboxRecord = {
    capture_id: captureId,
    state: 'pending',
    created_at: now,
    updated_at: now,
    attempts: 0,
    meta,
    peak,
    tab_muted: muted,
    bytes: wav.byteLength,
  };
  if (silent) {
    rec.alert = {
      code: 'SILENT_CAPTURE',
      message: muted
        ? 'The tab was muted: the capture is digital silence. Unmute the tab and capture again.'
        : 'The marked region is pure digital silence (peak 0). Nothing was playing, or the tab audio is muted.',
    };
  }
  await putCapture(rec, wav); // durable BEFORE any upload is attempted
  const tStore = performance.now();
  const seconds = (region.outFrame - region.inFrame) / sr;
  return {
    ok: true,
    phase: 'out',
    capture_id: captureId,
    state: rec.state,
    alert: rec.alert,
    marked_with: region.markedWith,
    inFrame: region.inFrame,
    outFrame: region.outFrame,
    clampedStart: region.clamped,
    frames: region.outFrame - region.inFrame,
    bufferFrames: r.end - r.start,
    sampleRate: sr,
    seconds,
    swSpanMs: im ? swTime - im.at : undefined,
    peak,
    tabMuted: muted,
    emptyQuanta: r.emptyQuanta,
    bytes: wav.byteLength,
    timing: { encodeMs: tEncode - t0, shaMs: tSha - tEncode, storeMs: tStore - tSha, totalMs: tStore - t0 },
  };
}

/** Blob URL of the marked region (byte-exact slice of the stored buffer) for "Download WAV". */
async function regionWav(captureId: string, whole = false) {
  const rec = await getRecord(captureId);
  const wav = await getAudio(captureId);
  if (!rec || !wav) return { ok: false, error: 'capture not in the outbox (uploaded more than 24 h ago?)' };
  const bytes = whole ? wav : sliceWav(wav, rec.meta.region.in_frame, rec.meta.region.out_frame);
  const url = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
  blobUrls.push(url);
  while (blobUrls.length > 8) URL.revokeObjectURL(blobUrls.shift()!);
  return { ok: true, url, bytes: bytes.byteLength };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target !== 'offscreen') return false;
  (async () => {
    switch (msg.type) {
      case 'start':
        return start(msg);
      case 'stop':
        stop();
        return { ok: true };
      case 'ping':
        return status();
      case 'mark':
        return mark(msg.via ?? 'hotkey', msg.swTime ?? Date.now());
      case 'last30':
        return last30(msg.swTime ?? Date.now());
      case 'timeline':
        return timeline(msg.message);
      case 'muted':
        tabMuted = !!msg.muted;
        if (tabMuted) mutedSeen = true;
        return { ok: true };
      case 'regionWav':
        return regionWav(msg.capture_id, !!msg.whole);
      default:
        return { ok: false, error: `unknown ${msg.type}` };
    }
  })()
    .then(sendResponse)
    .catch((e) => {
      void log('error', 'offscreen error', { type: msg.type, error: String(e?.message ?? e) });
      sendResponse({ ok: false, error: String(e?.message ?? e) });
    });
  return true;
});
