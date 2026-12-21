// Service reachability alert (assurance M2): the outbox keeps retrying (nothing is lost), but after
// N consecutive retryable upload failures the user must know. Pure reducer; unit-tested in
// tests/unit/upload-health.test.ts. With the 1-minute retry alarm, 3 failures is about 3 minutes.

export const UNREACHABLE_AFTER = 3;
export const SERVICE_UNREACHABLE = 'SERVICE_UNREACHABLE';

export interface UploadHealth {
  failures: number; // consecutive retryable failures (network, 5xx, 503, 507)
  alerted: boolean; // a SERVICE_UNREACHABLE alert is showing
}

export const HEALTHY: UploadHealth = { failures: 0, alerted: false };

export type HealthAction = 'alert' | 'clear' | null;

/**
 * Next state after one upload outcome.
 * - done → reset; 'clear' if an alert was showing.
 * - pending (retryable failure) → failures + 1; 'alert' exactly once when it reaches UNREACHABLE_AFTER.
 * - dead → the service answered (it is reachable): reset the counter; a dead capture has its own alert.
 */
export function nextUploadHealth(h: UploadHealth, outcome: 'done' | 'pending' | 'dead'): { health: UploadHealth; action: HealthAction } {
  if (outcome === 'pending') {
    const failures = h.failures + 1;
    const alert = !h.alerted && failures >= UNREACHABLE_AFTER;
    return { health: { failures, alerted: h.alerted || alert }, action: alert ? 'alert' : null };
  }
  return { health: { ...HEALTHY }, action: h.alerted ? 'clear' : null };
}
