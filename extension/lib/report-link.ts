// "Report a problem" from the popup (#183): the device's local report page when the device answers, otherwise
// the extension's own help page (how to report from the device or the phone). Pure: fetch is injected.
import { getStatus } from './drop-client';

export const HELP_PAGE = '/report-help.html';

export type ReportTarget = { kind: 'device'; url: string } | { kind: 'help'; url: string };

export async function reportTarget(base: string, f: typeof fetch = fetch, helpUrl = HELP_PAGE): Promise<ReportTarget> {
  const s = await getStatus(base, f);
  return s.ok ? { kind: 'device', url: `${base}/report` } : { kind: 'help', url: helpUrl };
}
