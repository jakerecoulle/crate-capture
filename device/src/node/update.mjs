// "Update available" (#193): asks GitHub for the latest release at startup and then once a day, anonymously
// (no token, no tracking), and caches the answer in the support dir (update.json). Any failure (offline,
// rate-limited, a slow or odd answer) is silent: the last known answer stays. config.json update_check:false
// turns it off. status() -> {latest, url} when that release is newer than this device, else null.
import fs from "node:fs";
import path from "node:path";

export const RELEASES_API = "https://api.github.com/repos/jakerecoulle/crate-capture/releases/latest";
export const RELEASES_PAGE = "https://github.com/jakerecoulle/crate-capture/releases/latest";
export const CHECK_EVERY_MS = 24 * 60 * 60 * 1000;
export const TIMEOUT_MS = 5000;
const PAGE_RE = /^https:\/\/github\.com\/jakerecoulle\/crate-capture\/releases\/[A-Za-z0-9._\/-]+$/;

/** "v2.3.0" / "2.3.0" / "2.3.0-rc.1" -> {core:[2,3,0], pre:""|"rc.1"}; anything else -> null. */
export function parseVersion(s) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(s ?? "").trim());
  return m ? { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ?? "" } : null;
}

/** True when `latest` is a release (not a pre-release) newer than `current`. 2.3.0 is newer than 2.3.0-rc.1. */
export function isNewer(latest, current) {
  const l = parseVersion(latest), c = parseVersion(current);
  if (!l || !c || l.pre) return false;
  for (let i = 0; i < 3; i++) if (l.core[i] !== c.core[i]) return l.core[i] > c.core[i];
  return c.pre !== "";
}

/** The release page to open: GitHub's html_url when it is this repo's release page, else the latest page. */
export function pageOf(htmlUrl) {
  return typeof htmlUrl === "string" && PAGE_RE.test(htmlUrl) ? htmlUrl : RELEASES_PAGE;
}

export function createUpdateChecker({
  currentVersion, enabled = true, url = RELEASES_API, cacheFile = null, fetchFn = globalThis.fetch,
  now = () => Date.now(), everyMs = CHECK_EVERY_MS, timeoutMs = TIMEOUT_MS, log = () => {}, onChange = () => {},
} = {}) {
  let known = null;   // {latest, url, checked_at}
  let timer = null, stopped = false, inflight = null;

  const status = () => (enabled && known && isNewer(known.latest, currentVersion) ? { latest: known.latest, url: known.url } : null);

  function readCache() {
    if (!cacheFile) return null;
    try {
      const c = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
      if (c && typeof c.latest === "string" && parseVersion(c.latest) && Number.isFinite(c.checked_at)) return { latest: c.latest.replace(/^v/, ""), url: pageOf(c.url), checked_at: c.checked_at };
    } catch { /* no cache yet, or a broken one */ }
    return null;
  }
  function writeCache(k) {
    if (!cacheFile) return;
    try { fs.mkdirSync(path.dirname(cacheFile), { recursive: true }); fs.writeFileSync(cacheFile, JSON.stringify(k) + "\n"); } catch { /* silent */ }
  }

  /** One check. Resolves to status(); never rejects. */
  function check() {
    if (!enabled || typeof fetchFn !== "function") return Promise.resolve(status());
    if (inflight) return inflight;
    inflight = (async () => {
      const before = JSON.stringify(status());
      const ac = new AbortController();
      const t = setTimeout(() => ac.abort(), timeoutMs);
      try {
        const r = await fetchFn(url, { signal: ac.signal, headers: { Accept: "application/vnd.github+json", "User-Agent": "crate-capture-device" } });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const j = await r.json();
        if (!j || j.draft || j.prerelease) throw new Error("not a release");
        const v = parseVersion(j.tag_name);
        if (!v || v.pre) throw new Error(`tag ${String(j.tag_name).slice(0, 40)}`);
        known = { latest: v.core.join("."), url: pageOf(j.html_url), checked_at: now() };
        writeCache(known);
      } catch (e) {
        log("DEBUG", `update check: ${e?.name === "AbortError" ? "timed out" : e?.message ?? e}`);
      } finally {
        clearTimeout(t);
        inflight = null;
      }
      const after = status();
      if (JSON.stringify(after) !== before) { try { onChange(after); } catch { /* silent */ } }
      return after;
    })();
    return inflight;
  }

  function schedule(ms) {
    if (stopped) return;
    timer = setTimeout(async () => { await check(); schedule(everyMs); }, Math.max(0, ms));
    timer.unref?.();
  }

  return {
    status,
    check,
    /** Load the cache; check now unless it is less than everyMs old; then once every everyMs. */
    start() {
      if (!enabled) return;
      stopped = false;
      known = readCache();
      if (known) { const s = status(); if (s) { try { onChange(s); } catch { /* silent */ } } }
      schedule(known ? known.checked_at + everyMs - now() : 0);
    },
    stop() { stopped = true; clearTimeout(timer); timer = null; },
  };
}
