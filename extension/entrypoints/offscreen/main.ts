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
/** An out mark this soon after the in mark is a double press: ignored, the in mark stays. */
const MIN_REGION_MS = 100;
const WATCHDOG_MS = 1000;
const STALL_MS = 3000;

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
let queue: Promise<unknown> = Promise.resolve(); // marks and captures run one at a time
let watchdog: ReturnType<typeof setInterval> | undefined;
let failNextPut = false; // test hook: simulate an IndexedDB failure (quota, closed DB)

/** Run marks strictly in order, so a double press can never see a stale in mark. */
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const p = queue.then(fn, fn);
  queue = p.catch(() => undefined);
  return p;
}

/**
 * Estimated delay between a frame entering the ring and the user hearing it: outputLatency when the
 * browser reports it (> 0), else baseLatency, plus the user's mark_offset_ms setting.
 */
function markLatencyMs(offsetMs: number): number {
  if (!ctx) return 0;
  const out = (ctx as AudioContext & { outputLatency?: number }).outputLatency;
  const device = typeof out === 'number' && out > 0 ? out : ctx.baseLatency || 0;
  // Never negative (schema: mark_latency_ms >= 0); a negative user offset can at most cancel the device latency.
  return Math.max(0, device * 1000 + (Number.isFinite(offsetMs) ? offsetMs : 0));
}

/** The ring frame the user was hearing when they pressed: the current frame shifted earlier by the latency. */
function heardFrame(frame: number, latencyMs: number): number {
  const shift = Math.round((latencyMs / 1000) * ctx!.sampleRate);
  return Math.max(0, Math.min(frame, frame - shift));
}

/** Tell the service worker the capture stopped on its own; it alerts and disarms. */
function streamEnded(reason: string) {
  if (!ctx) return;
  const tabId = armedTabId;
  void log('error', 'CAPTURE_STREAM_ENDED', { tabId, reason });
  stop();
  void chrome.runtime.sendMessage({ target: 'background', type: 'stream-ended', tabId, reason }).catch(() => undefined);
}

function startWatchdog(track: MediaStreamTrack) {
  let lastFrame = -1;
  let lastMove = Date.now();
  watchdog = setInterval(async () => {
    if (!node || !ctx) return;
    if (track.readyState === 'ended') return streamEnded('track ended');
    const s = await ask<RingState>({ type: 'mark' });
    if (s.frame !== lastFrame) {
      lastFrame = s.frame;
      lastMove = Date.now();
    } else if (Date.now() - lastMove > STALL_MS) {
      streamEnded(`ring stalled (AudioContext ${ctx.state})`);
    }
  }, WATCHDOG_MS);
}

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
  if (ctx.state !== 'running') await ctx.resume().catch(() => undefined);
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
  track.addEventListener('ended', () => streamEnded('track ended'));
  startWatchdog(track);
  const persisted = await persistStorage();
  return {
    ok: true,
    tabId: armedTabId,
    sampleRate: ctx.sampleRate,
    state: ctx.state,
    baseLatency: ctx.baseLatency,
    outputLatency: (ctx as AudioContext & { outputLatency?: number }).outputLatency,
    trackSettings: track.getSettings(),
    ringSeconds: RING_SECONDS,
    persisted,
  };
}

/** Ask for persistent storage so the outbox is never evicted (StorageManager.persist is window-only). */
async function persistStorage(): Promise<boolean | null> {
  try {
    if (await navigator.storage?.persisted?.()) return true;
    return (await navigator.storage?.persist?.()) ?? null;
  } catch {
    return null;
  }
}

function stop() {
  if (watchdog) clearInterval(watchdog);
  watchdog = undefined;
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
function mark(via: MarkedWith, swTime: number, offsetMs: number) {
  return serial(async () => {
    if (!node || !ctx) return { ok: false, phase: 'not-armed' };
    const s = await ask<RingState>({ type: 'mark' });
    const latencyMs = markLatencyMs(offsetMs);
    const frame = heardFrame(s.frame, latencyMs);
    if (!inMark) {
      inMark = { frame, at: swTime, via };
      mutedSeen = tabMuted;
      return { ok: true, phase: 'in', frame, rawFrame: s.frame, latencyMs, sampleRate: ctx.sampleRate };
    }
    if (frame - inMark.frame < (MIN_REGION_MS / 1000) * ctx.sampleRate) {
      return { ok: true, phase: 'ignored', reason: `out less than ${MIN_REGION_MS} ms after in (double press)` };
    }
    // The in mark is consumed only when the capture is committed: on failure the user can press again.
    const r = await capture(inMark, frame, via, swTime, latencyMs);
    if (r.ok) inMark = undefined;
    return r;
  });
}

/** Out with no in: the last 30 s. A pending in mark is left alone. */
function last30(swTime: number, offsetMs: number) {
  return serial(async () => {
    if (!node || !ctx) return { ok: false, phase: 'not-armed' };
    const s = await ask<RingState>({ type: 'mark' });
    const latencyMs = markLatencyMs(offsetMs);
    return capture(undefined, heardFrame(s.frame, latencyMs), 'last30', swTime, latencyMs);
  });
}

async function capture(im: InMark | undefined, outFrame: number, via: MarkedWith, swTime: number, latencyMs: number) {
  try {
    return await captureInner(im, outFrame, via, swTime, latencyMs);
  } catch (e) {
    const err = e as DOMException;
    const code = err?.name === 'QuotaExceededError' ? 'STORAGE_QUOTA' : 'CAPTURE_SAVE_FAILED';
    void log('error', code, { error: String(err?.message ?? e) });
    return { ok: false as const, phase: 'failed', code, error: `${err?.name ?? 'Error'}: ${err?.message ?? e}` };
  }
}

async function captureInner(im: InMark | undefined, outFrame: number, via: MarkedWith, swTime: number, latencyMs: number) {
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
    markLatencyMs: latencyMs,
    samplette,
  });
  // SILENT_CAPTURE (peak 0): still uploaded (capture_health.peak tells the service to go red and skip
  // analysis), and raised loudly here as well. Never a normal capture.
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
      message: 'The marked region is pure digital silence (peak 0): nothing was playing, or Chrome audio is muted.',
    };
  }
  if (failNextPut) {
    failNextPut = false;
    throw new DOMException('test: simulated quota', 'QuotaExceededError');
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
    latencyMs,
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
        return mark(msg.via ?? 'hotkey', msg.swTime ?? Date.now(), Number(msg.offsetMs ?? 0));
      case 'last30':
        return last30(msg.swTime ?? Date.now(), Number(msg.offsetMs ?? 0));
      case 'test-fail-next-put':
        failNextPut = true;
        return { ok: true };
      case 'test-end-track':
        stream?.getAudioTracks()[0]?.stop(); // readyState -> ended; the watchdog notices
        return { ok: true };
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
