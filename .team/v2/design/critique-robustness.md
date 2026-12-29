# Critique — robustness lens (round 2)

## Pragmatist draft

**Gets right (stealing):**
- Dropping the Python service. One process fewer means no `service_down` state, no launchd, no venv.
  The extension outbox (IndexedDB) already holds audio while Live is closed, so durability isn't lost.
  I concede this point in my revision.
- Synchronous `POST` with a GET-after-timeout, plus Host/Origin checks against DNS rebinding.
- `SILENT` → no track is created. A flagged empty track is never deleted.

**What breaks:**
1. **Idempotency storage isn't specified.** `node.script` restarts on device reload, set switch or
   Live crash. If "returns the stored result" lives in memory, a client retry after a restart inserts
   twice. Fix: an on-disk ledger (JSONL, fsync) keyed by `X-Drop-Id`, plus a scan of
   `arrangement_clips[*].file_path` before any create. That scan survives everything.
2. **The playhead is read at insert time while Live is playing**, so the clip lands 1–2 bars late
   (skeptic K1). It feels broken.
3. **Dropbox is silent on the phone (R1).** Dropbox Basic has a 2 GB cap, and the user's Dropbox
   holds rekordbox backups. When it's full, the Shortcut fails or the file never syncs, and the user
   gets no message. The same happens when the Mac is off. The Shortcut can't tell "uploaded" from
   "landed".
4. **Online-only placeholders.** "Mark Inbox Available offline" is a manual step the user will skip.
   Reading a dataless file mid-download can make `afconvert` fail. That shows as
   `Inbox/Failed/`, which looks like a bad file when the real cause was sync.
5. **The phone needs the Dropbox iOS app** linked to Shortcuts. That's an extra setup step that isn't
   costed in "no new account".
6. **Retiring the service also retires the v1 cloud-copy (sync folder) decision** in the charter.
   That's fine, but it must be logged explicitly. The pragmatist's Q2 covers it.

**I'd change:** a disk ledger plus the arrangement path scan, the Start-time position rule, and the
relay behind a `sources/*` interface (they already have that).

## Skeptic draft

**Gets right (stealing):**
- **K1 position rule:** if Live is playing, use the song time from when the user hit Start in Chrome.
  That beats my "insert marker" answer for Chrome captures.
- **K10:** "Back to Arrangement" lit, or Session view showing, makes a good insert look like a
  failure. The status line must say "in Arrangement view".
- **K6:** focus and view theft. **K7:** `create_*_clip` returned id 0 before 12.2.13, so we diff
  `arrangement_clips` before and after (we both do).
- Live 12.4.17 is confirmed installed. Gate on ≥ 12.4.
- K2 "Remove last" button: deletes only our own last track, and only on a click. It's a better undo
  story than "Cmd+Z ×5". It's a leader call against R3's "never delete" (that rule is about the
  user's things; our own fresh track is arguably ours).

**What breaks:**
1. **iCloud gives no feedback, which conflicts with R1 (top priority).** The skeptic's own evidence
   shows 20 min to hours of lag in some reports. A user who records a memo and sees nothing for
   20 minutes will assume it broke, and the brief literally says "never a silent failure".
2. `GET /playhead` at Start fails when Live is closed or the device isn't loaded. Fall back to
   `current_song_time` at insert, and tell the user it did ("Live wasn't open when you started:
   placed at the playhead").
3. Phone memos placed at `current_song_time` while playing land at a random point. For phone drops,
   use `start_time` (the insert marker) instead.
4. "Queue up to 10 min" doesn't say what happens at minute 11: the item is dropped, or held? It must
   be **held** with a "Drop in" button, never dropped (agrees with my `held_stale` state).

## Which relay wins

| | Phone receipt (R1) | Latency | New account | Failure visible? |
|---|---|---|---|---|
| **Cloudflare R2 + Worker** | yes ("Sent" → "On track 8") | 1–3 s plus the poll | 1 free account | yes, on both sides |
| iCloud folder | no | seconds to hours (anecdotal) | none | Mac only, and only once it arrives |
| Dropbox folder | no | ~5–30 s (unverified) | none, but needs the iOS app; 2 GB cap | Mac only |

**Winner: Cloudflare R2 + Worker.** R1 ranks above everything, and it's the only option where the
phone can say "uploaded" and then "landed on track 8". It's also the only one where a failure shows
on the phone. Cost is $0 at this volume (verified free tiers), and audio is deleted minutes after the
Mac has it.
- **If the user declines the account: iCloud over Dropbox.** Shortcuts saves to iCloud natively, it
  needs no extra app and has no 2 GB cap. The Shortcut's copy must say "it can take a minute or more".
- **Either way, iteration 1 doesn't change:** the relay is a `sources/` module feeding `ingest(drop)`.
- **Correction to my draft: R2 needs a payment method on file to activate.** A Cloudflare changelog
  from Nov 2026 says so for the CLI flow; I haven't checked the dashboard flow. The pragmatist was right
  to flag it. Billing stays at $0 within the free tier, but this is a card, so the user decides.
  - Card-free variant: Worker + KV, on the Workers free plan with no card. Its limits are a 25 MiB
    value (about a 25-min AAC memo), 1k writes/day, eventual consistency of up to about 60 s, and a
    1k-per-day cap on `list`. The Mac must poll an index key, not `list`. Unverified at scale.
