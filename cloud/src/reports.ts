// POST /v1/reports (contracts/relay-v1.md "Reports", #183): a scrubbed support report becomes an issue in the
// private reports repo. The relay stores nothing: it validates, scrubs again, and forwards to GitHub.
import { MAX_NOTE, scrubReport } from './scrub.mjs';
import { b64url, randomBytes } from './util';

export const MAX_REPORT_BYTES = 256 * 1024;
export const REPORTS_PER_CLIENT_DAY = 5;
export const REPORTS_PER_DAY = 500;
export const DEFAULT_REPORTS_REPO = 'jakerecoulle/crate-capture-private';
export const SOURCES = ['device', 'extension', 'phone'] as const;
export type Source = (typeof SOURCES)[number];
/** GitHub's issue body limit is 65 536 characters; stay well under it. */
const MAX_ISSUE_BODY = 60_000;
const CODE_RE = /^[A-Z][A-Z0-9_]{1,39}$/;
const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

export type Report = {
  source: Source;
  versions: Record<string, string>;
  os: unknown;
  note: string;
  errors: Record<string, unknown>[];
  log_tail: string[];
  [k: string]: unknown;
};

/** Checks the shape. Returns the problem in plain words, or null. */
export function invalid(b: unknown): string | null {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return 'body must be a JSON object';
  const r = b as Record<string, unknown>;
  if (!SOURCES.includes(r.source as Source)) return 'source: device, extension or phone';
  if (r.versions !== undefined && (typeof r.versions !== 'object' || r.versions === null || Array.isArray(r.versions))) return 'versions: an object';
  if (r.note !== undefined && typeof r.note !== 'string') return 'note: a string';
  if (typeof r.note === 'string' && r.note.length > MAX_NOTE * 2) return `note: at most ${MAX_NOTE} characters`;
  if (r.errors !== undefined && !Array.isArray(r.errors)) return 'errors: an array';
  if (Array.isArray(r.errors) && r.errors.some((e) => !e || typeof e !== 'object' || Array.isArray(e))) return 'errors: objects';
  if (r.log_tail !== undefined && typeof r.log_tail !== 'string' && !(Array.isArray(r.log_tail) && r.log_tail.every((l) => typeof l === 'string'))) return 'log_tail: a string or an array of strings';
  if (Object.keys(r).length > 30) return 'too many fields';
  return null;
}

/** Scrubs (again) and normalises a valid body. */
export function clean(b: Record<string, unknown>): Report {
  const s = scrubReport(b) as Record<string, unknown>;
  const versions: Record<string, string> = {};
  for (const [k, v] of Object.entries((s.versions as Record<string, unknown>) ?? {}).slice(0, 12)) {
    if (typeof v === 'string' || typeof v === 'number') versions[k.slice(0, 32)] = String(v).slice(0, 64);
  }
  return {
    ...s,
    source: b.source as Source,
    versions,
    os: s.os ?? null,
    note: typeof s.note === 'string' ? s.note : '',
    errors: Array.isArray(s.errors) ? (s.errors as Record<string, unknown>[]) : [],
    log_tail: Array.isArray(s.log_tail) ? (s.log_tail as string[]) : [],
  };
}

export const newReportId = () => `r-${b64url(randomBytes(6)).replace(/[-_]/g, 'x')}`;

const firstCode = (r: Report) => {
  const c = r.errors.map((e) => e.code).find((c) => typeof c === 'string' && CODE_RE.test(c));
  return (c as string | undefined) ?? 'no error';
};
const safeVersion = (v: unknown) => (typeof v === 'string' && /^[0-9A-Za-z.+-]{1,32}$/.test(v) ? v : '?');
const appVersion = (r: Report) => safeVersion(r.versions.app ?? r.versions[r.source]);

export function issueTitle(r: Report): string {
  return `[report] ${r.source} ${firstCode(r)} v${appVersion(r)}`;
}

/** Text that can't break out of a fenced block or ping anyone. */
const fenceSafe = (s: string) => s.replace(/`{3,}/g, '`\u200b`\u200b`').replace(/~{3,}/g, '~\u200b~\u200b~').replace(/@/g, '@\u200b');
const oneLine = (v: unknown, max = 80) => fenceSafe(String(v ?? '')).replace(/[\r\n|<>]/g, ' ').slice(0, max);

export function issueBody(r: Report, id: string, receivedAt: string): string {
  const os = typeof r.os === 'string' ? r.os : r.os && typeof r.os === 'object' ? Object.values(r.os as object).filter((x) => typeof x === 'string' || typeof x === 'number').join(' ') : '';
  const vers = Object.entries(r.versions).map(([k, v]) => `${oneLine(k, 32)} ${oneLine(v, 64)}`).join(', ') || 'none sent';
  const errs = r.errors.slice(0, 15).map((e) => `| ${oneLine(e.code, 40)} | ${oneLine(e.at, 30)} | ${oneLine(e.source, 20)} | ${oneLine(e.ms, 12)} |`);
  const head = [
    `## In plain words`,
    `A user sent a problem report from the **${r.source}**. Report id \`${id}\`, received ${receivedAt}.`,
    '',
    `- **Versions:** ${vers}`,
    `- **OS:** ${oneLine(os, 120) || 'not sent'}`,
    `- **Errors:** ${r.errors.length ? `${r.errors.length} (first: ${firstCode(r)})` : 'none'}`,
    `- **Log lines:** ${r.log_tail.length}`,
    '',
    '### Their note',
    r.note ? `~~~text\n${fenceSafe(r.note)}\n~~~` : '_No note._',
    '',
    ...(errs.length ? ['### Recent errors', '| code | at | source | ms |', '|---|---|---|---|', ...errs, ''] : []),
    'Scrubbed on the sender and again on the relay: no paths, emails, IPs, tokens or pairing codes; titles are hashes.',
    '',
  ].join('\n');
  const wrap = (json: string) => `${head}<details><summary>Report JSON</summary>\n\n\`\`\`json\n${fenceSafe(json)}\n\`\`\`\n</details>\n`;
  const full = { report_id: id, received_at: receivedAt, ...r };
  let out = wrap(JSON.stringify(full, null, 1));
  // Too long for an issue: drop the oldest log lines, then cut.
  const logs = [...r.log_tail];
  while (out.length > MAX_ISSUE_BODY && logs.length) {
    logs.splice(0, Math.max(1, Math.ceil(logs.length / 5)));
    out = wrap(JSON.stringify({ ...full, log_tail: logs, log_tail_cut: r.log_tail.length - logs.length }, null, 1));
  }
  if (out.length > MAX_ISSUE_BODY) out = wrap(JSON.stringify({ ...full, log_tail: [] }).slice(0, MAX_ISSUE_BODY - head.length - 200) + '…(cut)');
  return out;
}

export interface ReportsEnv {
  GITHUB_REPORTS_TOKEN?: string;
  REPORTS_REPO?: string;
  /** Tests only: a fake GitHub API base. Default https://api.github.com. */
  GITHUB_API?: string;
}

export type GhResult = { ok: true } | { ok: false; status: number };

/** Creates the issue. Labels that the token may not create are retried without (GitHub answers 422). */
export async function createIssue(env: ReportsEnv, title: string, body: string, labels: string[]): Promise<GhResult> {
  const repo = env.REPORTS_REPO && REPO_RE.test(env.REPORTS_REPO) ? env.REPORTS_REPO : DEFAULT_REPORTS_REPO;
  const api = (env.GITHUB_API || 'https://api.github.com').replace(/\/+$/, '');
  const post = (payload: object) => fetch(`${api}/repos/${repo}/issues`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.GITHUB_REPORTS_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'crate-capture-relay',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10_000),
  });
  let res = await post({ title, body, labels });
  if (res.status === 422) res = await post({ title, body });
  return res.status === 201 ? { ok: true } : { ok: false, status: res.status };
}

