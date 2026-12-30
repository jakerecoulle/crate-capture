// Service worker, v2 "Drop it in Live" (draft-pragmatist §2, A1–A2).
// - Record / Stop: the popup button, the ⌃⇧S `mark` command (active tab; arms it on first press), or the
//   global command (armed tab only). A take ends at 5:00 on its own (the offscreen timer).
// - Every take lands in the v2 outbox first (lib/drops), then goes to the device (lib/drop-client).
//   Refused → waiting ("Drop in"); retryable error → failed (Retry); takes older than 10 min never auto-send.
// - All capture state lives in the offscreen document; this worker may be killed at any time.
import { discardDrop, getAudio, getDrop, isStale, listDrops, sweep, transition, type DropRecord } from '../lib/drops';
import { DEFAULT_DEVICE, getStatus, sendDrop, validDeviceBase, type LiveStatus, type Progress, type SendOutcome } from '../lib/drop-client';
import { barOf, COPY, errorCopy, STALE_MS } from '../lib/messages';
import type { ConnState, Phase, Snapshot } from '../lib/popup-state';
import type { MarkedWith } from '../lib/mark';
import { log } from '../lib/log';
import { tabLabel } from '../lib/input-guard';
import { updateOf } from '../lib/update-notice';

interface Current {
  id: string;
  phase: Phase;
  at: number;
}

const STATUS_FRESH_MS = 1500;
let lastStatus: { at: number; conn: ConnState; status?: LiveStatus } | undefined;
const inFlight = new Set<string>();
let failNextStreamId: string | undefined; // test hook

export default defineBackground(() => {
  async function deviceBase(): Promise<string> {
    const v = (await chrome.storage.local.get('deviceBase')).deviceBase as string | undefined;
    return v || DEFAULT_DEVICE;
  }

  // ---- offscreen ----
  async function hasOffscreen() {
    const c = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT] });
    return c.length > 0;
  }
  async function ensureOffscreen() {
    if (await hasOffscreen()) return;
    try {
      await chrome.offscreen.createDocument({
        url: '/offscreen.html',
        reasons: [chrome.offscreen.Reason.USER_MEDIA],
        justification: 'Record tab audio into a lossless ring buffer',
      });
    } catch (e) {
      if (!(await hasOffscreen())) throw e;
    }
  }
  async function toOffscreen<T = any>(msg: Record<string, unknown>): Promise<T> {
    for (let i = 0; i < 40; i++) {
      try {
        const r = await chrome.runtime.sendMessage({ target: 'offscreen', ...msg });
        if (r !== undefined) return r as T;
      } catch (e) {
        if (i === 39) throw e;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('offscreen did not answer');
  }
  async function capState(): Promise<{ armed: boolean; tabId?: number; recording?: { startedAt: number; name: string } }> {
    if (!(await hasOffscreen())) return { armed: false };
    return toOffscreen({ type: 'ping' });
  }

  // ---- device status ----
  let statusSeq = 0;
  async function refreshStatus(force = false) {
    if (!force && lastStatus && Date.now() - lastStatus.at < STATUS_FRESH_MS) return lastStatus;
    const seq = ++statusSeq;
    const r = await getStatus(await deviceBase());
    if (seq !== statusSeq && lastStatus) return lastStatus; // a newer check started: it decides
    const conn: ConnState = r.ok ? 'ready' : r.code === 'API_MISMATCH' ? 'api' : r.code === 'FORBIDDEN' ? 'forbidden' : 'offline';
    lastStatus = { at: Date.now(), conn, status: r.ok ? r.status : undefined };
    return lastStatus;
  }

  // ---- current take (what the popup shows) ----
  async function setCurrent(c: Current | undefined) {
    if (c) await chrome.storage.local.set({ current: c });
    else await chrome.storage.local.remove('current');
    await renderBadge();
  }
  /** A send's progress shows only while that take is the one on screen: a late answer for an older
   *  take never replaces a newer take's state. */
  let currentChain: Promise<unknown> = Promise.resolve();
  function updateCurrent(id: string, phase: Phase) {
    const run = currentChain.then(async () => {
      const cur = await getCurrent();
      if (cur?.id === id) await setCurrent({ id, phase, at: Date.now() });
      else await renderBadge();
    });
    currentChain = run.catch(() => undefined);
    return run;
  }
  async function getCurrent(): Promise<Current | undefined> {
    return (await chrome.storage.local.get('current')).current as Current | undefined;
  }

  // ---- badge ----
  async function renderBadge() {
    try {
      const st = await capState().catch(() => ({ armed: false }) as Awaited<ReturnType<typeof capState>>);
      const cur = await getCurrent();
      const waiting = (await pendingDrops()).length;
      let text = '';
      let color = '#5A5F69';
      if (st.recording) [text, color] = ['REC', '#F0717A'];
      else if (cur && (cur.phase === 'sending' || cur.phase === 'placing')) [text, color] = ['…', '#FFB21E'];
      else if (cur?.phase === 'error' || cur?.phase === 'landed') [text, color] = ['!', '#F0717A'];
      else if (waiting) [text, color] = [String(waiting), '#FFB21E'];
      await chrome.action.setBadgeText({ text });
      await chrome.action.setBadgeBackgroundColor({ color });
    } catch (e) {
      await log('warn', 'badge render failed', { error: String(e) });
    }
  }

  // ---- arm / record / stop ----
  /** Takes that never reached Live and can still be sent: "N clips waiting · Drop in" (review B2). */
  async function pendingDrops() {
    return (await listDrops()).filter((r) => r.state === 'waiting' || r.state === 'failed');
  }
  /** Takes that never reached Live and can't be re-sent (SILENT, BAD_AUDIO…): kept until saved or discarded (B1). */
  async function keptDrops() {
    return listDrops('final');
  }

  async function arm(tabId: number, record?: Record<string, unknown>) {
    const cur = await capState().catch(() => undefined);
    if (cur?.armed && cur.tabId === tabId) return { ok: true, already: true };
    if (failNextStreamId) {
      const m = failNextStreamId;
      failNextStreamId = undefined;
      return { ok: false, error: m };
    }
    try {
      const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
      await ensureOffscreen();
      const info = await toOffscreen({ type: 'start', streamId, tabId, record });
      if (!info.ok) throw new Error(info.error);
      await log('info', 'armed', { tabId, sampleRate: info.sampleRate });
      return info;
    } catch (e) {
      const error = String((e as Error)?.message ?? e);
      await log('error', 'arm failed', { tabId, error });
      return { ok: false, error };
    }
  }

  function takeName(tab?: chrome.tabs.Tab): string {
    const t = (tab?.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (t) return t;
    const d = new Date();
    return `Chrome ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  async function record(tabId: number, via: MarkedWith) {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    // The song position at Record (D4): a local GET, refused at once when Live is closed.
    const s = await refreshStatus(true);
    const live = s.status?.live;
    const at_beats = live?.playing && typeof live.song_beats === 'number' ? live.song_beats : undefined;
    const maxSeconds = Number((await chrome.storage.local.get('testMaxSeconds')).testMaxSeconds) || undefined;
    const opts = { via, name: takeName(tab), at_beats, maxSeconds };
    // First press on an unarmed tab: the offscreen doc starts the take as soon as the worklet exists (m5).
    const a = await arm(tabId, opts);
    if (!a.ok) {
      await setFailure('CAPTURE_FAILED', `Couldn't record ${tabLabel(tab)}: ${a.error}`);
      return a;
    }
    const r = a.already ? await toOffscreen({ type: 'record', ...opts }) : { ok: a.recording, phase: a.recording ? 'in' : 'not-armed' };
    if (r.phase === 'in') {
      await setCurrent(undefined);
      await log('info', 'record', { tabId, via, at_beats });
    }
    return r;
  }

  async function stop(via: MarkedWith) {
    const r = await toOffscreen({ type: 'end', via });
    await afterTake(r);
    return r;
  }

  async function afterTake(r: any) {
    if (r?.phase === 'failed') return setFailure(r.code ?? 'CAPTURE_FAILED', r.message ?? 'The take was not saved.');
    if (r?.phase !== 'out') return renderBadge();
    const d = r.drop as DropRecord;
    await log('info', 'take saved', { capture_id: d.id, seconds: d.seconds, notice: d.notice });
    await setCurrent({ id: d.id, phase: 'sending', at: Date.now() });
    void deliver(d.id, false);
  }

  /** A failure with no drop behind it (arm/capture): shown as an error with its message. */
  async function setFailure(code: string, message: string) {
    await chrome.storage.local.set({ failure: { code, message, at: Date.now() } });
    await setCurrent({ id: '', phase: 'error', at: Date.now() });
    await log('error', code, { message });
  }

  async function toggle(tabId: number | undefined, via: MarkedWith) {
    const st = await capState();
    if (st.recording) return stop(via);
    if (tabId === undefined) return { ok: false, error: 'no tab' };
    return record(tabId, via);
  }

  // ---- delivery ----
  async function deliver(id: string, manual: boolean): Promise<SendOutcome | undefined> {
    if (inFlight.has(id)) return undefined;
    inFlight.add(id);
    try {
      const rec = await getDrop(id);
      if (!rec || !['waiting', 'failed'].includes(rec.state)) return undefined;
      if (!manual && isStale(rec, Date.now(), STALE_MS)) return undefined; // D5: waits for "Drop in"
      const wav = await getAudio(id);
      if (!wav) {
        await transition(id, ['waiting', 'failed'], 'final', { error: { code: 'AUDIO_MISSING', message: 'the audio is no longer in the outbox' } });
        return undefined;
      }
      // m7: only the caller that wins the compare-and-set sends.
      if (!(await transition(id, ['waiting', 'failed'], 'sending', { attempts: rec.attempts + 1 }))) return undefined;
      if (manual) await setCurrent({ id, phase: 'sending', at: Date.now() });
      else await updateCurrent(id, 'sending');
      const out = await sendDrop(await deviceBase(), { id, name: rec.name, at_beats: rec.at_beats }, wav, {
        onProgress: (p: Progress) => void updateCurrent(id, p),
      });
      const now = Date.now();
      switch (out.kind) {
        case 'placed':
          await transition(id, ['sending'], 'placed', { result: out.result, error: undefined });
          await updateCurrent(id, 'placed');
          break;
        case 'landed':
          await transition(id, ['sending'], 'placed', { result: out.result, error: out.error });
          await updateCurrent(id, 'landed');
          break;
        case 'offline':
          lastStatus = { at: now, conn: 'offline' };
          await transition(id, ['sending'], 'waiting', { error: out.error });
          await updateCurrent(id, 'waiting');
          break;
        case 'error': {
          const retry = errorCopy(out.error.code).retry;
          await transition(id, ['sending'], retry ? 'failed' : 'final', { error: out.error });
          await updateCurrent(id, 'error');
          break;
        }
      }
      await log(out.kind === 'placed' ? 'info' : 'warn', `drop ${out.kind}`, { capture_id: id, ...('error' in out ? { error: out.error } : {}) });
      return out;
    } finally {
      inFlight.delete(id);
    }
  }

  /** "Drop in": every waiting take, oldest first (stale ones included: the click is the consent). */
  async function dropIn() {
    const out = [];
    for (const r of await pendingDrops()) out.push(await deliver(r.id, true));
    return { ok: true, sent: out.length };
  }

  /** Worker start: a take left in 'sending' (worker killed mid-send) is re-sent; X-Drop-Id makes it safe. */
  async function resume() {
    await sweep().catch(() => 0);
    for (const r of await listDrops('sending')) {
      await transition(r.id, ['sending'], 'waiting');
      void deliver(r.id, false);
    }
    await renderBadge();
  }

  // ---- popup snapshot ----
  async function snapshot(): Promise<Snapshot & { failure?: { code: string; message: string } }> {
    const [st, s, cur, waitingList, kept] = await Promise.all([capState().catch(() => ({ armed: false }) as any), refreshStatus(), getCurrent(), pendingDrops(), keptDrops()]);
    const hotkey = (await chrome.commands.getAll().catch(() => [] as chrome.commands.Command[])).find((c) => c.name === 'mark')?.shortcut ?? '';
    const snap: Snapshot & { failure?: { code: string; message: string } } = {
      conn: s.conn,
      waiting: waitingList.length,
      kept: kept.length,
      hotkey,
    };
    const update = updateOf(s.status?.update);
    if (update) snap.update = update;
    const live = s.status?.live;
    if (live) snap.live = { tempo: live.tempo, playing: live.playing, bar: live.playhead_bar ?? (typeof live.song_beats === 'number' ? barOf(live.song_beats, live.sig) : undefined) };
    if (st.recording) {
      const lv = await toOffscreen({ type: 'level' }).catch(() => ({ peak: 0, quietMs: 0 }));
      snap.recording = { startedAt: st.recording.startedAt, level: lv.peak ?? 0, quietMs: lv.quietMs ?? 0, tab: st.recording.name };
    }
    if (cur?.id) {
      const rec = await getDrop(cur.id);
      if (rec) snap.current = { id: rec.id, phase: cur.phase, name: rec.name, seconds: rec.seconds, at: cur.at, result: rec.result, error: rec.error, notice: noticeText(rec.notice) };
    } else if (cur?.phase === 'error') {
      const f = (await chrome.storage.local.get('failure')).failure as { code: string; message: string } | undefined;
      if (f) snap.current = { id: '', phase: 'error', name: '', seconds: 0, at: cur.at, error: { code: f.code, message: f.message } };
    }
    return snap;
  }

  function noticeText(n?: string) {
    if (n === 'MAX_LENGTH') return COPY.maxLength;
    if (n === 'STREAM_ENDED') return COPY.streamEnded;
    return undefined;
  }

  async function saveWav(id?: string) {
    const target = id || (await getCurrent())?.id;
    if (!target) return { ok: false, error: 'no take' };
    await ensureOffscreen();
    const r = await toOffscreen({ type: 'regionWav', id: target });
    if (!r.ok) return r;
    const safe = String(r.name || target).replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').slice(0, 100);
    const downloadId = await chrome.downloads.download({ url: r.url, filename: `crate-capture/${safe}.wav`, conflictAction: 'uniquify' });
    return { ok: true, downloadId, bytes: r.bytes };
  }

  async function retry(id?: string) {
    const target = id || (await getCurrent())?.id;
    if (!target) return { ok: false };
    const rec = await getDrop(target);
    if (rec?.state === 'failed' || rec?.state === 'waiting') return { ok: true, outcome: await deliver(target, true) };
    return { ok: false, error: `take is ${rec?.state ?? 'gone'}` };
  }

  // ---- events ----
  void resume().catch((e) => log('error', 'resume failed', { error: String(e) }));

  chrome.commands.onCommand.addListener(async (command, tab) => {
    try {
      if (command === 'mark') await toggle(tab?.id, 'hotkey');
      else if (command === 'global-mark') {
        const st = await capState();
        if (st.recording) await stop('global_hotkey');
        else if (st.armed) await record(st.tabId!, 'global_hotkey');
      }
    } catch (e) {
      await setFailure('CAPTURE_FAILED', `${command}: ${String((e as Error)?.message ?? e)}`);
    }
  });

  chrome.tabs.onRemoved.addListener(async (tabId) => {
    const st = await capState().catch(() => undefined);
    // A recording tab that closes ends its stream; the offscreen doc keeps the take (stream-ended).
    if (st?.armed && st.tabId === tabId && !st.recording) await toOffscreen({ type: 'stop' });
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.target !== 'background') return false;
    (async () => {
      switch (msg.type) {
        case 'take': // the 5:00 cap ended a take on its own
          await afterTake(msg.take);
          return { ok: true };
        case 'stream-ended':
          if (msg.take?.phase === 'out') await afterTake(msg.take);
          else if (msg.take) await setFailure('STREAM_ENDED', String(msg.take.message ?? msg.reason));
          return { ok: true };
        case 'snapshot':
          return snapshot();
        case 'record': {
          const tabId = msg.tabId ?? (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
          return toggle(tabId, 'popup');
        }
        case 'stop':
          return stop('popup');
        case 'dropin':
          return dropIn();
        case 'retry':
          return retry(msg.id);
        case 'save':
          return saveWav(msg.id);
        case 'dismiss':
          await setCurrent(undefined);
          return { ok: true };
        case 'discard': {
          // Only a take that never reached Live and can't be re-sent; the user clicked Discard.
          const cur = await getCurrent();
          const rec = cur?.id ? await getDrop(cur.id) : undefined;
          if (rec?.state === 'final') await discardDrop(rec.id);
          await setCurrent(undefined);
          return { ok: true };
        }
        case 'review': {
          // "N takes didn't reach Live · Review": show the oldest kept take with Save WAV / Discard.
          const [k] = await keptDrops();
          if (k) await setCurrent({ id: k.id, phase: 'error', at: Date.now() });
          return { ok: !!k };
        }
        case 'tryagain':
          await refreshStatus(true);
          return { ok: true };
        case 'settings': {
          if (msg.deviceBase !== undefined) {
            const ok = validDeviceBase(msg.deviceBase);
            if (!ok) return { ok: false, error: 'The device URL must be http://127.0.0.1:<port>.' };
            await chrome.storage.local.set({ deviceBase: ok });
            lastStatus = undefined;
          }
          return { ok: true, deviceBase: await deviceBase() };
        }
        default:
          return { ok: false, error: `unknown ${msg.type}` };
      }
    })().then(sendResponse, (e) => sendResponse({ ok: false, error: String(e?.message ?? e) }));
    return true;
  });

  // Test hooks, driven by Playwright through the service worker.
  Object.assign(globalThis, {
    __cc: {
      arm,
      record: (tabId: number) => record(tabId, 'hotkey'),
      stop: () => stop('hotkey'),
      toggle: (tabId: number) => toggle(tabId, 'hotkey'),
      hotkey: (tabId: number) => chrome.tabs.get(tabId).then((t) => toggle(t.id, 'hotkey')),
      snapshot,
      drops: () => listDrops(),
      deliver: (id: string) => deliver(id, false),
      dropIn,
      retry,
      saveWav,
      setDevice: async (url: string) => {
        await chrome.storage.local.set({ deviceBase: url });
        lastStatus = undefined;
      },
      setMaxSeconds: (s: number) => chrome.storage.local.set({ testMaxSeconds: s }),
      testSource: (mode: string, freq?: number, amp?: number) => toOffscreen({ type: 'test-source', mode, freq, amp }),
      endTrack: () => toOffscreen({ type: 'test-end-track' }),
      failNextArm: (m: string) => void (failNextStreamId = m),
      ageDrop: async (id: string, ms: number) => {
        const r = await getDrop(id);
        if (r) await transition(id, [r.state], r.state, { created_at: r.created_at - ms });
      },
      capState,
      renderBadge,
      clearDrops: async () => {
        for (const d of await listDrops()) await discardDrop(d.id);
        await setCurrent(undefined);
      },
    },
  });
});
