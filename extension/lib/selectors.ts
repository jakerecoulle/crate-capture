// F10: every Samplette selector lives here, so a Samplette markup change is a one-file fix.
// Each field has a primary list and a fallback list (tried in order); key/tempo/year can also be found by a
// label scan ("Key", "Tempo", ...) inside the player or the Metadata dialog.
//
// SYNTHETIC: these selectors match the synthetic fixtures in tests/fixtures/pages/ (built without access to
// the live site). Re-check them against the user's real saved pages (follow-up) and bump SCRAPER_VERSION.

/** Bump on any selector or parsing change; the service stores it with every capture. */
export const SCRAPER_VERSION = 2;

export interface FieldSelectors {
  primary: string[];
  fallback: string[];
}

export interface SelectorTable {
  /** The current sample's container. Title/artist/year/id are searched inside it, so a "recently played" list elsewhere never matches. */
  player: FieldSelectors;
  title: FieldSelectors;
  artist: FieldSelectors;
  year: FieldSelectors;
  /** The player's YouTube embed (iframe src), searched inside the player only. */
  youtube: FieldSelectors;
  /** The Metadata dialog (key/tempo). Only read when already in the DOM: the scraper never opens it. */
  dialog: FieldSelectors;
  key: FieldSelectors;
  tempo: FieldSelectors;
  /** A button that opens the Metadata dialog; its presence with no dialog means "key/tempo not loaded". */
  metadataButton: FieldSelectors;
}

export const SELECTORS: SelectorTable = {
  player: { primary: ['[data-testid="sample-player"]', '.sample-player'], fallback: ['main'] },
  title: { primary: ['.sample-info .sample-title'], fallback: ['h1', 'h2'] },
  artist: { primary: ['.sample-info .sample-artist'], fallback: ['[itemprop="byArtist"]'] },
  year: { primary: ['.sample-info .sample-year'], fallback: ['[itemprop="datePublished"]'] },
  youtube: {
    primary: ['iframe.yt-embed[src]'],
    // Embeds only (review B2): a link on the page is never the playing video.
    fallback: ['iframe[src*="youtube.com/embed/"]', 'iframe[src*="youtube-nocookie.com/embed/"]'],
  },
  dialog: { primary: ['[role="dialog"].metadata-dialog'], fallback: ['[role="dialog"]', 'dialog[open]'] },
  key: { primary: ['[data-field="key"]'], fallback: [] },
  tempo: { primary: ['[data-field="tempo"]'], fallback: [] },
  metadataButton: { primary: ['button.metadata-button'], fallback: ['button[aria-label="Metadata"]'] },
};

/** Label words for the label scan (English only, plan G8). Matched case-insensitively, optional trailing colon. */
export const LABELS = {
  key: ['key'],
  tempo: ['tempo', 'bpm'],
  year: ['year', 'released', 'release year'],
} as const;

/** Text of a "Metadata" button when no metadataButton selector matches. */
export const METADATA_BUTTON_TEXT = /^metadata$/i;
