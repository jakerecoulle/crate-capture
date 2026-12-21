// Service worker (F3 minimal; F9 extends it with the badge from /status, review list and settings).
// - Arm: popup "Arm" button, or ⌥⇧S on an unarmed tab (arms and marks in).
// - Marks: ⌥⇧S toggles in/out; the global ⌘⇧9 / Ctrl+Shift+9 toggles on the armed tab; "last-30".
// - Upload: drains the IndexedDB outbox in order to POST /v1/captures; retries on a 1-min alarm.
// - SILENT_CAPTURE (region peak exactly 0): red badge + system notification here; uploaded with
//   capture_health.peak so the service inserts it red and never analyses it. tab_muted is only recorded:
//   muting a tab does not silence tab capture (F3 bench).
// All capture state lives in the offscreen document; this worker may be killed at any time.
import { classifyResponse, claimNext, getAudio, listRecords, sweep, transition, type OutboxRecord } from '../lib/outbox';
import { isTimelineMessage, type TimelineMessage } from '../lib/meta';
import { isNewer } from '../lib/timeline-send';
import type { MarkedWith } from '../lib/mark';
import { log } from '../lib/log';
import { HEALTHY, nextUploadHealth, SERVICE_UNREACHABLE, UNREACHABLE_AFTER, type UploadHealth } from '../lib/upload-health';

const DEFAULT_SERVICE = 'http://127.0.0.1:47823';
const ALARM = 'outbox';
const RED = '#FF3636';
const timelineChains = new Map<number, Promise<unknown>>();

type ArmVia = 'popup' | 'hotkey' | 'action' | 'test';

interface Status {
  ok: boolean;
  armed: boolean;
  tabId?: number;
  inMark?: { frame: number; at: number; via: MarkedWith };
  sampleRate?: number;
  tabMuted?: boolean;
}

/** The latest capture-path failure (red in the popup until the next good capture). */
export interface LastAlert {
  code: string; // CAPTURE_SAVE_FAILED | STORAGE_QUOTA | CAPTURE_STREAM_ENDED | CAPTURE_FAILED
  message: string;
  at: number;
}

export interface LastCapture {
  capture_id: string;
  state: OutboxRecord['state'];
  seconds: number;
  peak: number;
  marked_with: MarkedWith;
  at: number;
  error?: { code: string; message: string };
  alert?: { code: string; message: string };
}

export default defineBackground(() => {
  let draining: Promise<void> | undefined;

  async function serviceBase(): Promise<string> {
    const v = (await chrome.storage.local.get('serviceBase')).serviceBase as string | undefined;
    return (v || DEFAULT_SERVICE).replace(/\/$/, '');
  }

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
      // Two callers racing: the second createDocument fails with "Only a single offscreen document".
      if (!(await hasOffscreen())) throw e;
    }
  }

  async function toOffscreen<T = any>(msg: Record<string, unknown>): Promise<T> {
    // The offscreen listener may not be registered the instant createDocument resolves.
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

  async function status(): Promise<Status> {
    if (!(await hasOffscreen())) return { ok: true, armed: false };
    return toOffscreen<Status>({ type: 'ping' });
  }

  async function setBadge(text: string, color?: string) {
    await chrome.action.setBadgeText({ text });
    if (color) await chrome.action.setBadgeBackgroundColor({ color });
  }

  async function notify(id: string, title: string, message: string) {
    try {
      await chrome.notifications.create(id, {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('/icon-128.png'),
        title,
        message,
        priority: 2,
        requireInteraction: true,
      });
    } catch (e) {
      await log('error', 'notification failed', { error: String(e) });
    }
  }

  async function arm(tabId: number, via: ArmVia) {
    const t0 = Date.now();
    try {
      // Re-arm: release the current capture first; Chrome refuses a second stream for a captured tab.
      if (await hasOffscreen()) await toOffscreen({ type: 'stop' });
      const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
      await ensureOffscreen();
      const tab = await chrome.tabs.get(tabId);
      const lastTrack = (await chrome.storage.session.get(`track:${tabId}`))[`track:${tabId}`] as TimelineMessage | undefined;
      const info = await toOffscreen({ type: 'start', streamId, tabId, muted: !!tab.mutedInfo?.muted, lastTrack });
      if (!info.ok) throw new Error(info.error);
      // M2: durability as the browser reports it (lib/storage checkDurability: persisted() + estimate()),
      // measured by the offscreen doc at arm. unlimitedStorage in the manifest is defence in depth only.
      await chrome.storage.local.set({ durability: info.durability ?? null });
      if (info.durability && !info.durability.durable) await log('warn', 'outbox storage is not durable', info.durability);
      await chrome.storage.local.remove('lastAlert');
      await setBadge('ON', '#555555');
      await log('info', `armed via ${via}`, { tabId, ms: Date.now() - t0, sampleRate: info.sampleRate, muted: !!tab.mutedInfo?.muted });
      return { ok: true, ...info, ms: Date.now() - t0 };
    } catch (e) {
      const error = String((e as Error)?.message ?? e);
      await log('error', `arm via ${via} failed`, { tabId, error });
      return { ok: false, error };
    }
  }

  async function disarm(reason: string) {
    if (await hasOffscreen()) await toOffscreen({ type: 'stop' });
    await setBadge('');
    await log('info', 'disarmed', { reason });
  }

  /** R1: every capture-path failure is red, named by a code, and notified. */
  async function raiseAlert(code: string, message: string) {
    const alert: LastAlert = { code, message, at: Date.now() };
    await chrome.storage.local.set({ lastAlert: alert });
    await setBadge('ERR', RED);
    await notify(`alert-${code}-${alert.at}`, `crate-capture: ${code}`, message);
    await log('error', code, { message });
  }

  /** SERVICE_UNREACHABLE after UNREACHABLE_AFTER consecutive retryable failures; cleared on the next answer. */
  async function trackServiceHealth(outcome: 'done' | 'pending' | 'dead') {
    const cur = ((await chrome.storage.local.get('uploadHealth')).uploadHealth as UploadHealth | undefined) ?? HEALTHY;
    const { health, action } = nextUploadHealth(cur, outcome);
    await chrome.storage.local.set({ uploadHealth: health });
    if (action === 'alert') {
      await raiseAlert(
        SERVICE_UNREACHABLE,
        `The crate-capture service did not accept uploads ${UNREACHABLE_AFTER} times in a row. Captures are kept and retried every minute. Is the service running?`,
      );
    } else if (action === 'clear') {
      const la = (await chrome.storage.local.get('lastAlert')).lastAlert as LastAlert | undefined;
      if (la?.code === SERVICE_UNREACHABLE) await chrome.storage.local.remove('lastAlert');
      if (outcome === 'done') await setBadge('ON', '#555555');
      await log('info', 'service reachable again', {});
    }
  }

  async function markOffsetMs(): Promise<number> {
    const v = Number((await chrome.storage.local.get('mark_offset_ms')).mark_offset_ms ?? 0);
    return Number.isFinite(v) ? v : 0;
  }

  async function afterOut(r: any) {
    if (r?.phase === 'failed') {
      await raiseAlert(
        r.code ?? 'CAPTURE_SAVE_FAILED',
        r.message ?? `Capture NOT saved (${r.error}).`,
      );
      return r;
    }
    if (r?.phase === 'ignored') await log('info', 'mark ignored', { reason: r.reason });
    if (!r?.ok || r.phase !== 'out') return r;
    await chrome.storage.local.remove('lastAlert');
    const last: LastCapture = {
      capture_id: r.capture_id,
      state: r.state,
      seconds: r.seconds,
      peak: r.peak,
      marked_with: r.marked_with,
      at: Date.now(),
      alert: r.alert,
    };
    await chrome.storage.local.set({ lastCapture: last });
    if (r.alert?.code === 'SILENT_CAPTURE') {
      // R1: loud and red. The red badge stays until the next capture replaces it.
      await setBadge('SIL', RED);
      await notify(`silent-${r.capture_id}`, 'crate-capture: SILENT CAPTURE', r.alert.message);
      await log('error', 'SILENT_CAPTURE', { capture_id: r.capture_id, peak: r.peak, tabMuted: r.tabMuted });
    } else {
      await setBadge('ON', '#555555');
      await log('info', 'captured', { capture_id: r.capture_id, seconds: r.seconds, marked_with: r.marked_with });
    }
    void drain();
    return r;
  }

  async function mark(via: MarkedWith) {
    const r = await toOffscreen({ type: 'mark', via, swTime: Date.now(), offsetMs: await markOffsetMs() });
    if (r.phase === 'in') {
      await setBadge('IN', '#3DC300');
      await log('info', 'mark in', { via, frame: r.frame });
      return r;
    }
    return afterOut(r);
  }

  async function last30() {
    return afterOut(await toOffscreen({ type: 'last30', swTime: Date.now(), offsetMs: await markOffsetMs() }));
  }

  /** ⌥⇧S on the focused tab. */
  async function onHotkey(tab?: chrome.tabs.Tab) {
    const st = await status();
    if (st.armed && (st.inMark || tab?.id === undefined || tab.id === st.tabId)) return mark('hotkey');
    // Not armed, or armed on another tab with no pending in mark: (re)arm this tab, then mark in.
    if (tab?.id === undefined) return log('warn', 'hotkey: no active tab');
    const a = await arm(tab.id, 'hotkey');
    if (!a.ok) return a;
    return mark('hotkey');
  }

  async function needArmed(what: string) {
    const st = await status();
    if (st.armed) return true;
    await notify('not-armed', 'crate-capture: no tab armed', `${what}: press ⌥⇧S in the Samplette tab first.`);
    return false;
  }

  async function upload(rec: OutboxRecord) {
    const wav = await getAudio(rec.capture_id);
    if (!wav) {
      await transition(rec.capture_id, 'uploading', 'dead', { last_error: { code: 'AUDIO_MISSING', message: 'audio not in IndexedDB' } });
      return;
    }
    const form = new FormData();
    form.append('meta', JSON.stringify(rec.meta));
    form.append('audio', new Blob([wav], { type: 'audio/wav' }), 'buffer.wav');
    let outcome: ReturnType<typeof classifyResponse>;
    try {
      const res = await fetch(`${await serviceBase()}/v1/captures`, { method: 'POST', body: form });
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        body = undefined;
      }
      outcome = classifyResponse(res.status, body);
    } catch (e) {
      outcome = classifyResponse('network', String(e));
    }
    const next = await transition(rec.capture_id, 'uploading', outcome.state, outcome.error ? { last_error: outcome.error } : {});
    await log(outcome.state === 'dead' ? 'error' : 'info', `upload → ${outcome.state}`, {
      capture_id: rec.capture_id,
      attempts: rec.attempts,
      error: outcome.error,
    });
    const last = (await chrome.storage.local.get('lastCapture')).lastCapture as LastCapture | undefined;
    if (next && last?.capture_id === rec.capture_id) {
      await chrome.storage.local.set({ lastCapture: { ...last, state: next.state, error: next.last_error } });
    }
    if (outcome.state === 'dead') {
      // Final (incl. 422): red badge, notification AND lastAlert, so the popup shows it.
      await raiseAlert(outcome.error?.code ?? 'UPLOAD_REJECTED', `Capture rejected by the service: ${outcome.error?.message}. The WAV stays available (Download WAV).`);
    }
    await trackServiceHealth(outcome.state);
    return outcome.state;
  }

  /** Upload every pending record, oldest first. Stops at the first retryable failure (keeps order). */
  function drain(): Promise<void> {
    draining ??= (async () => {
      try {
        await sweep();
        for (;;) {
          const rec = await claimNext();
          if (!rec) break;
          if ((await upload(rec)) === 'pending') break;
        }
      } finally {
        draining = undefined;
      }
    })();
    return draining;
  }

  async function download(captureId?: string, whole = false) {
    const id = captureId ?? ((await chrome.storage.local.get('lastCapture')).lastCapture as LastCapture | undefined)?.capture_id;
    if (!id) return { ok: false, error: 'no capture yet' };
    await ensureOffscreen();
    const r = await toOffscreen({ type: 'regionWav', capture_id: id, whole });
    if (!r.ok) return r;
    const downloadId = await chrome.downloads.download({
      url: r.url,
      filename: `crate-capture/${id}${whole ? '-buffer' : ''}.wav`,
      conflictAction: 'uniquify',
    });
    return { ok: true, downloadId, bytes: r.bytes };
  }

  async function outboxSummary() {
    const recs = await listRecords();
    const count = (s: string) => recs.filter((r) => r.state === s).length;
    return { pending: count('pending') + count('uploading'), dead: count('dead'), done: count('done') };
  }

  // ---- events ----
  chrome.runtime.onInstalled.addListener(() => void chrome.alarms.create(ALARM, { periodInMinutes: 1 }));
  chrome.runtime.onStartup.addListener(() => {
    void chrome.alarms.create(ALARM, { periodInMinutes: 1 });
    void drain();
  });
  chrome.alarms.onAlarm.addListener((a) => {
    if (a.name === ALARM) void drain();
  });

  chrome.commands.onCommand.addListener(async (command, tab) => {
    try {
      if (command === 'mark') await onHotkey(tab);
      else if (command === 'global-mark') {
        if (await needArmed('Global hotkey')) await mark('global_hotkey');
      } else if (command === 'last-30') {
        if (await needArmed('Save last 30 s')) await last30();
      }
    } catch (e) {
      await raiseAlert('CAPTURE_FAILED', `${command}: ${String((e as Error)?.message ?? e)}`);
    }
  });

  chrome.tabs.onRemoved.addListener(async (tabId) => {
    await chrome.storage.session.remove(`track:${tabId}`);
    const st = await status();
    if (st.armed && st.tabId === tabId) await disarm('armed tab closed');
  });

  chrome.tabs.onUpdated.addListener(async (tabId, change) => {
    if (!change.mutedInfo) return;
    const st = await status();
    if (!st.armed || st.tabId !== tabId) return;
    // Recorded as capture_health.tab_muted (informational); it does not silence the capture.
    await toOffscreen({ type: 'muted', muted: change.mutedInfo.muted });
  });

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg?.target === 'offscreen') return false;
    // Generic timeline handler: any content script may report track changes (F10 sends them on Samplette).
    if (isTimelineMessage(msg)) {
      const tabId = sender.tab?.id;
      if (tabId === undefined) return false;
      // F10 B4: one chain per tab so the seq check and the forward stay in order; stale seq is dropped.
      const run = (timelineChains.get(tabId) ?? Promise.resolve()).then(async () => {
        const key = `track:${tabId}`;
        const last = (await chrome.storage.session.get(key))[key] as TimelineMessage | undefined;
        if (!isNewer(last?.seq, msg.seq)) return { ok: true, dropped: 'stale_seq' };
        await chrome.storage.session.set({ [key]: msg });
        const st = await status();
        if (st.armed && st.tabId === tabId) return toOffscreen({ type: 'timeline', message: msg });
        return { ok: true, stored: true };
      });
      timelineChains.set(tabId, run.catch(() => undefined));
      run.then(sendResponse, (e) => sendResponse({ ok: false, error: String(e) }));
      return true;
    }
    if (msg?.target !== 'background') return false;
    (async () => {
      switch (msg.type) {
        case 'stream-ended':
          // M4: the offscreen doc already stopped the capture; tell the user loudly.
          await raiseAlert('CAPTURE_STREAM_ENDED', `Tab capture stopped (${msg.reason}). Re-arm with ⌥⇧S.`);
          return { ok: true };
        case 'arm':
          return arm(msg.tabId, 'popup');
        case 'mark': {
          const st = await status();
          if (!st.armed) return { ok: false, error: 'not armed' };
          return mark('popup');
        }
        case 'last30':
          if (!(await status()).armed) return { ok: false, error: 'not armed' };
          return last30();
        case 'disarm':
          await disarm('popup');
          return { ok: true };
        case 'download':
          return download(msg.capture_id, !!msg.whole);
        case 'status':
          return {
            ok: true,
            status: await status(),
            lastCapture: (await chrome.storage.local.get('lastCapture')).lastCapture,
            lastAlert: (await chrome.storage.local.get('lastAlert')).lastAlert,
            durability: (await chrome.storage.local.get('durability')).durability,
            outbox: await outboxSummary(),
          };
        default:
          return { ok: false, error: `unknown ${msg.type}` };
      }
    })().then(sendResponse, (e) => sendResponse({ ok: false, error: String(e?.message ?? e) }));
    return true;
  });

  // Test hooks, driven by Playwright through the service worker.
  Object.assign(globalThis, {
    __cc: {
      arm: (tabId: number) => arm(tabId, 'test'),
      hotkey: (tabId: number) => chrome.tabs.get(tabId).then(onHotkey),
      mark,
      last30,
      setMarkOffset: (ms: number) => chrome.storage.local.set({ mark_offset_ms: ms }),
      failNextPut: () => toOffscreen({ type: 'test-fail-next-put' }),
      endTrack: () => toOffscreen({ type: 'test-end-track' }),
      stallRing: () => toOffscreen({ type: 'test-stall-ring' }),
      status,
      drain,
      download,
      toOffscreen,
      outbox: () => listRecords(),
      setService: (url: string) => chrome.storage.local.set({ serviceBase: url }),
      // Simulates a content script's timeline message for the armed tab.
      timeline: async (tabId: number, message: TimelineMessage) => {
        await chrome.storage.session.set({ [`track:${tabId}`]: message });
        const st = await status();
        return st.armed && st.tabId === tabId ? toOffscreen({ type: 'timeline', message }) : { ok: true, stored: true };
      },
      setMuted: (tabId: number, muted: boolean) => chrome.tabs.update(tabId, { muted }),
    },
  });
});
