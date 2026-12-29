// Tab naming for messages (v2). The v1 input-health alerting (CAPTURE_NO_INPUT) is gone (review m6): v2's
// silence hint comes from the worklet's quiet run (public/ring-worklet.js InputMeter) via the popup.

/** "Title (host)" of a tab for messages; title truncated. */
export function tabLabel(t: { title?: string; url?: string } | undefined): string {
  if (!t) return 'an unknown tab';
  let host = '';
  try {
    host = t.url ? new URL(t.url).host : '';
  } catch {
    host = '';
  }
  const title = (t.title ?? '').trim();
  const short = title.length > 60 ? `${title.slice(0, 57)}…` : title;
  return short && host ? `"${short}" (${host})` : short ? `"${short}"` : host || 'an untitled tab';
}
