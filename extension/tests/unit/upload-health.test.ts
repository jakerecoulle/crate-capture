import { describe, expect, it } from 'vitest';
import { HEALTHY, nextUploadHealth, UNREACHABLE_AFTER, type UploadHealth } from '../../lib/upload-health';

const run = (outcomes: ('done' | 'pending' | 'dead')[], h: UploadHealth = HEALTHY) => {
  const actions: (string | null)[] = [];
  for (const o of outcomes) {
    const r = nextUploadHealth(h, o);
    h = r.health;
    actions.push(r.action);
  }
  return { h, actions };
};

describe('service-unreachable alert', () => {
  it(`alerts once after ${UNREACHABLE_AFTER} consecutive retryable failures`, () => {
    const { h, actions } = run(['pending', 'pending', 'pending', 'pending', 'pending']);
    expect(actions).toEqual([null, null, 'alert', null, null]);
    expect(h).toEqual({ failures: 5, alerted: true });
  });

  it('fewer failures than the threshold never alert, and a success resets the count', () => {
    const { actions, h } = run(['pending', 'pending', 'done', 'pending', 'pending']);
    expect(actions).toEqual([null, null, null, null, null]);
    expect(h).toEqual({ failures: 2, alerted: false });
  });

  it('the next success clears the alert', () => {
    const { actions, h } = run(['pending', 'pending', 'pending', 'done']);
    expect(actions).toEqual([null, null, 'alert', 'clear']);
    expect(h).toEqual(HEALTHY);
  });

  it('a dead capture means the service answered: count reset, alert cleared', () => {
    const { actions } = run(['pending', 'pending', 'pending', 'dead', 'pending']);
    expect(actions).toEqual([null, null, 'alert', 'clear', null]);
  });

  it('after clearing, a new outage alerts again', () => {
    const { actions } = run(['pending', 'pending', 'pending', 'done', 'pending', 'pending', 'pending']);
    expect(actions).toEqual([null, null, 'alert', 'clear', null, null, 'alert']);
  });
});
