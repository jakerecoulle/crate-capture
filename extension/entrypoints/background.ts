// Service worker (F3 capture core; F9: uploader with dead letters, badge from /status, review list, settings).
// - Arm: popup "Arm" button, or ⌃⇧S on an unarmed tab (arms and marks in).
// - Marks: ⌃⇧S toggles in/out; the global ⌘⇧9 / Ctrl+Shift+9 toggles on the armed tab; "last-30".
// - Upload (F9, lib/uploader): drains the IndexedDB outbox in order to POST /v1/captures; retries on a
//   1-min alarm and as soon as the 30 s /v1/status poll answers. Dead letters: Download WAV / Retry.
// - Badge (F9, lib/badge): one renderer computed from state; precedence per wave2-rulings F9.
// - SILENT_CAPTURE (region peak exactly 0): red badge + system notification here; uploaded with
//   capture_health.peak so the service inserts it red and never analyses it. tab_muted is only recorded:
//   muting a tab does not silence tab capture (F3 bench).
// All capture state lives in the offscreen document; this worker may be killed at any time.
import { listRecords, putCapture, type OutboxRecord } from '../lib/outbox';
import { isTimelineMessage, type TimelineMessage } from '../lib/meta';
import { isNewer } from '../lib/timeline-send';
import type { MarkedWith } from '../lib/mark';
import { log } from '../lib/log';
import { SERVICE_UNREACHABLE } from '../lib/upload-health';
import { DEFAULT_SERVICE, listReviews, POLL_UNREACHABLE_AFTER, pollService, STATUS_UNAVAILABLE_AFTER, validServiceBase, type ServiceStatus } from '../lib/api';
import * as A from '../lib/alerts';
import type { AlertCode } from '../lib/alert-codes';
import { endCaptureSession, fillShortcut, shortcutText, type HistoryEntry } from '../lib/stale';
import { noInputAlert, noSound, tabLabel, type InputHealth } from '../lib/input-guard';

const STATUS_UNAVAILABLE: AlertCode = 'STATUS_UNAVAILABLE';
const ALERT_FAILED: AlertCode = 'ALERT_FAILED';
const CAPTURE_NO_INPUT: AlertCode = 'CAPTURE_NO_INPUT';
const CAPTURE_FAILED: AlertCode = 'CAPTURE_FAILED';
import { badgeFor, type Badge } from '../lib/badge';
import { createUploader, type KV, type Outcome } from '../lib/uploader';
import { encodeWav, sha256Hex } from '../lib/wav';
import { uuidv7 } from '../lib/uuidv7';
import type { CaptureMeta } from '../lib/meta';

const ALARM = 'outbox'; // upload retry, 1 min
const STATUS_ALARM = 'status'; // B1: /v1/status every 30 s (Chrome's minimum alarm period)
const POLL_MIN_GAP_MS = 10_000; // a worker wake-up polls at most this often
const timelineChains = new Map<number, Promise<unknown>>();
let notifyDelayMs = 0; // test hook: chrome.notifications.create takes this long
let failNextStreamId: string | undefined; // test hook: the next getMediaStreamId fails with this message

type ArmVia = 'popup' | 'hotkey' | 'action' | 'test';

interface Status {
  ok: boolean;
  armed: boolean;
  tabId?: number;
  inMark?: { frame: number; at: number; via: MarkedWith };
  sampleRate?: number;
  tabMuted?: boolean;
  input?: InputHealth;
  /** review B1: the armed tab's title and URL (tabs permission), for the popup and messages */
  tab?: { title?: string; url?: string; label: string };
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
  /** the cause is gone (healthy input since, or re-armed): shown as history, no SIL badge */
  alertStale?: boolean;
}

export default defineBackground(() => {
  const kv: KV = {
    get: async <T,>(key: string) => (await chrome.storage.local.get(key))[key] as T | undefined,
    set: (key: string, value: unknown) => chrome.storage.local.set({ [key]: value }),
  };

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
    const st = await toOffscreen<Status>({ type: 'ping' });
    if (st.armed && st.tabId !== undefined) {
      const t = await chrome.tabs.get(st.tabId).catch(() => undefined);
      st.tab = { title: t?.title, url: t?.url, label: tabLabel(t) };
    }
    return st;
  }

  /** The shortcut bound to 'mark' as Chrome shows it (e.g. ⌃⇧S), '' when none is bound. */
  async function boundShortcut(): Promise<string> {
    const c = (await chrome.commands.getAll().catch(() => [] as chrome.commands.Command[])).find((x) => x.name === 'mark');
    return c?.shortcut ?? '';
  }

  /** For messages: the bound shortcut, or how to set one (never a key that does nothing). */
  async function hotkey(): Promise<string> {
    return shortcutText(await boundShortcut());
  }

  /**
   * F3b follow-up: a worker start with no offscreen document means the extension was reloaded/updated or the
   * browser restarted: nothing is armed and the old capture session is gone. Its alerts (e.g. the
   * CAPTURE_STREAM_ENDED that a reload causes by design) move to grey history silently, and the last
   * capture's SILENT_CAPTURE becomes history. Never red for something that is not true now.
   */
  async function startupCleanup() {
    if (await hasOffscreen()) return; // the worker was only restarted; the capture session is still alive
    const cleared = await withAlerts(async (set) => {
      const hist = (await chrome.storage.local.get('alertHistory')).alertHistory as HistoryEntry[] | undefined;
      const r = endCaptureSession(set, hist, Date.now(), 'extension restarted: capture session ended');
      await chrome.storage.local.set({ alertHistory: r.history });
      return { set: r.set, out: r.cleared };
    });
    for (const code of cleared) await chrome.notifications.clear(`alert-${code}`).catch(() => undefined);
    await markSilentStale();
    await chrome.storage.local.remove('inputHealth');
    if (cleared.length) await log('info', 'startup: stale capture alerts moved to history', { cleared });
    await renderBadge();
  }

  // ---- badge: the only writer (test-plan R15). Renders are serialized so the last state wins. ----
  let badgeChain: Promise<unknown> = Promise.resolve();
  let lastBadge: Badge | undefined;

  async function badgeState() {
    const st = await status().catch(() => ({ ok: false, armed: false }) as Status);
    const got = await chrome.storage.local.get(['alerts', 'lastCapture', 'serviceStatus']);
    const ss = got.serviceStatus as ServiceStatus | undefined;
    const sum = await uploader.summary();
    const act = A.active(got.alerts as A.AlertSet | undefined);
    return badgeFor({
      armed: st.armed,
      inMark: !!st.inMark,
      noInput: !!st.armed && noSound(st.input),
      pending: sum.pending,
      dead: sum.deadUnacked,
      alert: act[0],
      alerts: act.length,
      silent: (got.lastCapture as LastCapture | undefined)?.alert?.code === 'SILENT_CAPTURE' && !(got.lastCapture as LastCapture).alertStale,
      review: ss?.needs_review,
      statusOk: !!ss?.ok,
      unreachable: !!ss && !ss.reachable && ss.failures > 0,
      calibrating: ss?.calibrating,
    });
  }

  function renderBadge(): Promise<Badge | undefined> {
    const run = badgeChain.then(async () => {
      try {
        const b = await badgeState();
        await chrome.action.setBadgeText({ text: b.text });
        await chrome.action.setBadgeBackgroundColor({ color: b.color });
        await chrome.action.setTitle({ title: b.title });
        lastBadge = b;
        return b;
      } catch (e) {
        await log('error', 'badge render failed', { error: String((e as Error)?.message ?? e) });
        return undefined;
      }
    });
    badgeChain = run;
    return run;
  }

  // ---- alert conditions (lib/alerts; review B1 ruling). Read-modify-write is serialized. ----
  let alertChain: Promise<unknown> = Promise.resolve();
  function withAlerts<T>(f: (set: A.AlertSet) => Promise<{ set: A.AlertSet; out: T }>): Promise<T> {
    const run = alertChain.then(async () => {
      const got = await chrome.storage.local.get(['alerts', 'lastAlert']);
      let cur = (got.alerts as A.AlertSet | undefined) ?? {};
      // Review N3: an F3-era lastAlert with no alert set yet becomes a capture condition (migrated once).
      const legacy = got.lastAlert as LastAlert | undefined;
      if (!got.alerts && legacy?.code) cur = A.raise({}, legacy.code, legacy.message, legacy.code === SERVICE_UNREACHABLE ? 'upload' : 'capture', legacy.at ?? Date.now()).set;
      const { set, out } = await f(cur);
      // 'lastAlert' mirrors the newest active condition (F3 shape, read by the popup and F3 tests).
      const m = A.mirror(set);
      await chrome.storage.local.set({ alerts: set });
      if (m) await chrome.storage.local.set({ lastAlert: m });
      else await chrome.storage.local.remove('lastAlert');
      return out;
    });
    alertChain = run.catch(() => undefined);
    return run;
  }

  /** Hold a condition. The notification goes out once, when it becomes active. */
  async function raise(code: string, rawMessage: string, source: A.AlertSource) {
    const message = fillShortcut(rawMessage, await boundShortcut());
    const notifyNow = await withAlerts(async (set) => {
      const r = A.raise(set, code, message, source, Date.now());
      return { set: r.set, out: r.notify };
    });
    // R1 badge race (CI: "?" instead of ERR after CAPTURE_STREAM_ENDED): the badge was rendered only AFTER the
    // desktop notification resolved, which can take a while; until then the badge kept the previous lower state
    // ("?", ON, REC) although the red condition was already stored. Render first, then notify.
    await renderBadge();
    if (notifyNow) {
      await log('error', code, { message, source });
      if (await notify(`alert-${code}`, `crate-capture: ${code}`, message)) await log('info', `notify ${code}`, { source });
    }
  }

  async function resolveAlert(code: string, source: A.AlertSource) {
    const cleared = await withAlerts(async (set) => {
      const r = A.resolve(set, code, source);
      return { set: r.set, out: r.cleared };
    });
    if (cleared) {
      await chrome.notifications.clear(`alert-${code}`).catch(() => undefined);
      await log('info', `alert cleared ${code}`, { source });
      await renderBadge();
    }
  }

  /** A re-arm or a good capture resolves capture-path alerts only (never SERVICE_UNREACHABLE: test-plan R02). */
  async function clearCaptureAlert() {
    const cleared = await withAlerts(async (set) => {
      const r = A.resolveSource(set, 'capture');
      return { set: r.set, out: r.cleared };
    });
    for (const code of cleared) await chrome.notifications.clear(`alert-${code}`).catch(() => undefined);
  }

  /** Dismiss hides the notification; the condition and the red badge stay until real recovery. */
  async function dismissAlert(code?: string) {
    await withAlerts(async (set) => {
      let s = set;
      for (const c of code ? [code] : Object.keys(set)) s = A.dismiss(s, c);
      return { set: s, out: undefined };
    });
    for (const c of code ? [code] : Object.keys(((await chrome.storage.local.get('alerts')).alerts as A.AlertSet) ?? {}))
      await chrome.notifications.clear(`alert-${c}`).catch(() => undefined);
    await renderBadge();
  }

  /**
   * Desktop notification. Never throws (test-plan R10): a failure is logged as ALERT_FAILED and kept as an
   * ALERT_FAILED condition (red badge, popup), so the alert is still visible without the notification.
   * A later successful notification clears it. Returns whether the notification was shown.
   */
  async function notify(id: string, title: string, message: string): Promise<boolean> {
    try {
      if (notifyDelayMs) await new Promise((r) => setTimeout(r, notifyDelayMs)); // test hook: a slow notification
      await chrome.notifications.create(id, {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('/icon-128.png'),
        title,
        message,
        priority: 2,
        requireInteraction: true,
      });
    } catch (e) {
      const error = String((e as Error)?.message ?? e);
      await log('error', ALERT_FAILED, { notification: id, title, error });
      try {
        // Recorded without a notification of its own (that would fail the same way).
        await withAlerts(async (set) => ({
          set: A.raise(set, ALERT_FAILED, `A desktop notification could not be shown (${error}): ${title}. Check Chrome's notification permission.`, 'notify', Date.now()).set,
          out: undefined,
        }));
        await renderBadge();
      } catch (e2) {
        await log('error', 'ALERT_FAILED not recorded', { error: String(e2) });
      }
      return false;
    }
    await resolveAlert(ALERT_FAILED, 'notify');
    return true;
  }

  async function arm(tabId: number, via: ArmVia) {
    const t0 = Date.now();
    let cur: Status | undefined;
    try {
      // Re-arm of the SAME tab: release its capture first (Chrome refuses a second stream for a captured tab).
      // Another tab: get its stream id first, so a tab that cannot be captured (chrome:// pages, no
      // permission) leaves the current capture armed instead of silently disarming it (F3b).
      cur = await status().catch(() => undefined);
      if (cur?.armed && cur.tabId === tabId) await toOffscreen({ type: 'stop' });
      if (failNextStreamId) {
        const m = failNextStreamId;
        failNextStreamId = undefined;
        throw new Error(m);
      }
      const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
      await ensureOffscreen();
      const tab = await chrome.tabs.get(tabId);
      const lastTrack = (await chrome.storage.session.get(`track:${tabId}`))[`track:${tabId}`] as TimelineMessage | undefined;
      const info = await toOffscreen({ type: 'start', streamId, tabId, muted: !!tab.mutedInfo?.muted, lastTrack });
      if (!info.ok) throw new Error(info.error);
      // M2: durability as the browser reports it (lib/storage checkDurability: persisted() + estimate()),
      // measured by the offscreen doc at arm. unlimitedStorage in the manifest is defence in depth only.
      await chrome.storage.local.set({ durability: info.durability ?? null, inputHealth: { tabId, at: Date.now(), ...(info.input ?? {}) } });
      if (info.durability && !info.durability.durable) await log('warn', 'outbox storage is not durable', info.durability);
      await clearCaptureAlert();
      await markSilentStale(); // a new capture session: the last capture's problem is history
      await renderBadge();
      await log('info', `armed via ${via}`, { tabId, ms: Date.now() - t0, sampleRate: info.sampleRate, muted: !!tab.mutedInfo?.muted });
      return { ok: true, ...info, ms: Date.now() - t0 };
    } catch (e) {
      const error = String((e as Error)?.message ?? e);
      // Review S1: say what happened to the tab that was armed before (the offscreen keeps it armed unless
      // the new capture got past getUserMedia).
      const after = await status().catch(() => undefined);
      const prev = cur?.armed && cur.tabId !== tabId ? cur : undefined;
      const previous = !prev
        ? ''
        : after?.armed && after.tabId === prev.tabId
          ? ` ${prev.tab?.label ?? 'The previously armed tab'} is still armed.`
          : ` The previously armed tab ${prev.tab?.label ?? ''} was disarmed: re-arm it (${await hotkey()} on it).`;
      await log('error', `arm via ${via} failed`, { tabId, error, previous });
      return { ok: false, error, previous };
    }
  }

  async function disarm(reason: string) {
    if (await hasOffscreen()) await toOffscreen({ type: 'stop' });
    await resolveAlert(CAPTURE_NO_INPUT, 'capture'); // nothing armed: no input to watch
    await renderBadge();
    await log('info', 'disarmed', { reason });
  }

  /** R1: every capture-path failure is red, named by a code, and notified (until a re-arm or a good capture). */
  async function raiseAlert(code: string, message: string) {
    await raise(code, message, 'capture');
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
    await clearCaptureAlert();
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
      await renderBadge();
      await notify(`silent-${r.capture_id}`, 'crate-capture: SILENT CAPTURE', r.alert.message);
      await log('error', 'SILENT_CAPTURE', { capture_id: r.capture_id, peak: r.peak, tabMuted: r.tabMuted });
    } else {
      await renderBadge();
      await log('info', 'captured', { capture_id: r.capture_id, seconds: r.seconds, marked_with: r.marked_with });
    }
    void uploader.drain();
    return r;
  }

  async function mark(via: MarkedWith) {
    const r = await toOffscreen({ type: 'mark', via, swTime: Date.now(), offsetMs: await markOffsetMs() });
    if (r.phase === 'in') {
      await renderBadge();
      await log('info', 'mark in', { via, frame: r.frame });
      return r;
    }
    return afterOut(r);
  }

  async function last30() {
    return afterOut(await toOffscreen({ type: 'last30', swTime: Date.now(), offsetMs: await markOffsetMs() }));
  }

  /** The mark shortcut (⌃⇧S) on the focused tab. */
  async function onHotkey(tab?: chrome.tabs.Tab) {
    const st = await status();
    if (st.armed && (st.inMark || tab?.id === undefined || tab.id === st.tabId)) return mark('hotkey');
    // Not armed, or armed on another tab with no pending in mark: (re)arm this tab, then mark in.
    if (tab?.id === undefined) return log('warn', 'hotkey: no active tab');
    const a = await arm(tab.id, 'hotkey');
    if (!a.ok) {
      // R1 (F3b): a hotkey that cannot arm this tab is red and notified, never a silent no-op.
      const k = await hotkey();
      await raiseAlert(CAPTURE_FAILED, `${k} could not arm ${tabLabel(tab)} (${a.error}).${a.previous ?? ''} Press ${k} on the tab that plays the sample.`);
      return a;
    }
    return mark('hotkey');
  }

  /**
   * F3b (R1): the offscreen document reports the input of the armed tab every 2 s while it is dead.
   * Red CAPTURE_NO_INPUT (badge + popup + notification) when the input has no channels, or when it is
   * silent >= 3 s while Chrome reports sound (in the armed tab or another one). Cleared when sound arrives,
   * on re-arm and on disarm.
   */
  async function onInputHealth(tabId: number, h: InputHealth) {
    const st = await status().catch(() => undefined);
    if (!st?.armed || st.tabId !== tabId) return { ok: true, stale: true };
    let audible: { armedTab: boolean; otherTabs: number; armedLabel?: string; otherLabels?: string[] } = { armedTab: false, otherTabs: 0 };
    if (h.no_input) {
      const tabs = await chrome.tabs.query({ audible: true }).catch(() => [] as chrome.tabs.Tab[]);
      const others = tabs.filter((t) => t.id !== tabId);
      audible = { armedTab: tabs.some((t) => t.id === tabId), otherTabs: others.length, armedLabel: st.tab?.label, otherLabels: others.map(tabLabel) };
    }
    await chrome.storage.local.set({ inputHealth: { tabId, at: Date.now(), audible, ...h } });
    // Review: a healthy input makes an earlier SILENT_CAPTURE history, not the current state.
    if (!h.no_input && h.sound_s > 0) await markSilentStale();
    const message = noInputAlert(h, audible, await hotkey());
    if (message) await raise(CAPTURE_NO_INPUT, message, 'capture');
    else await resolveAlert(CAPTURE_NO_INPUT, 'capture');
    await renderBadge(); // NO♪ / REC / ON follow the input
    return { ok: true, alert: !!message };
  }

  /** The last capture's SILENT_CAPTURE stops being the current state (badge SIL, red popup line). */
  async function markSilentStale() {
    const last = (await chrome.storage.local.get('lastCapture')).lastCapture as LastCapture | undefined;
    if (last?.alert?.code === 'SILENT_CAPTURE' && !last.alertStale) {
      await chrome.storage.local.set({ lastCapture: { ...last, alertStale: true } });
      await renderBadge();
    }
  }

  async function needArmed(what: string) {
    const st = await status();
    if (st.armed) return true;
    await notify('not-armed', 'crate-capture: no tab armed', `${what}: press ${await hotkey()} in the Samplette tab first.`);
    return false;
  }

  // ---- uploader (lib/uploader) ----
  async function changed(rec: OutboxRecord, outcome: Outcome) {
    const last = (await chrome.storage.local.get('lastCapture')).lastCapture as LastCapture | undefined;
    if (last?.capture_id === rec.capture_id) {
      await chrome.storage.local.set({ lastCapture: { ...last, state: rec.state, error: rec.last_error } });
    }
    await renderBadge();
  }

  const uploader = createUploader({
    kv,
    base: serviceBase,
    raise,
    resolve: resolveAlert,
    notify: async (code, message) => {
      await notify(`dead-${code}-${Date.now()}`, `crate-capture: capture rejected (${code})`, message);
      await log('error', code, { message });
    },
    changed,
    // B1: refresh the review count after the uploads are acked (once per drain, review nit).
    drained: async () => void (await poll(true)),
    log: async (level, msg, data) => void (await log(level, msg, data as Record<string, unknown>)),
  });
  const drain = () => uploader.drain();

  // ---- /v1/status poll (B1) ----
  let polling: Promise<ServiceStatus> | undefined;
  function poll(force = false): Promise<ServiceStatus> {
    // A forced poll (alarm, upload ack, settings change) must reflect the service as it is now: if a poll
    // started earlier (possibly against the old service URL) is in flight, run again after it.
    if (polling) return force ? polling.then(() => poll(true)) : polling;
    polling = (async () => {
      try {
        const prev = (await chrome.storage.local.get('serviceStatus')).serviceStatus as ServiceStatus | undefined;
        if (!force && prev && Date.now() - prev.at < POLL_MIN_GAP_MS) {
          await renderBadge();
          return prev;
        }
        const next = await pollService(await serviceBase(), prev);
        await chrome.storage.local.set({ serviceStatus: next });
        if (next.reachable) {
          await resolveAlert(SERVICE_UNREACHABLE, 'poll'); // real recovery: /health answered
        } else if (next.failures >= POLL_UNREACHABLE_AFTER) {
          // Re-asserted on every failed poll: an overwrite, a re-arm or a dismiss never hides it (review B1).
          await raise(
            SERVICE_UNREACHABLE,
            `The crate-capture service has not answered ${next.failures} health checks in a row (${next.error}). Review counts shown are the last known. Is the service running?`,
            'poll',
          );
        }
        // Review N1 ruling: /status failing while /health answers is its own condition; only a good /status clears it.
        if (next.ok) {
          await resolveAlert(STATUS_UNAVAILABLE, 'poll');
        } else if (next.reachable && next.statusFailures >= STATUS_UNAVAILABLE_AFTER) {
          const age = next.okAt ? `last updated ${Math.max(1, Math.round((next.at - next.okAt) / 60_000))} min ago` : 'never loaded';
          await raise(
            STATUS_UNAVAILABLE,
            `The service answers but its review counts failed ${next.statusFailures} times in a row (${next.error}). The badge count is stale (${age}).`,
            'poll',
          );
        }
        const pending = (await uploader.summary()).pending;
        // Review N2: a healthy service and an empty queue mean no upload is failing; drop a stale upload hold.
        if (next.reachable && pending === 0 && !uploader.isDraining()) await resolveAlert(SERVICE_UNREACHABLE, 'upload');
        // D2: the service answers again → deliver what is waiting now, not at the next 1-min alarm.
        if (next.ok && !uploader.isDraining() && pending > 0) void uploader.drain();
        await renderBadge();
        return next;
      } finally {
        polling = undefined;
      }
    })();
    return polling;
  }

  async function ensureAlarms() {
    // Idempotent at every worker start: onInstalled/onStartup alone can miss (test-plan R09).
    if (!(await chrome.alarms.get(ALARM))) await chrome.alarms.create(ALARM, { periodInMinutes: 1 });
    if (!(await chrome.alarms.get(STATUS_ALARM))) await chrome.alarms.create(STATUS_ALARM, { periodInMinutes: 0.5 });
  }

  async function getSettings() {
    const g = await chrome.storage.local.get(['serviceBase', 'mark_offset_ms']);
    return { serviceBase: (g.serviceBase as string | undefined) || DEFAULT_SERVICE, mark_offset_ms: Number(g.mark_offset_ms ?? 0) };
  }

  async function setSettings(v: { serviceBase?: string; mark_offset_ms?: number }) {
    const patch: Record<string, unknown> = {};
    if (v.serviceBase !== undefined) {
      const ok = validServiceBase(v.serviceBase);
      if (!ok) return { ok: false, error: 'The service URL must be http://127.0.0.1:<port> (the extension may only reach 127.0.0.1).' };
      patch.serviceBase = ok;
    }
    if (v.mark_offset_ms !== undefined) {
      const n = Number(v.mark_offset_ms);
      if (!Number.isInteger(n) || n < -500 || n > 500) return { ok: false, error: 'Mark offset must be a whole number of ms between -500 and 500.' };
      patch.mark_offset_ms = n;
    }
    await chrome.storage.local.set(patch);
    await log('info', 'settings changed', patch);
    if (patch.serviceBase) void poll(true);
    return { ok: true, settings: await getSettings() };
  }

  /** Test hook: put a synthetic capture in the outbox (no tab audio needed; e2e runs on CI). */
  async function injectCapture(opts: { seconds?: number; created_at?: number } = {}) {
    const sr = 8000;
    const seconds = opts.seconds ?? 1;
    const ch = new Float32Array(sr * seconds).map((_, i) => 0.5 * Math.sin((2 * Math.PI * 440 * i) / sr));
    const wav = encodeWav([ch, ch], sr, 24);
    const id = uuidv7();
    const at = opts.created_at ?? Date.now();
    const meta = {
      schema: 'capture-meta/1',
      capture_id: id,
      captured_at: new Date(at).toISOString(),
      client: { name: 'extension', version: '0.1.0-test' },
      audio: { sha256: await sha256Hex(wav), sample_rate: sr, channels: 2, format: 'pcm_s24le', frames: ch.length },
      region: { in_frame: 0, out_frame: ch.length, marked_with: 'hotkey' },
      timeline: [],
      capture_health: { dropped_quanta: 0, buffer_filled_s: seconds, playback_rate: 1, peak: 0.5, tab_muted: false, clamped_start: false, buffer_start_frame: 0, mark_latency_ms: 0 },
    } as unknown as CaptureMeta;
    await putCapture({ capture_id: id, state: 'pending', created_at: at, updated_at: at, attempts: 0, meta, peak: 0.5, tab_muted: false, bytes: wav.byteLength }, wav);
    return id;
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

  // ---- events ----
  chrome.runtime.onInstalled.addListener(() => void ensureAlarms());
  chrome.runtime.onStartup.addListener(() => void ensureAlarms());
  chrome.alarms.onAlarm.addListener((a) => {
    if (a.name === ALARM) void drain();
    else if (a.name === STATUS_ALARM) void poll(true);
  });
  // Every worker start (browser start, alarm, message, after a kill): alarms, pending uploads, badge.
  void ensureAlarms();
  const started = startupCleanup().catch((e) => log('error', 'startup cleanup failed', { error: String(e) }));
  void started.then(() => {
    void drain();
    void poll();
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
        case 'input-health':
          return onInputHealth(Number(msg.tabId), msg.health as InputHealth);
        case 'stream-ended':
          // M4: the offscreen doc already stopped the capture; tell the user loudly.
          await raiseAlert('CAPTURE_STREAM_ENDED', `Tab capture stopped (${msg.reason}). Re-arm with {shortcut}.`);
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
        case 'status': {
          const g = await chrome.storage.local.get(['lastCapture', 'lastAlert', 'alerts', 'durability', 'serviceStatus', 'inputHealth', 'alertHistory']);
          return {
            ok: true,
            status: await status(),
            lastCapture: g.lastCapture,
            lastAlert: g.lastAlert,
            alerts: A.active(g.alerts as A.AlertSet | undefined),
            durability: g.durability,
            inputHealth: g.inputHealth,
            alertHistory: g.alertHistory,
            service: g.serviceStatus,
            outbox: await uploader.summary(),
            badge: lastBadge,
            settings: await getSettings(),
          };
        }
        case 'retry':
          return uploader.retry(String(msg.capture_id));
        case 'acknowledge':
          await uploader.acknowledge(String(msg.capture_id));
          await renderBadge();
          return { ok: true };
        case 'dismissAlert':
          await dismissAlert(msg.code);
          return { ok: true };
        case 'retryNow':
          await drain();
          await poll(true);
          return { ok: true };
        case 'reviews':
          try {
            return { ok: true, items: await listReviews(await serviceBase()) };
          } catch (e) {
            return { ok: false, error: String((e as Error)?.message ?? e) };
          }
        case 'settings':
          return msg.set ? setSettings(msg.set) : { ok: true, settings: await getSettings() };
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
      failNextArm: (message: string) => void (failNextStreamId = message),
      slowNotify: (ms: number) => void (notifyDelayMs = ms),
      testInput: (mode: 'empty' | 'silent' | 'restore') => toOffscreen({ type: 'test-input', mode }),
      status,
      drain,
      download,
      toOffscreen,
      outbox: () => listRecords(),
      setService: (url: string) => chrome.storage.local.set({ serviceBase: url }),
      // F9 hooks
      injectCapture,
      poll,
      retry: (id: string) => uploader.retry(id),
      acknowledge: (id: string) => uploader.acknowledge(id).then(renderBadge),
      summary: () => uploader.summary(),
      renderBadge,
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
