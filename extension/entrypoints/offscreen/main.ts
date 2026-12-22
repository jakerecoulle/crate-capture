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
import { failureMessage, guardCapture, markLatencyMs, startWatchdog } from '../../lib/capture-guard';
import { createRingClient, RING_READ_TIMEOUT_MS, type RingClient } from '../../lib/ring-client';
import { createMarkController } from '../../lib/mark-controller';
import { checkDurability } from '../../lib/storage';
import { INPUT_POLL_MS, inputHealth, noSound, shouldReport, type InputHealth, type MeterSample } from '../../lib/input-guard';

const RING_SECONDS = 180;
const MAX_EVENTS = 64;
let ctx: AudioContext | undefined;
let node: AudioWorkletNode | undefined;
let stream: MediaStream | undefined;
let armedTabId: number | undefined;
let events: StampedEvent[] = [];
let samplette: SampletteMeta | undefined;
let tabMuted = false;
let mutedSeen = false; // the tab was muted at some point since the last in mark / capture
let src: MediaStreamAudioSourceNode | undefined;
let testInput: AudioNode | undefined; // test hook: replaces the tab source
let ring: RingClient | undefined; // every query times out; closed (pending rejected) on stop
const blobUrls: string[] = [];
let stopWatchdog: (() => void) | undefined;
let stopInputMonitor: (() => void) | undefined;
let lastInput: InputHealth | undefined; // F3b: latest input health (popup diagnostics, capture_health.input)
let inputBase = 0; // empty quanta once the ring ran (earlier ones are startup, not a fault)
let failNextPut = false; // test hook: simulate an IndexedDB failure (quota, closed DB)

/** Latency for the current context (lib/capture-guard markLatencyMs). */
function latencyFor(offsetMs: number): number {
  if (!ctx) return 0;
  return markLatencyMs({ outputLatency: (ctx as AudioContext & { outputLatency?: number }).outputLatency, baseLatency: ctx.baseLatency }, offsetMs);
}

/** Tell the service worker the capture stopped on its own; it alerts and disarms. */
function streamEnded(reason: string) {
  if (!ctx) return;
  const tabId = armedTabId;
  void log('error', 'CAPTURE_STREAM_ENDED', { tabId, reason });
  stop();
  void chrome.runtime.sendMessage({ target: 'background', type: 'stream-ended', tabId, reason }).catch(() => undefined);
}

interface RingState extends MeterSample {
  frame: number;
  oldest: number;
}

function trackInfo() {
  const t = stream?.getAudioTracks()[0];
  return t ? { readyState: t.readyState, muted: t.muted, enabled: t.enabled } : undefined;
}

/**
 * F3b (R1): sample the worklet's input meter every INPUT_POLL_MS while armed and report a dead input
 * (no channels, or digital silence >= 3 s) to the background, which goes red before the user marks.
 */
function startInputMonitor(tabId: number, baseEmpty: number) {
  let prev: { noInput: boolean; at: number; noSound?: boolean } | undefined;
  let busy = false;
  const timer = setInterval(async () => {
    if (busy || !ctx) return;
    busy = true;
    try {
      const s = await ask<RingState>({ type: 'mark' });
      if (!ctx) return;
      const h = inputHealth(s, ctx.sampleRate, trackInfo(), baseEmpty);
      lastInput = h;
      const now = Date.now();
      if (shouldReport(prev, h, now)) {
        if (h.no_input && !prev?.noInput) void log('warn', 'CAPTURE_NO_INPUT', { tabId, ...h });
        prev = { noInput: h.no_input, at: now, noSound: noSound(h) };
        void chrome.runtime.sendMessage({ target: 'background', type: 'input-health', tabId, health: h }).catch(() => undefined);
      }
    } catch {
      // a stalled ring is the watchdog's job
    } finally {
      busy = false;
    }
  }, INPUT_POLL_MS);
  return () => clearInterval(timer);
}

function ask<T = any>(msg: { type: string } & Record<string, unknown>, timeoutMs?: number): Promise<T> {
  if (!ring) return Promise.reject(new Error('not armed'));
  return ring.query<T>(msg, timeoutMs);
}

// Serial, double-press safe, commit-or-keep, stall-safe marks (lib/mark-controller).
const marks = createMarkController({
  ring: () => (ctx ? ring : undefined),
  sampleRate: () => ctx!.sampleRate,
  latencyFor,
  capture: (im, frame, via, swTime, latencyMs) => capture(im, frame, via, swTime, latencyMs),
  onIn: () => {
    mutedSeen = tabMuted;
  },
});

async function start(m: { streamId: string; tabId: number; muted?: boolean; lastTrack?: TimelineMessage }) {
  // Review S1: open the new tab's stream BEFORE releasing the current capture, so a tab that cannot be
  // captured leaves the armed tab armed (a re-arm of the same tab was already stopped by the background).
  const next = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: m.streamId } } as any,
    video: false,
  });
  stop();
  stream = next;
  ctx = new AudioContext(); // default = output device rate; the WAV is written at ctx.sampleRate
  if (ctx.state !== 'running') await ctx.resume().catch(() => undefined);
  await ctx.audioWorklet.addModule(chrome.runtime.getURL('/ring-worklet.js'));
  src = ctx.createMediaStreamSource(stream);
  node = new AudioWorkletNode(ctx, 'ring', {
    numberOfInputs: 1,
    numberOfOutputs: 0,
    channelCount: 2,
    channelCountMode: 'explicit',
    processorOptions: { seconds: RING_SECONDS },
  });
  const client = createRingClient(node.port);
  ring = client;
  node.port.onmessage = (ev) => client.onMessage(ev.data);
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
  // Arm only once the ring is actually advancing (on CI's PulseAudio the context starts ~1.5 s late;
  // marking before that gives short or empty regions).
  const startupMs = await waitForRing(5000);
  const atStart = await ask<RingState>({ type: 'mark' });
  inputBase = atStart.emptyQuanta;
  lastInput = inputHealth(atStart, ctx.sampleRate, trackInfo(), inputBase);
  stopInputMonitor = startInputMonitor(m.tabId, inputBase);
  track.addEventListener('mute', () => void log('warn', 'capture track muted (no audio delivered)', { tabId: m.tabId }));
  track.addEventListener('unmute', () => void log('info', 'capture track unmuted', { tabId: m.tabId }));
  stopWatchdog = startWatchdog({
    readFrame: () => ask<RingState>({ type: 'mark' }).then((r) => r.frame),
    trackEnded: () => track.readyState === 'ended',
    onEnded: (reason) => streamEnded(`${reason} (AudioContext ${ctx?.state})`),
  });
  // M2: request persistence (window-only API) and report what the browser says.
  const durability = await checkDurability(navigator.storage, true);
  return {
    ok: true,
    tabId: armedTabId,
    sampleRate: ctx.sampleRate,
    state: ctx.state,
    baseLatency: ctx.baseLatency,
    outputLatency: (ctx as AudioContext & { outputLatency?: number }).outputLatency,
    trackSettings: track.getSettings(),
    ringSeconds: RING_SECONDS,
    startupMs,
    durability,
    input: lastInput,
    emptyQuantaAtStart: inputBase,
  };
}

/**
 * Wait until the ring advances at real-time speed (two consecutive ~250 ms windows within ±15 % of the
 * sample rate). On CI's PulseAudio the AudioContext renders late and in bursts for the first seconds;
 * marks taken then would be short. Resolves with the wait in ms; throws CAPTURE_NOT_RUNNING after `maxMs`.
 */
async function waitForRing(maxMs: number): Promise<number> {
  const t0 = performance.now();
  const sr = ctx!.sampleRate;
  let prev: { f: number; t: number } | undefined;
  let good = 0;
  while (performance.now() - t0 < maxMs) {
    const s = await ask<RingState>({ type: 'mark' }).catch(() => undefined);
    const t = performance.now();
    if (s) {
      if (prev && t - prev.t >= 200) {
        const rate = (s.frame - prev.f) / ((t - prev.t) / 1000);
        good = s.frame > 0 && Math.abs(rate / sr - 1) <= 0.15 ? good + 1 : 0;
        prev = { f: s.frame, t };
        if (good >= 2) return Math.round(t - t0);
      } else if (!prev) prev = { f: s.frame, t };
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  const err = new Error(`CAPTURE_NOT_RUNNING: audio did not run in real time within ${maxMs} ms (AudioContext ${ctx?.state})`);
  stop();
  throw err;
}

function stop() {
  stopInputMonitor?.();
  stopInputMonitor = undefined;
  lastInput = undefined;
  stopWatchdog?.();
  stopWatchdog = undefined;
  ring?.close('disarmed'); // reject every pending ring query: nothing waits forever
  ring = undefined;
  stream?.getTracks().forEach((t) => t.stop());
  void ctx?.close();
  ctx = undefined;
  node = undefined;
  src = undefined;
  testInput = undefined;
  stream = undefined;
  armedTabId = undefined;
  marks.reset();
  events = [];
  samplette = undefined;
  tabMuted = mutedSeen = false;
}

function status() {
  return {
    ok: true,
    armed: !!ctx,
    tabId: armedTabId,
    inMark: marks.inMark,
    sampleRate: ctx?.sampleRate,
    state: ctx?.state,
    tabMuted,
    input: lastInput,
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

async function capture(im: InMark | undefined, outFrame: number, via: MarkedWith, swTime: number, latencyMs: number) {
  const r = await guardCapture(via, () => captureInner(im, outFrame, via, swTime, latencyMs));
  if ('code' in r && r.phase === 'failed') {
    void log('error', r.code, { error: r.error });
    return { ...r, message: failureMessage(r) };
  }
  return r;
}

async function captureInner(im: InMark | undefined, outFrame: number, via: MarkedWith, swTime: number, latencyMs: number) {
  const t0 = performance.now();
  const sr = ctx!.sampleRate;
  // The whole ring up to the out mark (R2: the service segments it). The worklet clamps the start
  // to the oldest frame it still holds at read time.
  const r = await ask<{ start: number; end: number; channels: Float32Array[] } & MeterSample>(
    { type: 'read', start: 0, end: outFrame },
    RING_READ_TIMEOUT_MS,
  );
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
    input: inputHealth(r, sr, trackInfo(), inputBase),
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
        return marks.mark(msg.via ?? 'hotkey', msg.swTime ?? Date.now(), Number(msg.offsetMs ?? 0));
      case 'last30':
        return marks.last30(msg.swTime ?? Date.now(), Number(msg.offsetMs ?? 0));
      case 'test-fail-next-put':
        failNextPut = true;
        return { ok: true };
      case 'test-stall-ring':
        // Test hook: the worklet stops answering (its port handler is detached) until re-armed.
        if (node) node.port.onmessage = null;
        return { ok: true };
      case 'test-input':
        // Test hook (F3b): 'empty' disconnects the worklet input (no channels), 'silent' feeds it exact
        // zeros instead of the tab, 'restore' reconnects the tab.
        if (!ctx || !node || !src) return { ok: false, error: 'not armed' };
        try {
          src.disconnect(node);
        } catch {
          // already disconnected by an earlier test-input
        }
        testInput?.disconnect();
        testInput = undefined;
        if (msg.mode === 'silent') {
          const z = ctx.createConstantSource();
          z.offset.value = 0;
          z.start();
          z.connect(node);
          testInput = z;
        } else if (msg.mode === 'restore') src.connect(node);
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
