// Offscreen document (USER_MEDIA): owns ALL capture state, because the service worker is suspended after
// ~30 s idle and loses its memory.
//
// tab stream → AudioContext → destination (the tab stays audible)
//                           → ring worklet (310 s, absolute frame counter, level + quiet meter)
// Record = in mark. Stop (button, hotkey, 5:00 cap, or the tab stream ending) = out mark →
// [in, out) → 24-bit WAV → v2 outbox (IndexedDB) BEFORE any network call (draft-pragmatist §2).
import { encodeWav, peakOf } from '../../lib/wav';
import type { InMark, MarkedWith } from '../../lib/mark';
import { getAudio, getDrop, putDrop, type DropRecord } from '../../lib/drops';
import { uuidv7 } from '../../lib/uuidv7';
import { log } from '../../lib/log';
import { guardCapture, markLatencyMs, startWatchdog } from '../../lib/capture-guard';
import { createRingClient, RING_READ_TIMEOUT_MS, type RingClient } from '../../lib/ring-client';
import { createMarkController } from '../../lib/mark-controller';
import { checkDurability } from '../../lib/storage';
import { MAX_SECONDS } from '../../lib/messages';

const RING_SECONDS = 310; // ≥ the 5:00 cap plus margin
let ctx: AudioContext | undefined;
let node: AudioWorkletNode | undefined;
let stream: MediaStream | undefined;
let src: MediaStreamAudioSourceNode | undefined;
let testInput: AudioNode | undefined; // test hook: replaces the tab source (never reaches the speakers)
let armedTabId: number | undefined;
let ring: RingClient | undefined;
let stopWatchdog: (() => void) | undefined;
let take: { name: string; at_beats?: number; startedAt: number; maxSeconds: number; timer?: ReturnType<typeof setTimeout> } | undefined;
const blobUrls: string[] = [];

function ask<T = any>(msg: { type: string } & Record<string, unknown>, timeoutMs?: number): Promise<T> {
  if (!ring) return Promise.reject(new Error('not armed'));
  return ring.query<T>(msg, timeoutMs);
}

function latencyFor(offsetMs: number): number {
  if (!ctx) return 0;
  return markLatencyMs({ outputLatency: (ctx as AudioContext & { outputLatency?: number }).outputLatency, baseLatency: ctx.baseLatency }, offsetMs);
}

let pendingNotice: string | undefined; // why the current stop happens (MAX_LENGTH, STREAM_ENDED)

const marks = createMarkController({
  ring: () => (ctx ? ring : undefined),
  sampleRate: () => ctx!.sampleRate,
  latencyFor,
  capture: (im, frame, via) => capture(im!, frame, via),
});

function toBackground(msg: Record<string, unknown>) {
  return chrome.runtime.sendMessage({ target: 'background', ...msg }).catch(() => undefined);
}

/** The tab stream ended (tab closed, navigated, capture revoked): keep what was recorded, then disarm. */
async function streamEnded(reason: string) {
  if (!ctx) return;
  const tabId = armedTabId;
  void log('error', 'CAPTURE_STREAM_ENDED', { tabId, reason });
  let r: any;
  if (take) r = await endTake('STREAM_ENDED', 'hotkey').catch((e) => ({ ok: false, error: String(e) }));
  stop();
  void toBackground({ type: 'stream-ended', tabId, reason, take: r });
}

async function start(m: { streamId: string; tabId: number }) {
  const next = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: m.streamId } } as any,
    video: false,
  });
  stop();
  stream = next;
  ctx = new AudioContext();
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
  const track = stream.getAudioTracks()[0];
  track.addEventListener('ended', () => void streamEnded('track ended'));
  const startupMs = await waitForRing(5000);
  stopWatchdog = startWatchdog({
    readFrame: () => ask<{ frame: number }>({ type: 'mark' }).then((r) => r.frame),
    trackEnded: () => track.readyState === 'ended',
    onEnded: (reason) => void streamEnded(`${reason} (AudioContext ${ctx?.state})`),
  });
  const durability = await checkDurability(navigator.storage, true);
  return { ok: true, tabId: armedTabId, sampleRate: ctx.sampleRate, startupMs, durability };
}

/** Wait until the ring advances at real-time speed (CI's PulseAudio starts late and in bursts). */
async function waitForRing(maxMs: number): Promise<number> {
  const t0 = performance.now();
  const sr = ctx!.sampleRate;
  let prev: { f: number; t: number } | undefined;
  let good = 0;
  while (performance.now() - t0 < maxMs) {
    const s = await ask<{ frame: number }>({ type: 'mark' }).catch(() => undefined);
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
  stop();
  throw new Error(`CAPTURE_NOT_RUNNING: audio did not run in real time within ${maxMs} ms`);
}

function stop() {
  if (take?.timer) clearTimeout(take.timer);
  take = undefined;
  stopWatchdog?.();
  stopWatchdog = undefined;
  ring?.close('disarmed');
  ring = undefined;
  stream?.getTracks().forEach((t) => t.stop());
  void ctx?.close();
  ctx = node = src = testInput = stream = undefined;
  armedTabId = undefined;
  marks.reset();
}

async function status() {
  return {
    ok: true,
    armed: !!ctx,
    tabId: armedTabId,
    sampleRate: ctx?.sampleRate,
    recording: take && marks.inMark ? { startedAt: take.startedAt, name: take.name, maxSeconds: take.maxSeconds } : undefined,
  };
}

/** Live level for the popup meter (peak since the last call) and the quiet run within this take. */
async function level() {
  if (!ctx) return { ok: false, error: 'not armed' };
  const r = await ask<{ peak: number; quietFrames: number }>({ type: 'level' });
  const sinceStart = take ? Date.now() - take.startedAt : 0;
  const quietMs = Math.min((r.quietFrames / ctx.sampleRate) * 1000, sinceStart);
  return { ok: true, peak: r.peak, quietMs };
}

async function record(m: { via: MarkedWith; name: string; at_beats?: number; maxSeconds?: number }) {
  if (!ctx) return { ok: false, phase: 'not-armed' };
  if (marks.inMark) return { ok: true, phase: 'already-recording' };
  const r: any = await marks.mark(m.via, Date.now(), 0);
  if (r.phase !== 'in') return r;
  const maxSeconds = m.maxSeconds && m.maxSeconds > 0 ? Math.min(m.maxSeconds, MAX_SECONDS) : MAX_SECONDS;
  take = { name: m.name, at_beats: m.at_beats, startedAt: Date.now(), maxSeconds };
  take.timer = setTimeout(() => {
    // The 5:00 cap: stop and send as normal, with the note (§5).
    void endTake('MAX_LENGTH', m.via).then((t) => toBackground({ type: 'take', take: t }));
  }, maxSeconds * 1000);
  return r;
}

async function endTake(notice: string | undefined, via: MarkedWith) {
  if (!ctx || !marks.inMark) return { ok: false, phase: 'not-recording' };
  pendingNotice = notice;
  try {
    return await marks.mark(via, Date.now(), 0);
  } finally {
    pendingNotice = undefined;
  }
}

async function capture(im: InMark, outFrame: number, via: MarkedWith) {
  const notice = pendingNotice;
  const r = await guardCapture(via, () => captureInner(im, outFrame, notice));
  if ('code' in r && r.phase === 'failed') {
    void log('error', r.code, { error: r.error });
    return { ...r, message: `The take was NOT saved (${r.error}).` };
  }
  return r;
}

async function captureInner(im: InMark, outFrame: number, notice: string | undefined) {
  const sr = ctx!.sampleRate;
  const t = take!;
  if (t.timer) clearTimeout(t.timer);
  const end = Math.min(outFrame, im.frame + Math.round(t.maxSeconds * sr));
  const r = await ask<{ start: number; end: number; channels: Float32Array[] }>({ type: 'read', start: im.frame, end }, RING_READ_TIMEOUT_MS);
  const wav = encodeWav(r.channels, sr, 24);
  const now = Date.now();
  const rec: DropRecord = {
    id: uuidv7(),
    name: t.name,
    state: 'waiting',
    created_at: now,
    updated_at: now,
    at_beats: t.at_beats,
    seconds: (r.end - r.start) / sr,
    peak: peakOf(r.channels),
    bytes: wav.byteLength,
    sample_rate: sr,
    attempts: 0,
    notice: notice ?? (end < outFrame ? 'MAX_LENGTH' : undefined),
  };
  await putDrop(rec, wav); // durable BEFORE any send
  take = undefined;
  return { ok: true, phase: 'out', drop: rec, clamped: r.start > im.frame };
}

async function regionWav(id: string) {
  const rec = await getDrop(id);
  const wav = await getAudio(id);
  if (!rec || !wav) return { ok: false, error: 'take not in the outbox any more' };
  const url = URL.createObjectURL(new Blob([wav], { type: 'audio/wav' }));
  blobUrls.push(url);
  while (blobUrls.length > 8) URL.revokeObjectURL(blobUrls.shift()!);
  return { ok: true, url, bytes: wav.byteLength, name: rec.name };
}

/** Test hooks feed the worklet ONLY (never ctx.destination): no sound ever reaches the speakers. */
function testSource(mode: 'tone' | 'silent' | 'restore', freq = 440, amp = 0.5) {
  if (!ctx || !node || !src) return { ok: false, error: 'not armed' };
  try {
    src.disconnect(node);
  } catch {
    /* already disconnected */
  }
  testInput?.disconnect();
  testInput = undefined;
  if (mode === 'tone') {
    const o = ctx.createOscillator();
    o.frequency.value = freq;
    const g = ctx.createGain();
    g.gain.value = amp;
    o.connect(g).connect(node);
    o.start();
    testInput = g;
  } else if (mode === 'silent') {
    const z = ctx.createConstantSource();
    z.offset.value = 0;
    z.start();
    z.connect(node);
    testInput = z;
  } else src.connect(node);
  return { ok: true };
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
      case 'level':
        return level();
      case 'record':
        return record(msg);
      case 'end':
        return endTake(undefined, msg.via ?? 'popup');
      case 'regionWav':
        return regionWav(String(msg.id));
      case 'test-source':
        return testSource(msg.mode, msg.freq, msg.amp);
      case 'test-end-track':
        stream?.getAudioTracks()[0]?.stop();
        return { ok: true };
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
