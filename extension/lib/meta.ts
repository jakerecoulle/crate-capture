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
  frame: number; // relative to the start of the uploaded buffer
}

/**
 * Content script → background message (F10 sends this; the generic handler accepts any v1 kind).
 * `samplette` is the page's current metadata, attached to the capture at mark out.
 */
export interface TimelineMessage {
  type: 'timeline';
  event: TimelineEventInput;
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
  capture_health: { dropped_quanta: number; buffer_filled_s: number; playback_rate: number | null };
  samplette?: SampletteMeta;
}

export function isTimelineMessage(m: unknown): m is TimelineMessage {
  const x = m as TimelineMessage;
  return !!x && x.type === 'timeline' && !!x.event && x.event.kind === 'track';
}

/**
 * Convert absolute-frame events to buffer-relative frames for a buffer [bufferStart, bufferEnd).
 * - Events are sorted by frame.
 * - The latest event at or before bufferStart is kept and clamped to frame 0 (it says what was playing).
 * - Earlier ones and events at or after bufferEnd are dropped.
 */
export function normalizeTimeline(events: StampedEvent[], bufferStart: number, bufferEnd: number): TimelineEvent[] {
  const sorted = [...events].sort((a, b) => a.absFrame - b.absFrame);
  const out: TimelineEvent[] = [];
  let before: StampedEvent | undefined;
  for (const e of sorted) {
    if (e.absFrame <= bufferStart) before = e;
    else if (e.absFrame < bufferEnd) out.push(strip(e, e.absFrame - bufferStart));
  }
  if (before) out.unshift(strip(before, 0));
  return out;
}

function strip(e: StampedEvent, frame: number): TimelineEvent {
  const { absFrame: _, ...rest } = e;
  return { frame, ...rest };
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
  samplette?: SampletteMeta;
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
    },
  };
  if (i.samplette) meta.samplette = i.samplette;
  return meta;
}
