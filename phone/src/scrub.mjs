// Report scrubber (#183, contracts/relay-v1.md "Reports"). One plain ES module with no imports, so the same
// file runs in the device (Node), the relay Worker and the phone PWA. The canonical copy is
// device/src/node/scrub.mjs; cloud/src/scrub.mjs and phone/src/scrub.mjs are byte-identical copies
// (device/test/node/scrub.test.mjs checks). Edit this one, then copy it.
//
//   scrubText(s, opts)    one string: paths, emails, IPs, tokens, pairing codes, URL queries, titles, secrets
//   scrubReport(r, opts)  a whole report object: every string scrubbed, title-like keys hashed, secret-like
//                         keys dropped, sizes capped (MAX_REPORT_CHARS of JSON in all)
//   hashTitle(s)          a stable short placeholder for a track or tab title: "title#0k3j9xq"
// opts: { titles?: string[] (replaced by their hash wherever they appear), secrets?: string[] (home dir,
//         user name, computer name...: replaced by "<redacted>") }

export const MAX_REPORT_CHARS = 200_000;
export const MAX_STRING = 4000;
export const MAX_NOTE = 2000;
export const MAX_LOG_LINES = 300;
export const MAX_LOG_LINE = 500;
export const MAX_ARRAY = 50;
export const MAX_KEYS = 40;
export const MAX_DEPTH = 5;

const TITLE_RE = /^title#[0-9a-z]{7}$/;
/** Keys whose string values are titles or names: hashed, never shown. */
export const TITLE_KEYS = /^(title|titles|track_name|track_names|tab_title|tab_titles|name|names|mac_name|phone_name|phone_names|song_name|set_name)$/i;
/** Keys whose values are never sent at all. */
export const SECRET_KEYS = /(token|secret|password|passwd|cookie|authorization|^k$|k_e2e|api_?key|private)/i;

/** FNV-1a, 32 bit: sync and the same in Node, workerd and browsers. Placeholders, not security. */
function fnv1a(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export function hashTitle(s) {
  const t = String(s ?? "");
  if (TITLE_RE.test(t)) return t;
  return "title#" + fnv1a(t.trim().normalize("NFC")).toString(36).padStart(7, "0");
}

const API_ROOTS = new Set(["v1", "v2", "pair", "report", "p", "lom"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE_CH = "[2-9A-HJ-NP-Z]";
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function cut(s, max) {
  return s.length > max ? s.slice(0, max) + "…(cut)" : s;
}

/** Scrubs one string. Idempotent: scrubbing twice gives the same text. */
export function scrubText(input, opts = {}) {
  if (input === null || input === undefined) return "";
  // eslint-disable-next-line no-control-regex
  let s = String(input).slice(0, MAX_STRING * 4).replace(/[\u0000-\u0008\u000b-\u001f\u007f\u2028\u2029]/g, " ");

  // Titles first (longest first, so a title inside another is not half-replaced). Caller secrets go last, so
  // the patterns below still see whole paths and emails.
  const titles = [...new Set((opts.titles ?? []).filter((t) => typeof t === "string" && t.trim().length >= 2))]
    .sort((a, b) => b.length - a.length);
  for (const t of titles) s = s.split(t).join(hashTitle(t));

  // URLs: keep scheme, host and path; drop the query string and fragment (pairing keys live in the fragment).
  s = s.replace(/\bfile:\/\/[^\s"'<>]*/gi, "<path>");
  s = s.replace(/\b((?:https?|wss?):\/\/[^\s"'<>?#]*)([?#](?!<q>)[^\s"'<>]*)?/gi, (_m, base, q) => base + (q ? "?<q>" : ""));
  // Emails, then bearer tokens.
  s = s.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "<email>");
  s = s.replace(/\b(Bearer)\s+(?!<token>)[^\s"',;]+/gi, "$1 <token>");
  // Paths: Windows, UNC, ~/..., then absolute Unix paths (route paths like /v1/... and /pair stay).
  s = s.replace(/\b[A-Za-z]:\\[^\s"'<>|]*/g, "<path>");
  s = s.replace(/\\\\[^\s"'<>|\\]+\\[^\s"'<>|]*/g, "<path>");
  s = s.replace(/(^|[\s"'=(\[,])~[A-Za-z0-9._-]*[/\\][^\s"'<>,)\]]*/g, "$1<path>");
  s = s.replace(/(^|[\s"'=(\[,])(\/[^\s"'<>,;)\]]+)/g, (m, pre, p) => {
    const segs = p.split("/").filter(Boolean);
    if (!segs.length) return m;
    const root = segs[0].replace(/[:?#].*$/, "");
    if (API_ROOTS.has(root)) return m;
    if (segs.length === 1 && !/^(Users|home|private|tmp|var|Volumes|opt|Library|Applications|System|root|mnt|etc)$/.test(root)) return m;
    return pre + "<path>";
  });
  // IPv6 before IPv4 (::ffff:1.2.3.4). Clock times (12:34:56) have two colons and no "::", so they stay.
  const v4 = "(?:(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)\\.){3}(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
  s = s.replace(new RegExp(`(?<![0-9A-Fa-f:])(?:[0-9A-Fa-f]{1,4}:){4,7}[0-9A-Fa-f]{1,4}(?![0-9A-Fa-f:])`, "g"), "<ip>");
  s = s.replace(new RegExp(`(?<![0-9A-Fa-f:])(?:[0-9A-Fa-f]{1,4}(?::[0-9A-Fa-f]{1,4}){0,6})?::(?:[0-9A-Fa-f]{1,4}(?::[0-9A-Fa-f]{1,4}){0,6})?(?::${v4})?(?![0-9A-Fa-f:])`, "g"),
    (m) => (m === "::" ? m : "<ip>"));
  s = s.replace(new RegExp(`(?<![\\d.])${v4}(?!\\d|\\.\\d)`, "g"), (m) => (m === "127.0.0.1" || m === "0.0.0.0" ? m : "<ip>"));
  // Pairing codes: K7Q-4MZ anywhere, K7Q4MZ after "code".
  s = s.replace(new RegExp(`(?<![A-Za-z0-9])${CODE_CH}{3}-${CODE_CH}{3}(?![A-Za-z0-9])`, "g"), "<code>");
  s = s.replace(new RegExp(`(\\b[Cc][Oo][Dd][Ee]["']?\\s*[:=]\\s*["']?)${CODE_CH}{6}(?![A-Za-z0-9])`, "g"), "$1<code>");
  // base64url tokens over 20 characters. UUIDs (drop ids) stay; so do long lowercase words like
  // waiting_for_recording (a token has a digit or mixed case).
  s = s.replace(/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{21,}(?![A-Za-z0-9_-])/g, (m) => {
    if (UUID_RE.test(m)) return m;
    if (/\d/.test(m) || (/[a-z]/.test(m) && /[A-Z]/.test(m))) return "<token>";
    return m;
  });
  const secrets = [...new Set((opts.secrets ?? []).filter((t) => typeof t === "string" && t.trim().length >= 3))]
    .sort((a, b) => b.length - a.length);
  for (const t of secrets) s = s.replace(new RegExp(escRe(t), "gi"), "<redacted>");
  return cut(s, opts.max ?? MAX_STRING);
}

function scrubValue(v, opts, depth, key) {
  if (v === null || typeof v === "boolean") return v;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string") {
    if (key && TITLE_KEYS.test(key)) return hashTitle(v);
    return scrubText(v, opts);
  }
  if (depth >= MAX_DEPTH) return "<cut>";
  if (Array.isArray(v)) {
    const isLog = key === "log_tail";
    const items = isLog ? v.slice(-MAX_LOG_LINES) : v.slice(0, MAX_ARRAY);
    return items.map((x) => (isLog && typeof x === "string"
      ? scrubText(x, { ...opts, max: MAX_LOG_LINE })
      : scrubValue(x, opts, depth + 1, key && TITLE_KEYS.test(key) ? key : undefined)));
  }
  if (typeof v === "object") {
    const out = {};
    let n = 0;
    for (const [k, x] of Object.entries(v)) {
      if (n++ >= MAX_KEYS) break;
      const kk = scrubText(k, { ...opts, max: 64 });
      if (SECRET_KEYS.test(k)) { out[kk] = "<redacted>"; continue; }
      if (k === "note") { out[kk] = scrubText(x, { ...opts, max: MAX_NOTE }); continue; }
      out[kk] = scrubValue(x, opts, depth + 1, k);
    }
    return out;
  }
  return null;
}

/** Scrubs a whole report and caps it at MAX_REPORT_CHARS of JSON (oldest log lines go first). */
export function scrubReport(report, opts = {}) {
  const src = report && typeof report === "object" && !Array.isArray(report) ? { ...report } : {};
  if (typeof src.log_tail === "string") src.log_tail = src.log_tail.split(/\r?\n/);
  const out = scrubValue(src, opts, 0, undefined);
  const size = () => JSON.stringify(out).length;
  const max = opts.maxChars ?? MAX_REPORT_CHARS;
  if (Array.isArray(out.log_tail)) {
    while (out.log_tail.length && size() > max) out.log_tail.splice(0, Math.max(1, Math.ceil(out.log_tail.length / 10)));
  }
  for (const k of Object.keys(out)) {
    if (size() <= max) break;
    if (k !== "source" && k !== "versions") delete out[k];
  }
  return out;
}
