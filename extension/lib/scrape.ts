// F10: Samplette scraper (read-only) and the track watcher that turns page changes into F3 timeline messages.
// Rules (charter ToS decision, wave 2 F10 ruling): read what is already in the DOM of the top frame; never
// click, never open the Metadata dialog, never fetch, never touch the YouTube iframe's content.
// scrape() never throws: every field is extracted under its own guard and problems become `warnings`.

import type { SampletteMeta, TimelineEventInput, TimelineMessage } from './meta';
import { LABELS, METADATA_BUTTON_TEXT, SCRAPER_VERSION, SELECTORS, type FieldSelectors, type SelectorTable } from './selectors';

export type Field = 'title' | 'artist' | 'year' | 'youtube_id' | 'key' | 'tempo';
export type Source = 'primary' | 'fallback' | 'label' | 'none';
const FIELDS: Field[] = ['title', 'artist', 'year', 'youtube_id', 'key', 'tempo'];

export const MAX_TEXT = 500;
export const TEMPO_MIN = 20;
export const TEMPO_MAX = 400;
export const YEAR_MIN = 1000;

// ---------- text and value parsers (pure) ----------

const PLACEHOLDERS = new Set(['', '-', '–', '—', '?', 'n/a', 'na', 'none', 'unknown', 'no data', 'null', 'undefined']);

/** NFC, control chars and NBSP to spaces, whitespace collapsed, trimmed, capped. Placeholders -> null. */
export function cleanText(s: string | null | undefined): string | null {
  if (s == null) return null;
  let t = s.normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f\u00a0\u200b\u2028\u2029]/g, ' ');
  t = t.replace(/\s+/g, ' ').trim();
  if (PLACEHOLDERS.has(t.toLowerCase())) return null;
  if (t.length > MAX_TEXT) t = t.slice(0, MAX_TEXT).trimEnd();
  return t;
}

/** Plain tempo in BPM: "85", "85.5", "85 BPM", "Tempo: 85 bpm". Anything ambiguous returns null (R1). */
export function parseTempo(s: string | null): number | null {
  if (s == null) return null;
  const t = s.trim().replace(/^(tempo|bpm)\s*:?\s*/i, '');
  const m = /^(\d{1,3}(?:\.\d{1,3})?)\s*(?:bpm)?$/i.exec(t);
  if (!m) return null;
  const v = Number(m[1]);
  return Number.isFinite(v) && v >= TEMPO_MIN && v <= TEMPO_MAX ? v : null;
}

const NATURAL: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
/** Project spelling, common.v1.json#/$defs/key_name. */
export const PITCH_NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'] as const;

/**
 * "D minor", "Dm", "D# Min", "E♭ major", "eb maj" -> "<tonic> major|minor" in the project spelling.
 * A key with no mode, Camelot / Open Key codes and anything else -> null (never guess a mode: R1).
 */
export function parseKey(s: string | null): string | null {
  if (s == null) return null;
  const t = s.trim().replace(/^key\s*:?\s*/i, '').replace(/\s+/g, ' ');
  const m = /^([A-Ga-g])\s?(#|♯|b|♭)?\s?(major|maj|minor|min|m)$/i.exec(t);
  if (!m) return null;
  const [, letter, acc, modeRaw] = m;
  // A bare "m" must be lower case ("Dm"); "DM" is ambiguous in the wild, so reject it.
  if (modeRaw === 'M') return null;
  const mode = /^maj/i.test(modeRaw) ? 'major' : 'minor';
  let pc = NATURAL[letter.toUpperCase()];
  if (acc === '#' || acc === '♯') pc += 1;
  if (acc === 'b' || acc === '♭') pc -= 1;
  return `${PITCH_NAMES[(pc + 12) % 12]} ${mode}`;
}

/** Exactly one 4-digit year, 1000..now+1 ("1972", "Released 1972"). Ranges, "c. 1972", "72" -> null. */
export function parseYear(s: string | null, now = new Date()): number | null {
  if (s == null) return null;
  const t = s.trim().replace(/^(year|released|release year)\s*:?\s*/i, '');
  if (!/^\d{4}$/.test(t)) return null;
  const y = Number(t);
  return y >= YEAR_MIN && y <= now.getUTCFullYear() + 1 ? y : null;
}

const YT_ID = /^[A-Za-z0-9_-]{11}$/;
const YT_HOSTS = /(^|\.)(youtube\.com|youtube-nocookie\.com|youtu\.be)$/i;

/** YouTube video id (11 chars) from embed, watch, youtu.be, shorts or nocookie URLs; else null. */
export function youtubeIdFromUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let u: URL;
  try {
    u = new URL(raw, 'https://www.youtube.com');
  } catch {
    return null;
  }
  if (!YT_HOSTS.test(u.hostname)) return null;
  let id: string | null = null;
  if (/youtu\.be$/i.test(u.hostname)) id = u.pathname.split('/')[1] ?? null;
  else if (u.pathname === '/watch') id = u.searchParams.get('v');
  else {
    const m = /^\/(embed|shorts|v|live)\/([^/?#]+)/.exec(u.pathname);
    id = m ? m[2] : null;
  }
  return id && YT_ID.test(id) ? id : null;
}

/** Start offset (s) in a YouTube URL (`start=` or `t=`), used only to notice seeks done by reloading the embed. */
export function youtubeStart(raw: string | null | undefined): number | null {
  if (!raw) return null;
  try {
    const u = new URL(raw, 'https://www.youtube.com');
    const v = u.searchParams.get('start') ?? u.searchParams.get('t');
    if (v == null) return null;
    const n = Number(v.replace(/s$/, ''));
    return Number.isFinite(n) && n >= 0 ? n : null;
  } catch {
    return null;
  }
}

/** origin + path only: query strings and hashes can hold session ids (G6). */
export function pageUrl(raw: string): string {
  try {
    const u = new URL(raw);
    return u.origin + u.pathname;
  } catch {
    return '';
  }
}

// ---------- DOM extraction ----------

export interface ScrapeResult {
  meta: SampletteMeta;
  sources: Record<Field, Source>;
  /** The player container exists (a sample view, possibly still loading). */
  playerPresent: boolean;
  /** start= / t= of the embed URL, for seek observation (G10). */
  ytStart: number | null;
  /** The Metadata dialog node and its raw key/tempo text, for stale-dialog detection (R03). */
  dialog: Element | null;
  keyText: string | null;
  tempoText: string | null;
}

interface Found {
  el: Element;
  source: Source;
}

function first(scope: ParentNode, fs: FieldSelectors): Found | null {
  for (const [list, source] of [[fs.primary, 'primary'], [fs.fallback, 'fallback']] as const) {
    for (const sel of list) {
      const el = scope.querySelector(sel);
      if (el) return { el, source };
    }
  }
  return null;
}

function textOf(el: Element): string | null {
  return cleanText(el.textContent);
}

/** A "Label: value" pair: an element whose whole text is the label, value in the next element sibling, or inline after a colon. */
function labelScan(scope: ParentNode, labels: readonly string[]): string | null {
  const nodes = scope.querySelectorAll('dt, th, label, span, strong, b, div, p, li');
  const n = Math.min(nodes.length, 2000);
  for (let i = 0; i < n; i++) {
    const el = nodes[i];
    if (el.children.length > 2) continue;
    const t = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (t.length > 80) continue;
    for (const label of labels) {
      const re = new RegExp(`^${label}\\s*:?$`, 'i');
      if (re.test(t)) {
        const sib = el.nextElementSibling;
        if (sib) return cleanText(sib.textContent);
      }
      const inline = new RegExp(`^${label}\\s*:\\s*(.+)$`, 'i').exec(t);
      if (inline && el.children.length === 0) return cleanText(inline[1]);
    }
  }
  return null;
}

function emptySources(): Record<Field, Source> {
  return { title: 'none', artist: 'none', year: 'none', youtube_id: 'none', key: 'none', tempo: 'none' };
}

/**
 * Read the current sample's metadata from the page. Pure: no DOM writes, no events, no network.
 * Never throws; each field failure becomes `scrape_error:<field>` and that field is null.
 */
export function scrape(doc: Document, url: string, sel: SelectorTable = SELECTORS, now = new Date()): ScrapeResult {
  const warnings: string[] = [];
  const sources = emptySources();
  const meta: SampletteMeta = {
    page_url: pageUrl(url),
    title: null,
    artist: null,
    year: null,
    youtube_id: null,
    key: null,
    tempo: null,
    scraper_version: SCRAPER_VERSION,
    warnings,
  };
  const res: ScrapeResult = { meta, sources, playerPresent: false, ytStart: null, dialog: null, keyText: null, tempoText: null };
  const unparsed = new Set<Field>();
  const errored = new Set<Field>();
  let keyTempoNotLoaded = false;
  let splitFromTitle = false;

  const guard = (field: Field | 'player' | 'dialog', fn: () => void) => {
    try {
      fn();
    } catch {
      if (field === 'player' || field === 'dialog') {
        warnings.push(`scrape_error:${field}`);
      } else {
        errored.add(field);
        (meta as unknown as Record<string, unknown>)[field] = null;
      }
    }
  };

  let scope: ParentNode = doc;
  guard('player', () => {
    const p = first(doc, sel.player);
    if (p) {
      scope = p.el;
      res.playerPresent = p.source === 'primary' || !!first(p.el, sel.youtube);
    }
  });

  guard('title', () => {
    const f = first(scope, sel.title);
    if (!f) return;
    meta.title = textOf(f.el);
    if (meta.title) sources.title = f.source;
  });
  guard('artist', () => {
    const f = first(scope, sel.artist);
    if (!f) return;
    meta.artist = textOf(f.el);
    if (meta.artist) sources.artist = f.source;
  });
  // G7: only when no artist node exists, split "Artist - Title" on the first " - ".
  guard('artist', () => {
    if (meta.artist || !meta.title) return;
    const i = meta.title.indexOf(' - ');
    if (i <= 0 || i + 3 >= meta.title.length) return;
    meta.artist = meta.title.slice(0, i).trim();
    meta.title = meta.title.slice(i + 3).trim();
    sources.artist = sources.title;
    splitFromTitle = true;
  });
  guard('year', () => {
    const f = first(scope, sel.year);
    let raw: string | null = null;
    if (f) {
      raw = textOf(f.el);
      if (raw) sources.year = f.source;
    }
    if (!raw) {
      raw = labelScan(scope, LABELS.year);
      if (raw) sources.year = 'label';
    }
    if (raw == null) return;
    meta.year = parseYear(raw, now);
    if (meta.year == null) {
      unparsed.add('year');
      sources.year = 'none';
    }
  });
  guard('youtube_id', () => {
    const f = first(scope, sel.youtube) ?? first(doc, sel.youtube);
    if (!f) return;
    const raw = f.el.getAttribute('src') ?? f.el.getAttribute('href');
    meta.youtube_id = youtubeIdFromUrl(raw);
    res.ytStart = youtubeStart(raw);
    if (meta.youtube_id) sources.youtube_id = f.source;
    else unparsed.add('youtube_id');
  });

  let dialog: Element | null = null;
  guard('dialog', () => {
    const f = first(doc, sel.dialog);
    dialog = f ? f.el : null;
    res.dialog = dialog;
    if (!dialog) {
      const btn =
        first(doc, sel.metadataButton)?.el ??
        Array.from(doc.querySelectorAll('button')).find((b) => METADATA_BUTTON_TEXT.test((b.textContent ?? '').trim()));
      keyTempoNotLoaded = !!btn;
    }
  });
  for (const field of ['key', 'tempo'] as const) {
    guard(field, () => {
      const where: ParentNode | null = dialog;
      if (!where) return;
      const f = first(where, sel[field]);
      let raw: string | null = null;
      if (f) {
        raw = textOf(f.el);
        if (raw) sources[field] = f.source;
      }
      if (!raw) {
        raw = labelScan(where, LABELS[field]);
        if (raw) sources[field] = 'label';
      }
      if (field === 'key') res.keyText = raw;
      else res.tempoText = raw;
      if (raw == null) return;
      const v = field === 'key' ? parseKey(raw) : parseTempo(raw);
      if (field === 'key') meta.key = v as string | null;
      else meta.tempo = v as number | null;
      if (v == null) {
        unparsed.add(field);
        sources[field] = 'none';
      }
    });
  }

  // Warnings, in field order: exactly one per missing field.
  for (const f of FIELDS) {
    if (meta[f] != null) continue;
    if (errored.has(f)) warnings.push(`scrape_error:${f}`);
    else if (unparsed.has(f)) warnings.push(f === 'youtube_id' ? 'youtube_id_unparsed' : `${f}_unparsed`);
    else if ((f === 'key' || f === 'tempo') && keyTempoNotLoaded) {
      if (!warnings.includes('key_tempo_not_loaded')) warnings.push('key_tempo_not_loaded');
    } else warnings.push(`no_${f}`);
  }
  if (splitFromTitle) warnings.push('artist_from_title');
  if (FIELDS.every((f) => meta[f] == null)) warnings.push('layout_changed');
  return res;
}

// ---------- track watcher ----------

export interface WatcherOptions {
  send(m: TimelineMessage): void;
  /** Called when the observations change (seek counter), for chrome.storage.local. */
  onObservation?(o: Observations): void;
  /** Quiet time after the first mutation of a burst before scraping (ms). */
  debounceMs?: number;
  /** A new track (or leaving the player) is confirmed by a second scrape this much later (ms). */
  holdMs?: number;
}

export interface Observations {
  tracks: number;
  /** Same video id, embed URL start changed: a seek done by reloading the embed (G10, input to F21). */
  seeks: number;
  last_seek_at: string | null;
}

interface Current {
  identity: string;
  event: TimelineEventInput;
  blockJson: string;
  ytStart: number | null;
  seeked: boolean;
  /** Title of the track before this one (R02). */
  prevTitle: string | null;
  /** The dialog as it was for the previous track (R03). */
  prevDialog: DialogState | null;
  /** The dialog and the title as the DOM showed them at the last scrape of this track. */
  dialogNow: DialogState | null;
  domTitle: string | null;
}

interface DialogState {
  el: Element;
  keyText: string | null;
  tempoText: string | null;
}

function dialogState(s: ScrapeResult): DialogState | null {
  return s.dialog ? { el: s.dialog, keyText: s.keyText, tempoText: s.tempoText } : null;
}

const LEFT = 'left';

function identityOf(s: ScrapeResult): string | null {
  if (s.meta.youtube_id) return `yt:${s.meta.youtube_id}`;
  if (s.meta.title) return `t:${s.meta.title}|${s.meta.artist ?? ''}`;
  return null;
}

/**
 * Turns DOM changes into `track` timeline messages: exactly one per real track change, none for DOM churn.
 * poke() on every mutation burst. The first poke schedules a scrape after debounceMs; a new identity is
 * confirmed by a second scrape holdMs later (so the new title/artist/dialog have time to render).
 * The event fields are frozen per track; later changes for the same track resend the same event with a
 * refreshed samplette block (F3's normalizeTimeline collapses them, so no false boundary).
 */
export class TrackWatcher {
  readonly debounceMs: number;
  readonly holdMs: number;
  observations: Observations = { tracks: 0, seeks: 0, last_seek_at: null };
  private cur: Current | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private snap: (() => ScrapeResult) | null = null;

  constructor(private readonly opts: WatcherOptions) {
    this.debounceMs = opts.debounceMs ?? 50;
    this.holdMs = opts.holdMs ?? 100;
  }

  poke(snapshot: () => ScrapeResult): void {
    this.snap = snapshot;
    if (this.timer) return;
    this.timer = setTimeout(() => this.settle(false), this.debounceMs);
  }

  /** pagehide or route out of Samplette: replace the block with an empty one at once. */
  leave(url: string): void {
    this.cancel();
    if (this.cur && this.cur.identity !== LEFT) this.emitLeft(url);
  }

  cancel(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private settle(confirm: boolean): void {
    this.timer = null;
    if (!this.snap) return;
    let s: ScrapeResult;
    try {
      s = this.snap();
    } catch {
      return;
    }
    const id = identityOf(s);
    const cur = this.cur;

    // Same track: id arrived later for a track first seen by title (T12), or plain refresh.
    const upgraded =
      !!cur && cur.identity.startsWith('t:') && cur.event.youtube_id == null && !!s.meta.youtube_id && cur.event.title === s.meta.title;
    if (cur && id && (id === cur.identity || upgraded)) {
      if (upgraded) cur.identity = id;
      if (s.ytStart !== cur.ytStart) {
        if (s.ytStart != null) this.noteSeek(cur);
        cur.ytStart = s.ytStart;
      }
      this.refresh(cur, s);
      return;
    }

    const leaving = !id && !s.playerPresent && !!cur && cur.identity !== LEFT;
    const newTrack = !!id;
    if (!newTrack && !leaving) return; // loading state, or nothing on the page
    if (!confirm) {
      this.timer = setTimeout(() => this.settle(true), this.holdMs);
      return;
    }
    if (leaving) return this.emitLeft(s.meta.page_url);
    this.emitNew(s, id as string);
  }

  private emitNew(s: ScrapeResult, identity: string): void {
    const prev = this.cur && this.cur.identity !== LEFT ? this.cur : null;
    const next: Current = {
      identity,
      event: { kind: 'track', youtube_id: null, title: null, artist: null },
      blockJson: '',
      ytStart: s.ytStart,
      seeked: false,
      prevTitle: prev ? prev.domTitle : null,
      prevDialog: prev ? prev.dialogNow : null,
      dialogNow: dialogState(s),
      domTitle: s.meta.title,
    };
    const block = this.block(next, s);
    next.event = { kind: 'track', youtube_id: block.youtube_id, title: block.title, artist: block.artist };
    next.blockJson = JSON.stringify(block);
    this.cur = next;
    this.observations = { ...this.observations, tracks: this.observations.tracks + 1 };
    this.opts.send({ type: 'timeline', event: { ...next.event }, samplette: block });
  }

  private refresh(cur: Current, s: ScrapeResult): void {
    cur.dialogNow = dialogState(s);
    cur.domTitle = s.meta.title;
    const block = this.block(cur, s);
    const json = JSON.stringify(block);
    if (json === cur.blockJson) return;
    cur.blockJson = json;
    this.opts.send({ type: 'timeline', event: { ...cur.event }, samplette: block });
  }

  /** The samplette block for the current track, with the R02/R03 safety checks applied. */
  private block(cur: Current, s: ScrapeResult): SampletteMeta {
    const m = { ...s.meta, warnings: [...s.meta.warnings] };
    // R02: the id changed but the title is the previous track's: the DOM has not caught up. Drop everything but the id.
    if (m.youtube_id && cur.prevTitle && m.title === cur.prevTitle) {
      m.title = m.artist = null;
      m.year = null;
      m.key = m.tempo = null;
      m.warnings = m.warnings.filter((w) => !/^(no_(title|artist|year|key|tempo)|artist_from_title|key_tempo_not_loaded)$/.test(w));
      m.warnings.push('meta_inconsistent');
    }
    // R03: the Metadata dialog is the same node with the same text as for the previous track: stale.
    const pd = cur.prevDialog;
    if (pd && s.dialog === pd.el) {
      if (m.key != null && s.keyText === pd.keyText) {
        m.key = null;
        m.warnings.push('key_stale');
      }
      if (m.tempo != null && s.tempoText === pd.tempoText) {
        m.tempo = null;
        m.warnings.push('tempo_stale');
      }
    }
    if (cur.seeked) m.warnings.push('seek_observed');
    return m;
  }

  private noteSeek(cur: Current): void {
    cur.seeked = true;
    this.observations = { ...this.observations, seeks: this.observations.seeks + 1, last_seek_at: new Date().toISOString() };
    this.opts.onObservation?.(this.observations);
  }

  private emitLeft(url: string): void {
    const block: SampletteMeta = {
      page_url: pageUrl(url) || url,
      title: null,
      artist: null,
      year: null,
      youtube_id: null,
      key: null,
      tempo: null,
      scraper_version: SCRAPER_VERSION,
      warnings: ['no_sample_loaded'],
    };
    const event: TimelineEventInput = { kind: 'track', youtube_id: null, title: null, artist: null };
    this.cur = {
      identity: LEFT,
      event,
      blockJson: JSON.stringify(block),
      ytStart: null,
      seeked: false,
      prevTitle: null,
      prevDialog: null,
      dialogNow: null,
      domTitle: null,
    };
    this.opts.send({ type: 'timeline', event: { ...event }, samplette: block });
  }
}
