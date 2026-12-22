import type { InputHealth } from './input-guard';
// capture-meta/1 assembly (spec §3.2) and the extension's internal message contract.
// Hand-written types; F0's contracts/schemas/capture-meta.v1.json is authoritative once merged.

import type { MarkedWith, Region } from './mark';

export const CLIENT_VERSION = '0.1.0';

/** Samplette page metadata as scraped by F10. key/tempo may be null; problems go in warnings. */
export interface SampletteMeta {
  page_url: string;
  title: string | null;
  artist: string | null;
  year: number | null;
  youtube_id: string | null;
  key: string | null;
  tempo: number | null;
  scraper_version: number;
  warnings: string[];
}

/** A timeline event as a content script reports it (no frame yet; the offscreen doc stamps it). */
export interface TimelineEventInput {
  kind: 'track'; // v1; seek/pause/play/rate reserved for F21
  youtube_id?: string | null;
  title?: string | null;
  artist?: string | null;
}

/** Stamped with the absolute ring frame at which the offscreen doc received it. */
export interface StampedEvent extends TimelineEventInput {
  absFrame: number;
}

export interface TimelineEvent extends TimelineEventInput {
  /**
   * Absolute ring frame, monotonic since arming (leader clarification 2026-12-20): a ring wrap needs no
   * rebasing. The uploaded buffer starts at capture_health.buffer_start_frame in the same frame space.
   */
  frame: number;
}

/**
 * Content script → background message (F10 sends this). v1 accepts `track` only; seek/pause/play/rate
 * are reserved for F21 and rejected by isTimelineMessage until then.
 * `samplette` is the page's current metadata, attached to the capture at mark out.
 */
export interface TimelineMessage {
  type: 'timeline';
  event: TimelineEventInput;
  /** F10 (review B4): monotonic per tab; the background drops a message whose seq <= the last applied one. */
  seq?: number;
  samplette?: SampletteMeta;
}

export interface CaptureMeta {
  schema: 'capture-meta/1';
  capture_id: string;
  captured_at: string;
  client: { name: 'extension'; version: string };
  audio: { sha256: string; sample_rate: number; channels: number; format: 'pcm_s24le'; frames: number };
  region: { in_frame: number; out_frame: number; marked_with: MarkedWith };
  timeline: TimelineEvent[];
  capture_health: {
    dropped_quanta: number;
    buffer_filled_s: number;
    playback_rate: number | null;
    /** max |sample| over the marked REGION; exactly 0 => SILENT_CAPTURE */
    peak: number;
    /** the tab was muted at some point during the region (informational only) */
    tab_muted: boolean;
    clamped_start: boolean;
    buffer_start_frame: number;
    /** ms the in and out marks were shifted earlier (output latency + user mark_offset_ms) */
    mark_latency_ms: number;
    /** F3b: input health at mark out (optional in capture-meta/1) */
    input?: InputHealth;
  };
  samplette?: SampletteMeta;
}

/**
 * SILENT_CAPTURE rule (leader decision 1038614): region peak exactly 0. tab_muted is recorded but never
 * decides it: muting a tab does not silence tab capture (F3 bench).
 */
export function isSilentCapture(h: Pick<CaptureMeta['capture_health'], 'peak'>): boolean {
  return h.peak === 0;
}

export function isTimelineMessage(m: unknown): m is TimelineMessage {
  const x = m as TimelineMessage;
  return !!x && x.type === 'timeline' && !!x.event && x.event.kind === 'track';
}

/**
 * Timeline for a buffer [bufferStart, bufferEnd), frames kept ABSOLUTE (since arming).
 * - Sorted by frame; consecutive events for the same track (same youtube_id and title) collapse to the first.
 * - The latest event at or before bufferStart is kept (it says what was playing at buffer frame 0);
 *   earlier ones, and events at or after bufferEnd, are dropped.
 */
export function normalizeTimeline(events: StampedEvent[], bufferStart: number, bufferEnd: number): TimelineEvent[] {
  const sorted = [...events].sort((a, b) => a.absFrame - b.absFrame);
  const deduped: StampedEvent[] = [];
  for (const e of sorted) {
    const prev = deduped[deduped.length - 1];
    if (prev && prev.kind === e.kind && prev.youtube_id === e.youtube_id && prev.title === e.title) continue;
    deduped.push(e);
  }
  const out: TimelineEvent[] = [];
  let before: StampedEvent | undefined;
  for (const e of deduped) {
    if (e.absFrame <= bufferStart) before = e;
    else if (e.absFrame < bufferEnd) out.push(strip(e));
  }
  if (before) out.unshift(strip(before));
  return out;
}

function strip(e: StampedEvent): TimelineEvent {
  const { absFrame, ...rest } = e;
  return { frame: absFrame, ...rest };
}

export interface BuildMetaInput {
  captureId: string;
  capturedAt: Date;
  sha256: string;
  sampleRate: number;
  channels: number;
  /** absolute ring frames of the uploaded buffer [bufferStart, bufferEnd) */
  bufferStart: number;
  bufferEnd: number;
  region: Region;
  events: StampedEvent[];
  droppedQuanta: number;
  peak: number;
  tabMuted: boolean;
  markLatencyMs?: number;
  samplette?: SampletteMeta;
  input?: InputHealth;
}

export function buildCaptureMeta(i: BuildMetaInput): CaptureMeta {
  const frames = i.bufferEnd - i.bufferStart;
  const inF = i.region.inFrame - i.bufferStart;
  const outF = i.region.outFrame - i.bufferStart;
  if (!(frames > 0) || inF < 0 || outF > frames || outF <= inF) {
    throw new Error(`region [${inF}, ${outF}) outside buffer of ${frames} frames`);
  }
  const meta: CaptureMeta = {
    schema: 'capture-meta/1',
    capture_id: i.captureId,
    captured_at: i.capturedAt.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    client: { name: 'extension', version: CLIENT_VERSION },
    audio: { sha256: i.sha256, sample_rate: i.sampleRate, channels: i.channels, format: 'pcm_s24le', frames },
    region: { in_frame: inF, out_frame: outF, marked_with: i.region.markedWith },
    timeline: normalizeTimeline(i.events, i.bufferStart, i.bufferEnd),
    capture_health: {
      dropped_quanta: i.droppedQuanta,
      buffer_filled_s: Math.round((frames / i.sampleRate) * 1000) / 1000,
      playback_rate: null,
      peak: Math.min(1, i.peak),
      tab_muted: i.tabMuted,
      clamped_start: i.region.clamped,
      buffer_start_frame: i.bufferStart,
      mark_latency_ms: Math.round((i.markLatencyMs ?? 0) * 10) / 10,
    },
  };
  if (i.input) meta.capture_health.input = i.input;
  if (i.samplette) meta.samplette = i.samplette;
  return meta;
}
