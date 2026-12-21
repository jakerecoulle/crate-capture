// Active alert conditions, keyed by code (leader ruling on F9 review B1). Pure reducer; background.ts
// stores the set in chrome.storage.local ('alerts') and mirrors the newest active one to 'lastAlert'.
// - A condition can be held by several sources (SERVICE_UNREACHABLE: 'poll' and 'upload'). It clears only
//   when every source has really recovered: a /health answer clears 'poll', an upload answer clears 'upload'.
// - Capture-path alerts (source 'capture') clear on a re-arm or a good capture (F3 semantics).
// - Dismissing hides the notification only; the condition (and the red badge) stays until recovery.
// - A notification is sent once, when the code becomes active, never again while it stays active.

export type AlertSource = 'poll' | 'upload' | 'capture' | 'outbox' | 'notify';

export interface ActiveAlert {
  code: string;
  message: string;
  at: number; // first raised
  updated: number; // last raised or re-asserted
  sources: AlertSource[];
  dismissed: boolean;
}

export type AlertSet = Record<string, ActiveAlert>;

export function raise(set: AlertSet, code: string, message: string, source: AlertSource, now: number): { set: AlertSet; notify: boolean } {
  const cur = set[code];
  if (!cur) return { set: { ...set, [code]: { code, message, at: now, updated: now, sources: [source], dismissed: false } }, notify: true };
  const sources = cur.sources.includes(source) ? cur.sources : [...cur.sources, source];
  return { set: { ...set, [code]: { ...cur, message, updated: now, sources } }, notify: false };
}

/** Drop one source's hold. `cleared` is true only when the condition goes away. */
export function resolve(set: AlertSet, code: string, source: AlertSource): { set: AlertSet; cleared: boolean } {
  const cur = set[code];
  if (!cur || !cur.sources.includes(source)) return { set, cleared: false };
  const sources = cur.sources.filter((s) => s !== source);
  if (sources.length) return { set: { ...set, [code]: { ...cur, sources } }, cleared: false };
  const { [code]: _, ...rest } = set;
  return { set: rest, cleared: true };
}

/** Clear every condition held only by `source` (e.g. all capture-path alerts on a re-arm). */
export function resolveSource(set: AlertSet, source: AlertSource): { set: AlertSet; cleared: string[] } {
  let s = set;
  const cleared: string[] = [];
  for (const code of Object.keys(set)) {
    const r = resolve(s, code, source);
    s = r.set;
    if (r.cleared) cleared.push(code);
  }
  return { set: s, cleared };
}

export function dismiss(set: AlertSet, code: string): AlertSet {
  return set[code] ? { ...set, [code]: { ...set[code], dismissed: true } } : set;
}

/** Newest active alert first. */
export function active(set: AlertSet | undefined): ActiveAlert[] {
  return Object.values(set ?? {}).sort((a, b) => b.updated - a.updated || (a.code < b.code ? -1 : 1));
}

/** The `lastAlert` mirror (F3 shape): the newest active condition, or undefined. */
export function mirror(set: AlertSet | undefined): { code: string; message: string; at: number } | undefined {
  const a = active(set)[0];
  return a ? { code: a.code, message: a.message, at: a.at } : undefined;
}
