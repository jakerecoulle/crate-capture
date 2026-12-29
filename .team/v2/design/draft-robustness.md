# v2 draft — robustness lens ("Drop it in Live") — revised after critique

Lens: failure modes, safety, operability; phone upload (iteration 2) designed in now.
Research 2026-12-29. **[V]** = verified in docs; **[U]** = unverified, proven in the Live bench (T-L rows).
Live 12.4.17 is installed (skeptic checked); gate on Live ≥ 12.4.

## 1. Architecture

```
 Chrome ext ── POST /v2/drops (127.0.0.1:47823) ──┐
 (record, outbox in IndexedDB until 200)          ▼
                                   M4L device: node.script  ── exec ──▶ lom.js ──▶ Live
                                   server + ledger (JSONL) + drops/ WAV store
 Phone (it.2) ─HTTPS─▶ Relay ◀── poll (only while device runs) ── sources/relay.mjs
```

- **One funnel.** Every source (Chrome, relay, optional iCloud folder) calls the same
  `ingest(drop)`. Iteration 2 = one `sources/*.mjs` + one Worker; Live code unchanged.
- **No Python service in v2** (conceded to the pragmatist): fewer processes, no `service_down`.
  Durability = extension outbox (while Live is closed) + the device's on-disk ledger (once received).
- **Persist before ack:** WAV renamed into place and ledger line fsynced *before* any Live call and
  before the 200. Every later step is a retryable transition on that ledger row.
- **Thin, whitelisted executor:** keep lom.js validation/ownership/readback; new ops only
  (`find_arrangement_clip_by_path`, `create_arrangement_clip`, `set_clip_unwarped`); warp/apply ops go.

### Files
| Path | Role |
|---|---|
| `device/src/node/server.mjs` | `POST /v2/drops`, `GET /v2/drops/{id}`, `GET /v2/status`, `GET /v2/playhead`; Host + Origin checks; 200 MB cap |
| `device/src/node/ledger.mjs` | append-only `~/Music/crate-capture/v2/ledger.jsonl` (fsync per line), replayed on start |
| `device/src/node/ingest.mjs` | write `.part` → trim → rename → ledger → exec → ledger |
| `device/src/node/convert.mjs` | `/usr/bin/afconvert` m4a/caf/mp3 → WAV (it.2) |
| `device/src/live/lom.js` | the 3 new ops + readback of untouched tracks |
| `contracts/drop-v2.md` | drop record `{drop_id, source, title, created_at, wav_path, sha256, dur_s, sr, ch, pos_hint?, state, attempt, error?, result?}` |
| `sources/relay.mjs`, `sources/folder.mjs`; `relay/worker.ts`, `wrangler.toml`, `shortcut.md` | it.2 only |

## 2. Exactly-once insert

Key = `drop_id` (UUIDv7) minted by the first durable writer (extension, or the phone Shortcut). It is
the file name: `~/Music/crate-capture/v2/drops/2026-12/<drop_id>.wav`. Two independent guards:
the **ledger** (fast, local) and **the Live set itself**: before creating anything, scan every
`track.arrangement_clips[*].file_path` [V: property since Live 11] for that path. The set guard
survives Node restarts, device reloads and a lost ledger.

| Hop | Risk | Guard |
|---|---|---|
| Ext → device | retry after timeout or Node restart | ledger lookup by `X-Drop-Id`: same sha → return stored state; other sha → 409. Never in-memory only |
| Phone → relay | user re-shares | key `inbox/<drop_id>`, conditional put → second upload no-op 200 |
| Relay → Mac | download dies; Mac crashes before delete | `.part` + sha256/size check + rename + ledger, **then** relay delete. Crash = re-download, same id |
| Device → Live | crash between create and ledger write | path scan first: found + readback ok → `duplicate`; found + bad → `PREVIOUS_INSERT_FAILED` (never edited) |
| Op list dies midway | orphan empty track | track renamed `? drop failed`, red, never deleted; retry makes a fresh track |

Not deduped on purpose: the user deleted the clip and pressed Retry. A different set can't see the
first set's clips, so §2.1 prevents surprise inserts there.

### 2.1 Which set gets it
- One set per Live instance; a second device copy gets `EADDRINUSE`: "Already running on another track".
- **Auto-insert only fresh drops:** a drop created while the device was running, or ≤ 10 min old when
  the device starts. Older drops are **held** (never dropped) in a "Waiting · Drop in here" list.
- Live closed → Chrome drops wait in the outbox; phone drops wait in the relay (7-day lifecycle).

### 2.2 Position rule (adopted from the skeptic, K1)
| Case | Position |
|---|---|
| Chrome, Live stopped | `current_song_time` at insert (= insert marker when stopped [U, T-L1]) |
| Chrome, Live playing at Start | song time read via `GET /v2/playhead` when the user pressed **Record** (`pos_hint`) |
| Chrome, device absent at Start | `current_song_time` at insert; message says "placed at the playhead (Live wasn't ready when you started)" |
| Phone | `song.start_time` (insert marker) [V: "where playing will start"]; never a moving playhead |
Always `clamp(pos, 0, 1576800)` [V]; never negative (v1 refusal). The Mac only polls out: no inbound port.

## 3. Status state machine (what the user sees)

One record, one state, one friendly line, one fix. Terminal: `inserted`, `failed`, `dismissed`.
Every non-terminal state has a watchdog: timeout → named failure, never an endless spinner.

| State | Message | Fix |
|---|---|---|
| `recording` | "Recording… 0:42" | Stop |
| `no_sound` | "Hearing nothing — is the tab playing?" | — (recording continues) |
| `silent` | "That was silent — nothing was added to Live" | — (no track made) |
| `waiting_for_live` | "Saved. Open Live and add Crate Capture to drop it in" | "I opened Live" |
| `waiting_for_recording` | "Live is recording. It drops in when you stop" | — |
| `held_stale` | "Waiting in Live: press Drop in here" | Drop in here / Dismiss |
| `sending` | "Sending to Live…" | — (10 s → `LIVE_BUSY`) |
| `inserted` | "On track 7 'Lonnie Liston' at bar 33 — Arrangement view" | "Remove last" (if leader allows, §4.9) |
| `duplicate` | "Already in Live on track 7" | — |
| `failed:LIVE_BUSY` | "Live didn't answer — close any open dialog, then Retry" | Retry |
| `failed:FILE_UNREADABLE` | "Live couldn't read that audio" | Retry / Show file |
| `failed:WARP_STUCK` | "Inserted, but Live warped it" | "Turn Warp off in the clip" |
| `failed:DISK_FULL` | "Your Mac's disk is full" | Free space, Retry |
| `failed:DEVICE_OLD` | "Update the Crate Capture device" | link |
| `uploaded` / `fetching` (phone) | "Sent. Waiting for your Mac" / "Your Mac is getting it…" | — |
| `relay_down` / `relay_auth` (it.2) | "Phone inbox unreachable (last OK 10:42)" / "Phone link expired" | auto-retry / "Re-pair phone" |

If `back_to_arranger` is lit or Session view is showing, `inserted` adds "(switch to Arrangement to
see it)" — we never switch views ourselves (skeptic K10). Codes are UPPER_SNAKE in logs only.

## 4. Safety rules for touching Live

1. **Two creations only:** `song.create_audio_track(-1)` (end of list) and
   `track.create_audio_clip(path, pos)` on that new track [V]. Writes to any id we didn't create are
   rejected by the existing ownership guard.
2. **Never** save, open, close, undo, select, arm, solo, scroll, switch view, or change tempo or
   transport. No `song.undo`, no `delete_clip` on anything but §4.9.
3. **Paths:** absolute, under `v2/drops/`, no `..`, no symlink, closed and renamed before the call
   [V]. Never inside iCloud/Dropbox: an evicted file becomes "media offline" in the set months later.
   Never auto-delete a WAV the set may reference; the UI shows disk use.
4. **Format:** PCM WAV, mono or stereo [V: multichannel unsupported]. Phone files go through
   `afconvert` first. Sample rate passed as is [U: 48 k in a 44.1 k set plays right, T-L4].
5. **Position:** §2.2.
6. **Unwarped:** after create, set `warping=0`, `looping=0`; read back with 100 ms × 10 retry;
   still warped → `WARP_STUCK` (loud). Covers "Auto-Warp Long Samples" [U, T-L4].
7. **Recording:** if `record_mode==1 && is_playing`, wait. Create fails on a track being recorded
   into [V]; ours never is, but we don't touch the set mid-take.
8. **Threading:** never mutate from an observer callback; deferred task tick (as now).
9. **Undo / Remove last (leader call):** each LOM change is likely its own undo step [U, T-L6]. Optional
   device button "Remove last" deletes **only** the last track we created, only if it still holds
   only our clip, only on click. Otherwise the hint is "delete track 7".
10. **Rate:** one insert at a time, ≥ 250 ms apart. 11. **Find our clip by diff** of `arrangement_clips` (ids were 0 before 12.2.13, K7).
12. **Readback:** snapshot every pre-existing track id, name and clip count before and after; any
    difference → loud alarm (should never fire; it's a ship gate).

## 5. Relay recommendation (iteration 2)

| Option | Account / money | Phone receipt (R1) | Main failure | Verdict |
|---|---|---|---|---|
| **Cloudflare R2 + Worker** | free account **+ payment method on file** to activate R2 [V: Nov 2026 changelog, CLI flow]; $0 usage | yes: "Sent" → "On track 8" | Cloudflare outage | **Recommend** |
| Worker + KV (card-free) | free Workers plan, no card [U] | yes | 25 MiB value cap, ~60 s eventual consistency, 1k writes/day | fallback if no card |
| iCloud folder + Shortcut | none | no | seconds to hours of lag (anecdotal), dataless placeholders | fallback if no account |
| Dropbox folder | existing; needs Dropbox iOS app | no | 2 GB Basic cap (rekordbox backups there), placeholders | no |
| Supabase | new account | yes | free project pauses after ~7 idle days [V] | no |
| Firebase | Blaze billing (card) since Oct 2024 [V] | yes | — | no (no gain over R2) |

**Why R2:** R1 ranks first and says "never a silent failure". Only a relay that answers HTTP can tell
the phone "uploaded", then "landed on track 8", or "failed". A folder sync can't.
**Cost:** R2 has 10 GB-month, 1 M Class A and 10 M Class B ops free, and free egress [V]. Workers has
100 k req/day free and a 100 MB request body cap [V]. At 20 memos/day × 5 MB, deleted within minutes,
storage is under 1 GB. Polling every 15 s while Live is open is about 175 k Class A ops/month.
**Expected $0/month.**

**Security**
- Two tokens, two scopes. The phone token can only `PUT /inbox/*` and `GET /status/<id>`. The Mac
  token can list, get and delete. Both are Worker secrets, compared in constant time. The phone token
  lives in the Shortcut; the Mac token in the Keychain, never in git or logs.
- `relay pair` prints a QR that installs the Shortcut; re-pairing rotates both tokens (revokes a lost phone).
- The Worker rejects > 100 MB, non-UUID ids, non-audio content, > 60 uploads/hour.
- The bucket is never public. The Worker streams uploads, so there are no public URLs. Presigned PUT
  (S3-compatible) only if over 100 MB is ever needed [U].
- Retention: the object is deleted right after the Mac's verified download, and a 7-day lifecycle rule
  removes leftovers. No content is logged. The privacy line we tell the user: "stored encrypted at
  Cloudflare for minutes". Shortcuts can't do client-side encryption.

## 6. Rollback and uninstall

- **Ship:** a versioned, frozen `.amxd` (`CrateCapture-v2.amxd`) plus the extension build. The v1
  device, extension and service are tagged `v1-final`. Rollback means reinstalling those. There's no
  data migration: v2 writes only under `~/Music/crate-capture/v2/`.
- **Flags:** the extension checks `GET /v2/status.api == 2` and otherwise shows "Update the device".
  A v1 device never sees a v2 drop.
- **Uninstall:** remove the device from sets (the user does this), remove the extension, and
  `relay destroy`, which deletes the Worker and bucket after asking the user. **Keep**
  `v2/drops/`, because sets reference it. Tell the user: "Collect All and Save in Live before deleting
  it."
- We never write to Ableton user folders; the user drags the device in (or saves it in their default set).

## 7. Test plan

CI (FakeLom, ports 47893–47911, `--mute-audio`, Node and extension only):
| ID | Case | Pass |
|---|---|---|
| T1 | same drop POSTed twice / different sha | stored result / 409 |
| T2 | kill Node after rename, before 200; restart; client retries | one clip (ledger) |
| T3 | kill Node after Live create, before the ledger write; wipe the ledger | path scan → `duplicate` |
| T4 | clip create fails after track create | `? drop failed` red; retry → 1 good clip |
| T5 | drop 2 h old at device start | `held_stale`, not inserted |
| T6 | second device instance | `EADDRINUSE` message, 1 inserter |
| T7 | 20 drops in 1 s | 20 tracks, in order, ≥ 250 ms apart |
| T8 | freeze each stage | named failure within the watchdog |
| T9 | `..`, symlink, iCloud path, missing file | rejected before any LOM call |
| T10 | position rule: stopped / playing with pos_hint / no hint / phone | §2.2 values |
| T11 | relay: re-upload, half download, bad token, wrong scope, 101 MB, down 1 h | no-op / re-get / 401 / 403 / 413 / `relay_down` then drain, no dupes |
| T12 | readback catches a mutated foreign track (FakeLom injects it) | alarm |

Live bench (user's Mac, new empty set, never saved, output muted, version recorded):
| ID | Case |
|---|---|
| T-L1 | stopped, insert marker at bar 33 → clip at beat 128.0 on a new last track, unwarped |
| T-L2 | playing, Record at bar 9 → clip at bar 9 ±1 beat; no xruns at 128 samples |
| T-L3 | arrangement recording on another track → waits, inserts after stop, take untouched |
| T-L4 | 48 kHz WAV in a 44.1 kHz set; 8-min file with Auto-Warp on → `warping==0`, correct length |
| T-L5 | Session view / Back to Arrangement lit → clip placed, message hints the view |
| T-L6 | count ⌘Z presses to remove one insert; record in docs/live-api-notes.md |
| T-L7 | set with 200 tracks, frozen and grouped → readback shows no other change |
| T-L8 (it.2) | phone m4a → R2 → inserted; 30-min memo; Mac offline 1 h then online |

## 8. Open questions for the user

1. **Phone relay: Cloudflare R2. It's free to use, but Cloudflare needs a card on file to turn it on.**
   *Recommend yes*: it's the only option where your phone says "landed on track 8" or "failed".
   If you say no card, Worker+KV (no card, memos up to ~25 min). If you say no account, iCloud
   (slow, no confirmation).
2. **Live is playing and you hit Record in Chrome: where does the clip go?** *Recommend: where the
   playhead was when you pressed Record.* Phone memos go to the insert marker.
3. **Drops older than 10 min (Live was closed): auto-insert, or wait for "Drop in here"?**
   *Recommend wait*, so last week's memo never lands in tonight's set.

## Changed after critique

- **Accepted (pragmatist):** I dropped the Python service. The device's Node side is the server.
  Durability comes from the outbox plus an on-disk ledger and the arrangement path scan.
  `service_down` is gone. The v1 sync-folder decision is retired, and that has to be logged.
- **Accepted (skeptic K1):** for Chrome, the position is the playhead at Record. For the phone, it's
  the insert marker. This replaces my "insert marker always".
- **Accepted (skeptic K10/K6/K7):** never switch views; hint the view; find clip by diff; Live ≥ 12.4.
- **Accepted (skeptic K2):** optional "Remove last", own track only; leader call (R3).
- **Corrected:** R2 needs a payment method on file; added the card-free Worker+KV variant.
- **Rejected (both): a folder relay as the default.** Neither can show the phone a failure, and that
  breaks R1, the top priority. iCloud stays as the no-account fallback behind the same `sources/`
  interface. Dropbox is out because of the 2 GB cap and the extra app.
Sources: Cycling74 LOM Track/Song; Cloudflare R2 pricing, Workers limits, changelog 2026-11-25; Supabase pausing; Firebase storage FAQ 2024; Ableton formats FAQ; eclecticlight (iCloud).
