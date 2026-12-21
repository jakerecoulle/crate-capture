// M2: is the IndexedDB outbox safe from eviction? (unit-tested in tests/unit/storage.test.ts)
//
// The manifest also requests unlimitedStorage (defence in depth: Chrome exempts such origins from
// eviction), but a manifest permission is always granted, so it cannot be the check. The check uses
// what the browser actually reports: navigator.storage.persisted()/persist() and estimate().

/** Below this much free quota, best-effort storage is at risk of eviction under disk pressure. */
export const MIN_HEADROOM_BYTES = 2 * 1024 ** 3;

export interface Durability {
  persisted: boolean | null; // null = API unavailable or threw
  quota: number | null;
  usage: number | null;
  headroom: number | null;
  durable: boolean;
  reason: 'persisted' | 'headroom' | 'low_headroom' | 'unknown';
}

type StorageLike = Partial<Pick<StorageManager, 'persisted' | 'persist' | 'estimate'>>;

/**
 * durable = persisted, or (not persisted but) at least MIN_HEADROOM_BYTES of free quota.
 * Requests persistence when `request` is true and it is not granted yet (persist() is window-only).
 */
export async function checkDurability(storage: StorageLike | undefined, request = false): Promise<Durability> {
  let persisted: boolean | null = null;
  try {
    persisted = (await storage?.persisted?.()) ?? null;
    if (request && persisted !== true && storage?.persist) persisted = await storage.persist();
  } catch {
    persisted = null;
  }
  let quota: number | null = null;
  let usage: number | null = null;
  try {
    const e = await storage?.estimate?.();
    quota = typeof e?.quota === 'number' ? e.quota : null;
    usage = typeof e?.usage === 'number' ? e.usage : null;
  } catch {
    /* unknown */
  }
  const headroom = quota !== null ? quota - (usage ?? 0) : null;
  if (persisted === true) return { persisted, quota, usage, headroom, durable: true, reason: 'persisted' };
  if (headroom === null) return { persisted, quota, usage, headroom, durable: false, reason: 'unknown' };
  if (headroom >= MIN_HEADROOM_BYTES) return { persisted, quota, usage, headroom, durable: true, reason: 'headroom' };
  return { persisted, quota, usage, headroom, durable: false, reason: 'low_headroom' };
}

/** Popup text: '' when durable; otherwise a warning naming the reason. */
export function durabilityWarning(d: Pick<Durability, 'durable' | 'reason' | 'headroom'> | undefined): string {
  if (!d || d.durable) return '';
  if (d.reason === 'low_headroom') {
    const gb = ((d.headroom ?? 0) / 1024 ** 3).toFixed(1);
    return `Low storage (${gb} GB free) and not persistent: Chrome may delete unsent captures. Free disk space.`;
  }
  return 'Storage durability unknown and not persistent: Chrome may delete unsent captures under disk pressure.';
}
