// "Update available" in the popup (#193). The device checks GitHub once a day and reports
// `update: {latest, url} | null` in GET /v2/status, so the extension needs no new permission.
// Pure: updateOf() validates what the device sent, updateBannerHtml() is what the popup shows.

export interface UpdateInfo {
  latest: string;
  url: string;
}

const VERSION_RE = /^\d+\.\d+\.\d+$/;
const PAGE_RE = /^https:\/\/github\.com\/jakerecoulle\/crate-capture\/releases\/[A-Za-z0-9._/-]+$/;
export const RELEASES_PAGE = 'https://github.com/jakerecoulle/crate-capture/releases/latest';

export const UPDATE_STEPS = [
  'Download the zip from the release page.',
  'Replace the Crate Capture folder in your Music folder with the new one.',
  'In chrome://extensions, click the reload arrow on Crate Capture.',
  'In Live, remove the Crate Capture device and add it again (or reopen the set).',
];

/** The device's `update` field, if it is a plain x.y.z and a link to this repo's releases; else null. */
export function updateOf(u: unknown): UpdateInfo | null {
  if (!u || typeof u !== 'object') return null;
  const { latest, url } = u as { latest?: unknown; url?: unknown };
  if (typeof latest !== 'string' || !VERSION_RE.test(latest)) return null;
  return { latest, url: typeof url === 'string' && PAGE_RE.test(url) ? url : RELEASES_PAGE };
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** "Update available (v2.3.0) — Download", plus a "How to update" disclosure. "" when there is no update. */
export function updateBannerHtml(u: UpdateInfo | null | undefined): string {
  if (!u) return '';
  const steps = UPDATE_STEPS.map((s) => `<li>${esc(s)}</li>`).join('');
  return `<div class="upd-row"><span>Update available (v${esc(u.latest)}) — </span><a id="update-link" href="${esc(u.url)}" target="_blank" rel="noopener noreferrer">Download</a></div>`
    + `<details id="update-how"><summary>How to update</summary><ol>${steps}</ol></details>`;
}
