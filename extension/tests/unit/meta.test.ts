import { describe, expect, it } from 'vitest';
import { buildCaptureMeta, isSilentCapture, isTimelineMessage, normalizeTimeline, type SampletteMeta, type StampedEvent } from '../../lib/meta';
import type { Region } from '../../lib/mark';

const SR = 48000;
const ev = (absFrame: number, youtube_id: string): StampedEvent => ({ kind: 'track', youtube_id, title: `t-${youtube_id}`, artist: 'a', absFrame });

describe('normalizeTimeline (absolute frames since arming)', () => {
  it('keeps the latest event before the buffer start with its absolute frame, drops older ones', () => {
    const out = normalizeTimeline([ev(10, 'a'), ev(500, 'b'), ev(2000, 'c')], 1000, 10_000);
    expect(out.map((e) => [e.frame, e.youtube_id])).toEqual([
      [500, 'b'],
      [2000, 'c'],
    ]);
    expect(out[0]).not.toHaveProperty('absFrame');
  });

  it('sorts, and drops events at or after the buffer end', () => {
    const out = normalizeTimeline([ev(5000, 'y'), ev(1500, 'x'), ev(10_000, 'late')], 1000, 10_000);
    expect(out.map((e) => e.youtube_id)).toEqual(['x', 'y']);
  });

  it('frames stay monotonic after a ring wrap (no rebasing)', () => {
    const start = 200 * SR; // ring wrapped: buffer = last 180 s
    const out = normalizeTimeline([ev(0, 'a'), ev(30 * SR, 'b'), ev(190 * SR, 'c')], start - 180 * SR, start);
    expect(out.map((e) => e.frame)).toEqual([0, 30 * SR, 190 * SR].filter((f) => f >= 0));
  });

  it('collapses repeated messages for the same track', () => {
    const out = normalizeTimeline([ev(100, 'a'), ev(200, 'a'), ev(300, 'b'), ev(400, 'b')], 0, 1000);
    expect(out.map((e) => [e.frame, e.youtube_id])).toEqual([
      [100, 'a'],
      [300, 'b'],
    ]);
  });

  it('empty in, empty out (never fabricates a track)', () => {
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
    peak: 0.71,
    tabMuted: false,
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
        { frame: 1000 + 5_100_000, kind: 'track', youtube_id: 'def', title: 't-def', artist: 'a' },
      ],
      capture_health: {
        dropped_quanta: 0,
        buffer_filled_s: 180,
        playback_rate: null,
        peak: 0.71,
        tab_muted: false,
        clamped_start: false,
        buffer_start_frame: 1000,
        mark_latency_ms: 0,
      },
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

describe('isSilentCapture (peak-only rule, 1038614)', () => {
  it('only a region peak of exactly 0 is silent; 1 LSB and a muted-but-audible tab are not', () => {
    expect(isSilentCapture({ peak: 0 })).toBe(true);
    expect(isSilentCapture({ peak: 0.5, tab_muted: true } as any)).toBe(false);
    expect(isSilentCapture({ peak: 1 / 8388608 })).toBe(false);
  });
});
