// §5 copy is asserted word for word (draft-pragmatist §5). A change here must start in the spec.
import { describe, expect, it } from 'vitest';
import { barOf, clock, COPY, errorCopy } from '../../lib/messages';

// Literal strings from draft-pragmatist §5 and the contracts/drop-v2.md error table: never imported from the code.
describe('§5 error copy', () => {
  const cases: [string, Record<string, unknown>, string, string, boolean][] = [
    ['OFFLINE', {}, "Live isn't listening", 'Open Live and add Crate Capture to any track.', true],
    ['SILENT', {}, 'That was silent — nothing was added to Live.', 'Check the tab is playing, then record again.', false],
    ['DISK', {}, "Couldn't save the audio on this Mac (disk full?).", 'Free some disk space, then Retry.', true],
    ['LIVE_BUSY', {}, "Live didn't answer — close any open dialog in Live, then Retry.", '', true],
    ['TIMEOUT', {}, "Live didn't answer — close any open dialog in Live, then Retry.", '', true],
    ['WARP_STUCK', {}, 'Placed, but Live warped it — turn Warp off in the clip.', '', false],
    ['DUPLICATE', { track_number: 7 }, 'Already in Live on track 7.', '', false],
    ['CLIP_CREATE_FAILED', { message: 'track is frozen' }, "Live couldn't place the clip: track is frozen.", 'The empty track is flagged "? capture failed"; delete it, then Retry.', true],
    ['TRACKS_CHANGED', {}, 'Something unexpected changed — check Undo.', '', false],
    ['API_MISMATCH', {}, 'Update the Crate Capture device.', 'See SETUP.md in the crate-capture repo.', false],
    ['STREAM_ENDED', {}, 'Chrome stopped the recording. What was captured is kept.', '', false],
    ['BAD_REQUEST', {}, "The device didn't understand this take.", 'Update the extension.', false],
    ['FORBIDDEN', {}, "Crate Capture in Live didn't accept this browser — reload the extension.", 'Only the Crate Capture extension can send.', false],
    ['NOT_FOUND', {}, 'Live lost track of this take.', 'Send the drop again.', true],
    ['TOO_LARGE', {}, 'That take is too big for Live (over 200 MB).', 'Record a shorter clip.', false],
    ['TOO_LONG', {}, 'Longer than 5:00 — nothing was added to Live.', 'Record a shorter clip.', false],
    ['BAD_AUDIO', {}, "Live couldn't read that audio.", 'Record again; if it repeats, report it.', false],
    ['LIVE_ERROR', { message: 'LOM threw' }, 'Live refused the insert: LOM threw.', 'Retry; if it repeats, report it.', true],
    ['RECORDING_TOO_LONG', {}, 'Live was recording for over an hour — nothing was added.', 'Stop recording in Live, then Retry.', true],
    ['CAPTURE_FAILED', { message: "Couldn't record x: denied" }, "Couldn't record x: denied", 'Click Record to try again.', false],
  ];
  it.each(cases)('%s', (code, detail, say, fix, retry) => {
    const c = errorCopy(code, detail);
    expect(c.say).toBe(say);
    expect(c.fix).toBe(fix);
    expect(c.retry).toBe(retry);
  });
  it('an unknown code shows the device message, never a silent failure', () => {
    expect(errorCopy('NEW_THING', { message: 'Live said no' }).say).toBe('Live said no');
    expect(errorCopy('NEW_THING').say).toBe('Something went wrong (NEW_THING).');
  });
  it('WARP_STUCK and DUPLICATE are landed; capture failures have no take', () => {
    expect(errorCopy('WARP_STUCK').landed).toBe(true);
    expect(errorCopy('DUPLICATE').landed).toBe(true);
    expect(errorCopy('CAPTURE_FAILED').noTake).toBe(true);
  });
});

describe('§4 state copy', () => {
  it('reads as spec', () => {
    expect(COPY.connecting).toBe('Looking for Live…');
    expect(COPY.ready(120, 33)).toBe('Live is listening · 120 BPM · bar 33');
    expect(COPY.ready(98.5, 1)).toBe('Live is listening · 98.5 BPM · bar 1');
    expect(COPY.ready()).toBe('Live is listening');
    expect(COPY.recording(7.9)).toBe('Recording… 0:07');
    expect(COPY.recording(300)).toBe('Recording… 5:00');
    expect(COPY.silent).toBe('Hearing nothing — is the tab playing?');
    expect(COPY.sending).toBe('Sending to Live…');
    expect(COPY.placing).toBe('Placing in Live…');
    expect(COPY.placed(7, 33)).toBe('On track 7 at bar 33');
    expect(COPY.waitingForRecording).toBe('Live is recording — it drops in when you stop');
    expect(COPY.waiting(1)).toBe('1 clip waiting · Drop in');
    expect(COPY.waiting(2)).toBe('2 clips waiting · Drop in');
    expect(COPY.maxLength).toBe('Stopped at 5:00 (max).');
    expect(COPY.kept(1)).toBe("1 take didn't reach Live");
    expect(COPY.kept(3)).toBe("3 takes didn't reach Live");
  });
  it('clock', () => {
    expect(clock(0)).toBe('0:00');
    expect(clock(65.9)).toBe('1:05');
    expect(clock(-3)).toBe('0:00');
  });
});

describe('bar maths (§1)', () => {
  it('4/4, 3/4, 6/8', () => {
    expect(barOf(0)).toBe(1);
    expect(barOf(64)).toBe(17);
    expect(barOf(128, [4, 4])).toBe(33);
    expect(barOf(3, [3, 4])).toBe(2);
    expect(barOf(2.9, [3, 4])).toBe(1);
    expect(barOf(3, [6, 8])).toBe(2);
  });
});
