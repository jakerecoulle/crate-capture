// Offscreen document: tab stream → AudioContext (playback + ring worklet) → WAV on mark out.
import { encodeWav } from '../../lib/wav';

const RING_SECONDS = 180;

let ctx: AudioContext | undefined;
let node: AudioWorkletNode | undefined;
let stream: MediaStream | undefined;
let inMark: { frame: number; swTime: number } | undefined;
let seq = 0;
const pending = new Map<number, (v: any) => void>();
let lastBlobUrls: string[] = [];
let ingestUrl: string | undefined;

function ask<T = any>(msg: Record<string, unknown>, transfer: Transferable[] = []): Promise<T> {
  const id = ++seq;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    node!.port.postMessage({ ...msg, id }, transfer);
  });
}

async function start(streamId: string) {
  stop();
  stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      // Chrome-specific constraints for tab capture.
      mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId },
    } as any,
    video: false,
  });
  ctx = new AudioContext(); // default = output device rate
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
  src.connect(ctx.destination); // keep the tab audible (capture mutes it)
  src.connect(node);
  const track = stream.getAudioTracks()[0];
  return {
    ok: true,
    contextSampleRate: ctx.sampleRate,
    baseLatency: ctx.baseLatency,
    trackSettings: track.getSettings(),
    ringSeconds: RING_SECONDS,
  };
}

function stop() {
  stream?.getTracks().forEach((t) => t.stop());
  void ctx?.close();
  ctx = undefined;
  node = undefined;
  stream = undefined;
  inMark = undefined;
}

async function mark(swTime: number) {
  if (!node || !ctx) return { phase: 'not-armed' };
  const m = await ask<{ frame: number }>({ type: 'mark' });
  if (!inMark) {
    inMark = { frame: m.frame, swTime };
    return { phase: 'in', frame: m.frame, sampleRate: ctx.sampleRate };
  }
  const t0 = performance.now();
  const { frame: inFrame, swTime: inSwTime } = inMark;
  inMark = undefined;
  const r = await ask<{ start: number; end: number; channels: Float32Array[]; emptyQuanta: number }>({
    type: 'read',
    start: inFrame,
    end: m.frame,
  });
  const sr = ctx.sampleRate;
  const wav16 = encodeWav(r.channels, sr, 16);
  const wav24 = encodeWav(r.channels, sr, 24);
  const encodeMs = performance.now() - t0;
  lastBlobUrls.forEach((u) => URL.revokeObjectURL(u));
  const urls = {
    16: URL.createObjectURL(new Blob([wav16], { type: 'audio/wav' })),
    24: URL.createObjectURL(new Blob([wav24], { type: 'audio/wav' })),
  };
  lastBlobUrls = Object.values(urls);
  let ingest: unknown;
  if (ingestUrl) {
    // Local-network probe from the offscreen document with a real payload.
    try {
      const res = await fetch(ingestUrl, { method: 'POST', body: wav24, headers: { 'content-type': 'audio/wav' } });
      ingest = { ok: res.ok, status: res.status, body: await res.text() };
    } catch (e) {
      ingest = { ok: false, error: String(e) };
    }
  }
  let peak = 0;
  for (const ch of r.channels) for (let i = 0; i < ch.length; i++) peak = Math.max(peak, Math.abs(ch[i]));
  return {
    phase: 'out',
    inFrame,
    outFrame: m.frame,
    frames: r.end - r.start,
    clampedStart: r.start !== inFrame,
    sampleRate: sr,
    seconds: (r.end - r.start) / sr,
    swSpanMs: swTime - inSwTime,
    peak,
    emptyQuanta: r.emptyQuanta,
    bytes: { 16: wav16.byteLength, 24: wav24.byteLength },
    encodeMs,
    urls,
    ingest,
  };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target !== 'offscreen') return false;
  (async () => {
    switch (msg.type) {
      case 'start':
        return start(msg.streamId);
      case 'mark':
        return mark(msg.swTime);
      case 'setIngest':
        ingestUrl = msg.url;
        return { ok: true };
      case 'stop':
        stop();
        return { ok: true };
      case 'ping':
        return { ok: true, armed: !!ctx, sampleRate: ctx?.sampleRate, state: ctx?.state };
      default:
        return { ok: false, error: `unknown ${msg.type}` };
    }
  })()
    .then(sendResponse)
    .catch((e) => sendResponse({ ok: false, error: String(e?.message ?? e) }));
  return true;
});
