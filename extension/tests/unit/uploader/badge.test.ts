// F9 badge: precedence (wave2-rulings F9), B1 states, every pair, never all-clear on error.
import { describe, expect, it } from 'vitest';
import { badgeFor, COLORS, count, type BadgeInput } from '../../../lib/badge';

const base: BadgeInput = { armed: true, inMark: false, pending: 0, dead: 0, statusOk: true, review: { red: 0, yellow: 0 }, calibrating: false };
const b = (p: Partial<BadgeInput>) => badgeFor({ ...base, ...p });

describe('B1 four states against a mocked /status', () => {
  it('F9-B01 reds → red count on red', () => expect(b({ review: { red: 2, yellow: 0 } })).toMatchObject({ text: '2', color: COLORS.red }));
  it('F9-B02 yellows only → amber count', () => expect(b({ review: { red: 0, yellow: 3 } })).toMatchObject({ text: '3', color: COLORS.amber }));
  it('F9-B07 reds and yellows → red count only', () => expect(b({ review: { red: 2, yellow: 5 } })).toMatchObject({ text: '2', color: COLORS.red }));
  it('nothing to review, armed → ON grey', () => expect(b({})).toMatchObject({ text: 'ON', color: COLORS.grey }));
  it('review B2: a failed or slow poll keeps the last known red count (title says last known)', () => {
    const r = b({ statusOk: false, unreachable: true, review: { red: 3, yellow: 0 } });
    expect(r).toMatchObject({ text: '3', color: COLORS.red });
    expect(r.title).toMatch(/last known/);
    expect(b({ statusOk: false, review: { red: 0, yellow: 2 } })).toMatchObject({ text: '2', color: COLORS.amber });
  });
  it('review B2: counts never known and the service not answering → grey ?, never OFF/ON', () => {
    expect(b({ armed: false, statusOk: false, unreachable: true, review: undefined }).text).toBe('?');
    expect(b({ armed: true, statusOk: false, unreachable: true, review: undefined }).text).toBe('?');
  });
  it('S4: the ERR title also names dead letters and review counts', () => {
    const t = b({ alert: { code: 'X' }, dead: 2, review: { red: 4, yellow: 1 } }).title;
    expect(t).toMatch(/2 captures rejected/);
    expect(t).toMatch(/4 red, 1 yellow to review/);
  });
});

describe('precedence: alert > dead > IN > review > calibrating > idle', () => {
  it('F9-B21 alert ERR beats everything', () => {
    expect(b({ alert: { code: 'SERVICE_UNREACHABLE' }, dead: 2, review: { red: 4, yellow: 1 }, calibrating: true, pending: 3 })).toMatchObject({
      text: 'ERR',
      color: COLORS.red,
      level: 1,
    });
  });
  it('F9-B20 silent capture SIL beats a 0-red poll', () => expect(b({ silent: true })).toMatchObject({ text: 'SIL', color: COLORS.red }));
  it('dead letters N! beat review counts', () => expect(b({ dead: 2, review: { red: 4, yellow: 0 } })).toMatchObject({ text: '2!', color: COLORS.red, level: 2 }));
  it('calibrating dot rides on the idle text', () => expect(b({ calibrating: true })).toMatchObject({ text: 'ON•', level: 5 }));
  it('review count beats calibrating', () => expect(b({ calibrating: true, review: { red: 0, yellow: 1 } })).toMatchObject({ text: '1', level: 4 }));
  it('D5: an open mark (IN) beats review counts, pending and calibrating', () =>
    expect(b({ inMark: true, review: { red: 3, yellow: 2 }, pending: 2, calibrating: true })).toMatchObject({ text: 'REC', color: COLORS.red, level: 3 }));
  it('D5: IN loses to an alert and to dead letters', () => {
    expect(b({ inMark: true, alert: { code: 'X' } }).text).toBe('ERR');
    expect(b({ inMark: true, dead: 1 }).text).toBe('1!');
  });
  it('F9-B03 pending count (grey) beats ON/OFF', () => expect(b({ pending: 2 })).toMatchObject({ text: '↑2', color: COLORS.grey }));
  it('F9-B05 disarmed, nothing else → OFF', () => expect(b({ armed: false })).toMatchObject({ text: 'OFF', color: COLORS.grey }));
  it('in mark → REC red (F3b)', () => expect(b({ inMark: true })).toMatchObject({ text: 'REC', color: COLORS.red }));
  it('F9-R08 disarmed never hides reds or unsent captures', () => {
    expect(b({ armed: false, review: { red: 1, yellow: 0 } }).text).toBe('1');
    expect(b({ armed: false, pending: 2 }).text).toBe('↑2');
  });
});

describe('F9-B09 table: every combination', () => {
  const bools = [false, true];
  it('matches the precedence table; no ON/OFF/empty badge while alert, dead, reds or pending exist; IN only while a mark is open', () => {
    let n = 0;
    for (const armed of bools)
      for (const inMark of bools)
        for (const red of [0, 1])
          for (const yellow of [0, 1])
            for (const pending of [0, 1])
              for (const dead of [0, 1])
                for (const alert of bools)
                  for (const statusOk of bools)
                    for (const calibrating of bools) {
                      const r = badgeFor({
                        armed,
                        inMark: armed && inMark,
                        pending,
                        dead,
                        alert: alert ? { code: 'X' } : undefined,
                        review: { red, yellow },
                        statusOk,
                        calibrating,
                      });
                      n++;
                      expect(r.text).not.toBe('');
                      const expected = alert
                        ? 1
                        : dead
                          ? 2
                          : armed && inMark
                            ? 3
                            : red || yellow
                              ? 4
                              : calibrating
                                ? 5
                                : 6;
                      expect(r.level).toBe(expected);
                      if (alert || dead || (red && !(armed && inMark))) expect(r.color).toBe(COLORS.red);
                      if (!alert && !dead && armed && inMark) expect(r.text).toBe('REC');
                      if (pending && r.level >= 5) expect(r.text.startsWith('↑')).toBe(true);
                      expect(r.text.replace('•', '').length).toBeLessThanOrEqual(4);
                    }
    expect(n).toBe(512);
  });
});

describe('F9-B08 counts', () => {
  it('caps at 99+ and rejects garbage', () => {
    expect(count(5)).toBe('5');
    expect(count(99)).toBe('99');
    expect(count(100)).toBe('99+');
    expect(count(12345)).toBe('99+');
    expect(count(NaN)).toBe('?');
    expect(count(-1)).toBe('?');
    expect(b({ review: { red: 250, yellow: 0 } }).text).toBe('99+');
    expect(b({ dead: 250 }).text).toBe('99+!');
  });
  it('F9-B22 the title explains the state in words', () => {
    expect(b({ review: { red: 2, yellow: 0 } }).title).toMatch(/2 red captures need review/);
    expect(b({ dead: 1 }).title).toMatch(/1 capture rejected/);
    expect(b({ calibrating: true }).title).toMatch(/calibrating/);
  });
});

describe('F3b quality: badge follows input health', () => {
  const base = { armed: true, inMark: true, pending: 0, dead: 0, statusOk: true };
  it('in mark with no sound reaching the recorder → NO♪ amber, never REC', () => {
    const r = badgeFor({ ...base, noInput: true });
    expect(r).toMatchObject({ text: 'NO♪', color: COLORS.amber, level: 3 });
  });
  it('armed (no mark) with no sound → NO♪, not ON', () => expect(badgeFor({ ...base, inMark: false, noInput: true }).text).toBe('NO♪'));
  it('sound flowing → REC', () => expect(badgeFor({ ...base, noInput: false }).text).toBe('REC'));
  it('red errors and dead letters still win', () => {
    expect(badgeFor({ ...base, noInput: true, alert: { code: 'CAPTURE_NO_INPUT' } }).text).toBe('ERR');
    expect(badgeFor({ ...base, noInput: true, dead: 2 }).text).toBe('2!');
  });
  it('not armed: ignored', () => expect(badgeFor({ ...base, armed: false, inMark: false, noInput: true }).text).toBe('OFF'));
});
