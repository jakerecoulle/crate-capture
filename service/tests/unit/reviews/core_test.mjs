// node:test for the /label page's pure logic (web/core.mjs). Run by test_core_js.py.
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const core = await import(path.join(here, '../../../src/crate_capture/web/core.mjs'));
const { Tapper, beatTimes, bpmAnswer, bpmChoices, bpmResolves, buildReview, clicksInWindow, keyAnswer, keyChoices, KEYS, parseTypedBpm, relativeKey, tonicHz } = core;

test('T63 beat times are anchor + k*60/bpm, including before the anchor', () => {
  const b = beatTimes(0.412, 120, 0, 2);
  assert.deepEqual(b.map((x) => x.k), [0, 1, 2, 3]);
  b.forEach((x) => assert.ok(Math.abs(x.t - (0.412 + x.k * 0.5)) < 1e-12));
  const early = beatTimes(1.3, 120, 0, 1.31);
  assert.deepEqual(early.map((x) => x.k), [-2, -1, 0]);
});

test('T63 scheduler: windows tile without gaps or doubles, phase-locked across loops', () => {
  const cfg = { start: 10, len: 7.3, anchor: 0.412, bpm: 85.7, beatsPerBar: 4 }; // clip not a whole number of beats
  const all = [];
  for (let t = 9.9; t < 10 + 60; t += 0.025) all.push(...clicksInWindow(cfg, t, t + 0.025));
  const times = all.map((c) => c.time);
  assert.equal(new Set(times.map((t) => t.toFixed(9))).size, times.length, 'no double clicks');
  for (const c of all) {
    const n = Math.floor((c.time - cfg.start + 1e-9) / cfg.len);
    const inClip = c.time - cfg.start - n * cfg.len;
    const k = Math.round((inClip - cfg.anchor) * cfg.bpm / 60);
    assert.ok(Math.abs(inClip - (cfg.anchor + (k * 60) / cfg.bpm)) < 1e-9, 'on the analysed grid');
    assert.equal(c.accent, ((k % 4) + 4) % 4 === 0);
  }
  // tempo error over 60 s inside one loop: spacing exactly 60/bpm
  const one = clicksInWindow({ ...cfg, len: 1000 }, 10, 70);
  const iv = one.slice(1).map((c, i) => c.time - one[i].time);
  iv.forEach((d) => assert.ok(Math.abs(d / (60 / 85.7) - 1) < 1e-9));
});

test('T64 tonic frequencies, all 24 keys', () => {
  assert.ok(Math.abs(tonicHz('A minor') - 440) < 0.01);
  assert.ok(Math.abs(tonicHz('C major') - 261.63) < 0.01);
  assert.equal(KEYS.length, 24);
  for (const k of KEYS) {
    const hz = tonicHz(k);
    assert.ok(hz >= 261 && hz < 523, k);
  }
  assert.equal(tonicHz('F# minor'), tonicHz('Gb minor'));
  assert.equal(tonicHz('nonsense'), null);
});

test('relative keys', () => {
  assert.equal(relativeKey('C major'), 'A minor');
  assert.equal(relativeKey('A minor'), 'C major');
  assert.equal(relativeKey('F# minor'), 'A major');
  assert.equal(relativeKey('Eb major'), 'C minor');
  for (const k of KEYS) assert.equal(relativeKey(relativeKey(k)), k);
});

test('T67 tap tempo', () => {
  const t = new Tapper();
  assert.equal(t.tap(0), null);
  assert.equal(t.tap(500), null);
  assert.equal(t.tap(1000), null); // 3 taps: nothing
  assert.equal(t.tap(1500), 120);
  assert.equal(t.tap(2000), 120);
  assert.equal(t.tap(2400), 120); // one fat-finger tap: the median holds
  assert.equal(t.tap(5000), null); // gap > 2 s: starts over
  const fast = new Tapper();
  [0, 100, 200, 300].forEach((x) => fast.tap(x));
  assert.equal(fast.estimate(), null); // 600 BPM: outside 20..400
  const odd = new Tapper();
  [0, 701, 1401, 2101].forEach((x) => odd.tap(x));
  assert.equal(odd.estimate(), 85.7);
});

test('T68 typed values', () => {
  assert.equal(parseTypedBpm('87.5'), 87.5);
  assert.equal(parseTypedBpm(' 87,5 '), 87.5);
  for (const bad of ['87 BPM', '19.9', '401', '-90', '', 'abc', '87.5.1', '1e2', 'NaN', '0x50']) {
    assert.equal(parseTypedBpm(bad), null, bad);
  }
});

test('verdict mapping mirrors the server (2%)', () => {
  assert.deepEqual(bpmAnswer(85.7, 85.7), { bpm_verdict: 'correct' });
  assert.deepEqual(bpmAnswer(86.5, 85.7), { bpm_verdict: 'correct' });
  assert.deepEqual(bpmAnswer(171.4, 85.7), { bpm_verdict: 'double' });
  assert.deepEqual(bpmAnswer(42.9, 85.7), { bpm_verdict: 'half' });
  assert.deepEqual(bpmAnswer(128.04, 85.7), { bpm_verdict: 'wrong', true_bpm: 128 });
  assert.deepEqual(bpmAnswer(90, null), { bpm_verdict: 'wrong', true_bpm: 90 });
  assert.equal(bpmAnswer(500, 85.7), null);
  assert.equal(bpmResolves({ bpm_verdict: 'double' }, 85.7), 171.4); // T05: x2 of the shown value
  assert.deepEqual(keyAnswer('D minor', 'D minor'), { key_verdict: 'correct' });
  assert.deepEqual(keyAnswer('F major', 'D minor'), { key_verdict: 'relative' });
  assert.deepEqual(keyAnswer('E minor', 'D minor'), { key_verdict: 'wrong', true_key: 'E minor' });
  assert.deepEqual(keyAnswer('none', 'D minor'), { key_verdict: 'wrong', atonal: true });
  assert.deepEqual(keyAnswer('E minor', null), { key_verdict: 'wrong', true_key: 'E minor' });
});

test('choices: shown, x2, /2 and candidates', () => {
  const c = bpmChoices(85.7, [85.7, 171.4, 42.85, 128]);
  assert.deepEqual(c.map((x) => x.value), [85.7, 171.4, 42.9, 128]);
  const k = keyChoices('D minor', ['D minor', 'F major', 'A minor']);
  assert.deepEqual(k.map((x) => x.name), ['D minor', 'F major', 'A minor']);
});

test('T07 nothing answered posts nothing; unanswered parts are skip', () => {
  assert.equal(buildReview({ reviewId: 'r', captureId: 'c' }), null);
  const b = buildReview({ reviewId: 'r', captureId: 'c', bpm: { bpm_verdict: 'double' } });
  assert.deepEqual(b, { review_id: 'r', capture_id: 'c', path: null, source: 'label_page', bpm_verdict: 'double', key_verdict: 'skip' });
  const d = buildReview({ reviewId: 'r', captureId: 'c', downbeatOk: false });
  assert.equal(d.downbeat_ok, false);
  assert.equal(buildReview({ reviewId: 'r', captureId: 'c', downbeatOk: true, group: 'audit' }).source, 'audit');
  assert.equal(buildReview({ reviewId: 'r', captureId: 'c', downbeatOk: true, group: 'needs_review' }).source, 'label_page');
});
