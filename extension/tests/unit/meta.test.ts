import { describe, expect, it } from 'vitest';
import { buildCaptureMeta, isTimelineMessage, normalizeTimeline, type SampletteMeta, type StampedEvent } from '../../lib/meta';
import type { Region } from '../../lib/mark';

const SR = 48000;
const ev = (absFrame: number, youtube_id: string): StampedEvent => ({ kind: 'track', youtube_id, title: `t-${youtube_id}`, artist: 'a', absFrame });

describe('normalizeTimeline', () => {
  it('keeps the latest event before the buffer start, clamped to frame 0, and drops older ones', () => {
    const out = normalizeTimeline([ev(10, 'a'), ev(500, 'b'), ev(2000, 'c')], 1000, 10_000);
    expect(out.map((e) => [e.frame, e.youtube_id])).toEqual([
      [0, 'b'],
      [1000, 'c'],
    ]);
    expect(out[0]).not.toHaveProperty('absFrame');
  });

  it('sorts, and drops events at or after the buffer end', () => {
    const out = normalizeTimeline([ev(5000, 'y'), ev(1500, 'x'), ev(10_000, 'late')], 1000, 10_000);
    expect(out.map((e) => e.youtube_id)).toEqual(['x', 'y']);
  });

  it('an event exactly at the buffer start becomes frame 0', () => {
    expect(normalizeTimeline([ev(1000, 'a')], 1000, 2000)).toEqual([{ frame: 0, kind: 'track', youtube_id: 'a', title: 't-a', artist: 'a' }]);
  });

  it('empty in, empty out', () => {
    expect(normalizeTimeline([], 0, 10)).toEqual([]);
  });
});

describe('buildCaptureMeta', () => {
  const region: Region = { inFrame: 1000 + 7_200_000, outFrame: 1000 + 8_400_000, markedWith: 'hotkey', clamped: false };
  const samplette: SampletteMeta = {
    page_url: 'https://samplette.io/',
    title: 'T',
    artist: 'A',
    year: 1972,
    youtube_id: 'def',
    key: null,
    tempo: null,
    scraper_version: 1,
    warnings: [],
  };
  const base = {
    captureId: '01900000-0000-7000-8000-000000000000',
    capturedAt: new Date('2026-12-20T22:10:00.456Z'),
    sha256: 'ab'.repeat(32),
    sampleRate: SR,
    channels: 2,
    bufferStart: 1000,
    bufferEnd: 1000 + 8_640_000,
    region,
    events: [ev(0, 'abc'), ev(1000 + 5_100_000, 'def')],
    droppedQuanta: 0,
  };

  it('matches the spec §3.2 example shape', () => {
    const m = buildCaptureMeta({ ...base, samplette });
    expect(m).toEqual({
      schema: 'capture-meta/1',
      capture_id: base.captureId,
      captured_at: '2026-12-20T22:10:00Z',
      client: { name: 'extension', version: '0.1.0' },
      audio: { sha256: base.sha256, sample_rate: 48000, channels: 2, format: 'pcm_s24le', frames: 8_640_000 },
      region: { in_frame: 7_200_000, out_frame: 8_400_000, marked_with: 'hotkey' },
      timeline: [
        { frame: 0, kind: 'track', youtube_id: 'abc', title: 't-abc', artist: 'a' },
        { frame: 5_100_000, kind: 'track', youtube_id: 'def', title: 't-def', artist: 'a' },
      ],
      capture_health: { dropped_quanta: 0, buffer_filled_s: 180, playback_rate: null },
      samplette,
    });
  });

  it('omits samplette on a non-Samplette tab and allows an empty timeline (#84)', () => {
    const m = buildCaptureMeta({ ...base, events: [] });
    expect(m).not.toHaveProperty('samplette');
    expect(m.timeline).toEqual([]);
    expect(JSON.parse(JSON.stringify(m))).toEqual(m);
  });

  it('refuses a region outside the buffer', () => {
    expect(() => buildCaptureMeta({ ...base, region: { ...region, inFrame: 0 } })).toThrow(/outside buffer/);
    expect(() => buildCaptureMeta({ ...base, region: { ...region, outFrame: base.bufferEnd + 1 } })).toThrow(/outside buffer/);
  });
});

describe('isTimelineMessage', () => {
  it('accepts track events only', () => {
    expect(isTimelineMessage({ type: 'timeline', event: { kind: 'track', youtube_id: 'x' } })).toBe(true);
    expect(isTimelineMessage({ type: 'timeline', event: { kind: 'seek' } })).toBe(false);
    expect(isTimelineMessage({ type: 'mark' })).toBe(false);
    expect(isTimelineMessage(null)).toBe(false);
  });
});
