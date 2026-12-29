import { describe, expect, it } from 'vitest';
import { InputMeter } from '../../public/ring-worklet.js';
import { tabLabel } from '../../lib/input-guard';

const q = (v: number) => [new Float32Array(128).fill(v), new Float32Array(128).fill(v)];

describe('InputMeter', () => {
  it('counts empty quanta, silent run and sound', () => {
    const m = new InputMeter();
    m.feed([], 128);
    m.feed(undefined as any, 128);
    expect(m.snapshot()).toMatchObject({ emptyQuanta: 2, silentFrames: 256, soundFrames: 0, inputChannels: 0 });
    m.feed(q(0.1), 128);
    expect(m.snapshot()).toMatchObject({ emptyQuanta: 2, silentFrames: 0, soundFrames: 128, inputChannels: 2 });
    m.feed(q(0), 128);
    m.feed(q(0), 128);
    expect(m.snapshot().silentFrames).toBe(256);
  });

  it('one non-zero sample in one channel is sound', () => {
    const m = new InputMeter();
    const [l, r] = q(0);
    r[127] = 1e-9;
    m.feed([l, r], 128);
    expect(m.snapshot()).toMatchObject({ silentFrames: 0, soundFrames: 128 });
  });
});

describe('tabLabel', () => {
  it('title + host, truncated; fallbacks', () => {
    expect(tabLabel({ title: 'Book Of Verse', url: 'https://samplette.io/' })).toBe('"Book Of Verse" (samplette.io)');
    expect(tabLabel({ title: 'x'.repeat(80), url: 'https://a.b/' })).toMatch(/^"x{57}…" \(a\.b\)$/);
    expect(tabLabel({ url: 'https://a.b/' })).toBe('a.b');
    expect(tabLabel(undefined)).toBe('an unknown tab');
  });
});

describe('InputMeter v2: level + quiet run (−60 dBFS)', () => {
  it('peak since last take, quiet run resets on sound', () => {
    const m = new InputMeter();
    m.feed([new Float32Array(128).fill(0.0005)], 128); // below −60 dB: quiet, but not exact zeros
    expect(m.snapshot().quietFrames).toBe(128);
    expect(m.snapshot().silentFrames).toBe(0);
    m.feed([new Float32Array(128).fill(-0.4)], 128);
    expect(m.snapshot().quietFrames).toBe(0);
    expect(m.takePeak()).toBeCloseTo(0.4);
    expect(m.takePeak()).toBe(0);
    m.feed([], 128);
    expect(m.snapshot().quietFrames).toBe(128);
  });
});
