// Offscreen document (USER_MEDIA): owns ALL capture state, because the service worker is suspended after
// ~30 s idle and loses its memory.
//
// tab stream → AudioContext → destination (the tab stays audible)
//                           → worklet (frame counter + level/quiet meter; a Take buffer from Record only)
// Record starts the worklet's Take. Stop (button, hotkey, 5:00 cap, or the tab stream ending) ends it →
// header + Int16 chunks → 16-bit WAV Blob → v2 outbox (IndexedDB) BEFORE any network call (§2).
// Idle memory is ~0; a 5:00 take is 57.6 MB at 48 kHz (review M4, leader ruling: int16 is fine).
import { wavHeader } from '../../lib/wav';
import type { MarkedWith } from '../../lib/mark';
import { getAudio, getDrop, putDrop, type DropRecord } from '../../lib/drops';
import { uuidv7 } from '../../lib/uuidv7';
import { log } from '../../lib/log';
import { createSerialQueue, guardCapture, startWatchdog } from '../../lib/capture-guard';
import { createRingClient, RING_READ_TIMEOUT_MS, type RingClient } from '../../lib/ring-client';
import { checkDurability } from '../../lib/storage';
import { MAX_SECONDS } from '../../lib/messages';

type TakeOpts = { via: MarkedWith; name: string; at_beats?: number; maxSeconds?: number };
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

const serial = createSerialQueue(); // Record / Stop / auto-stop never interleave

function toBackground(msg: Record<string, unknown>) {
  return chrome.runtime.sendMessage({ target: 'background', ...msg }).catch(() => undefined);
}

/** The tab stream ended (tab closed, navigated, capture revoked): keep what was recorded, then disarm. */
async function streamEnded(reason: string) {
  if (!ctx) return;
  const tabId = armedTabId;
  void log('error', 'CAPTURE_STREAM_ENDED', { tabId, reason });
  let r: any;
  if (take) r = await endTake('STREAM_ENDED').catch((e) => ({ ok: false, phase: 'failed', code: 'STREAM_ENDED', message: String(e) }));
  stop();
  void toBackground({ type: 'stream-ended', tabId, reason, take: r });
}

async function start(m: { streamId: string; tabId: number; record?: TakeOpts }) {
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
  });
  const client = createRingClient(node.port);
  ring = client;
  node.port.onmessage = (ev) => client.onMessage(ev.data);
  src.connect(ctx.destination); // tab capture mutes the tab locally; route it back so it stays audible
  src.connect(node);
  armedTabId = m.tabId;
  // First press (review m5): the take starts as soon as the worklet exists, not after the ring check.
  const rec = m.record ? await record(m.record) : undefined;
  const track = stream.getAudioTracks()[0];
  track.addEventListener('ended', () => void streamEnded('track ended'));
  const startupMs = await waitForRing(5000);
  stopWatchdog = startWatchdog({
    readFrame: () => ask<{ frame: number }>({ type: 'mark' }).then((r) => r.frame),
    trackEnded: () => track.readyState === 'ended',
    onEnded: (reason) => void streamEnded(`${reason} (AudioContext ${ctx?.state})`),
  });
  const durability = await checkDurability(navigator.storage, true);
  return { ok: true, tabId: armedTabId, sampleRate: ctx.sampleRate, startupMs, durability, recording: rec?.phase === 'in' };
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
}

async function status() {
  return {
    ok: true,
    armed: !!ctx,
    tabId: armedTabId,
    sampleRate: ctx?.sampleRate,
    recording: take ? { startedAt: take.startedAt, name: take.name, maxSeconds: take.maxSeconds } : undefined,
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

function record(m: TakeOpts) {
  return serial(async () => {
    if (!ctx) return { ok: false, phase: 'not-armed' };
    if (take) return { ok: true, phase: 'already-recording' };
    const maxSeconds = m.maxSeconds && m.maxSeconds > 0 ? Math.min(m.maxSeconds, MAX_SECONDS) : MAX_SECONDS;
    const r = await ask<{ frame: number }>({ type: 'rec-start', maxFrames: Math.round(maxSeconds * ctx.sampleRate) });
    take = { name: m.name, at_beats: m.at_beats, startedAt: Date.now(), maxSeconds };
    // The 5:00 cap: stop and send as normal, with the note (§5). The worklet also stops writing at the cap.
    take.timer = setTimeout(() => void endTake('MAX_LENGTH').then((t) => toBackground({ type: 'take', take: t })), maxSeconds * 1000 + 50);
    return { ok: true, phase: 'in', frame: r.frame };
  });
}

function endTake(notice?: string) {
  return serial(async () => {
    if (!ctx || !take) return { ok: false, phase: 'not-recording' };
    const t = take;
    if (t.timer) clearTimeout(t.timer);
    const r = await guardCapture('hotkey', () => saveTake(t, notice));
    if ('code' in r && r.phase === 'failed') {
      void log('error', r.code, { error: r.error });
      return { ...r, message: `The take was NOT saved (${r.error}).` };
    }
    return r;
  });
}

async function saveTake(t: NonNullable<typeof take>, notice: string | undefined) {
  const sr = ctx!.sampleRate;
  const r = await ask<{ chunks: Int16Array<ArrayBuffer>[]; frames: number; peak: number }>({ type: 'rec-stop' }, RING_READ_TIMEOUT_MS);
  take = undefined; // the worklet has handed the take over; a later failure must not leave it "recording"
  const wav = new Blob([wavHeader(r.frames, 2, sr, 16), ...r.chunks], { type: 'audio/wav' });
  const now = Date.now();
  const rec: DropRecord = {
    id: uuidv7(),
    name: t.name,
    state: 'waiting',
    created_at: now,
    updated_at: now,
    at_beats: t.at_beats,
    seconds: r.frames / sr,
    peak: r.peak,
    bytes: wav.size,
    sample_rate: sr,
    attempts: 0,
    notice: notice ?? (r.frames >= Math.round(t.maxSeconds * sr) ? 'MAX_LENGTH' : undefined),
  };
  await putDrop(rec, wav); // durable BEFORE any send
  return { ok: true, phase: 'out', drop: rec };
}

async function regionWav(id: string) {
  const rec = await getDrop(id);
  const wav = await getAudio(id);
  if (!rec || !wav) return { ok: false, error: 'take not in the outbox any more' };
  const blob = wav instanceof Blob ? wav : new Blob([wav], { type: 'audio/wav' });
  const url = URL.createObjectURL(blob);
  blobUrls.push(url);
  while (blobUrls.length > 8) URL.revokeObjectURL(blobUrls.shift()!);
  return { ok: true, url, bytes: blob.size, name: rec.name };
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
        return endTake();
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
