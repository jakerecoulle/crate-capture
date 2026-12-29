# v2 draft — Pragmatist ("Drop it in Live")

Lens: the fewest moving parts that ship deliverable 1 in one go. Phone upload is "one more source" feeding the same inbox.

**Approach**
- **Kill the Python service.** The M4L device's Node side (`node.script`) becomes the only local server: it takes audio over HTTP on 127.0.0.1:47823, writes the WAV, trims silence and tells `lom.js` to place it. That's one process fewer, no venv and no launchd. "Live isn't open" and "device not loaded" become the same honest message.
- **One ingest function, many sources.** `ingest(file, {name, source})` is the only path into Live. In iteration 1 its one source is the HTTP endpoint. Iteration 2 adds a folder watcher (Dropbox) as a second source.
- **Reuse capture as is.** The offscreen ring buffer, the 24-bit WAV encoder and the outbox stay. Only the popup and the "send" target change.
- **The relay for iteration 2 is the user's existing Dropbox.** An iOS Shortcut saves the file into a Dropbox folder that the Mac app syncs, and the device watches that folder. It costs $0, needs no new account, and we run no cloud code.

## 1. Components

```
 Chrome (MV3, WXT)                           Ableton Live 12 (one set open)
 ┌──────────────────────────┐               ┌───────────────────────────────────────────┐
 │ popup.html  (showcase UI)│               │ Crate Capture.amxd (on any track)          │
 │   ▲ status    │ Record   │               │  ┌────────────── node.script ───────────┐ │
 │ background.ts (SW)       │  HTTP POST    │  │ server.mjs  :47823  /v2/drops,/status │ │
 │   outbox (IndexedDB)  ───┼──────────────▶│  │ ingest.mjs  write→trim→name→place     │ │
 │ offscreen (tabCapture,   │  audio/wav    │  │ trim.mjs  wavio.mjs  convert.mjs(afconv)│
 │   ring buffer, wav.ts)   │◀──────────────┼──│ sources/folder.mjs  (iteration 2)     │ │
 └──────────────────────────┘  JSON result  │  └───────────────┬───────────────────────┘ │
                                            │      exec JSON   ▼   ▲ result JSON          │
 iPhone (iteration 2)                       │  ┌──────────── v8 lom.js ────────────────┐ │
 Share ▸ "Send to Live" Shortcut            │  │ whitelist ops → Song/Track LOM calls  │ │
   └▶ Dropbox: /Crate Capture/Inbox ──sync──┼─▶│ (new track at end, clip at playhead)  │ │
                                            │  └───────────────────────────────────────┘ │
 Disk: ~/Music/crate-capture/drops/YYYY-MM-DD/*.wav  (Live references these; never deleted)
```

### HTTP contract (`contracts/drop-v2.md`, frozen on day 0)
The server binds only to 127.0.0.1. It requires `Host: 127.0.0.1:47823` (this blocks DNS rebinding), and the `Origin` must be the configured `chrome-extension://<id>`. Bodies are capped at 200 MB.

| Call | Request | Response |
|---|---|---|
| `GET /v2/status` | — | `{api:2, device_version, live:{tempo, sig:[n,d], playing, playhead_bar}, busy:bool, phone:{enabled, folder, watching, waiting}}` |
| `POST /v2/drops` | body `audio/wav`; headers `X-Drop-Id` (uuidv7), `X-Drop-Name` (URI-encoded tab title), `X-Drop-Source: chrome` | `200 {id, state:"placed", track_number, track_name, bar, beat_time, file_path, trimmed_ms:{head,tail}, dur_s}`, or `4xx/5xx {id, code, message, fix}` |
| `GET /v2/drops/{id}` | — | same body as the POST (used after a client timeout) |

- The POST is synchronous: it returns once the clip is placed, with a 20 s client timeout. After a timeout the client polls GET.
- `X-Drop-Id` makes it idempotent: a retry returns the stored result and never inserts twice.

### Device to lom.js (keep the existing `exec` channel and whitelist; swap the ops)
```
{id, mode:"insert", ops:[
  ["find_arrangement_clip_by_path", "/abs/path.wav"], // already in the set → stop with "duplicate"
  ["create_audio_track"],                          // Song.create_audio_track(-1) → new track at the END
  ["set_track_name", "$track", "<name>"],
  ["create_arrangement_clip", "$track", <beats>|"playhead", "/abs/path.wav"],
  ["set_unwarped", "$clip"],                       // warping=0, looping=0, read back 100 ms × 10, else WARP_STUCK
  ["readback", {level:"none"}] ]}
→ {id, status:"ok"|"duplicate"|"error", error?:{code,message}, readback:{track_index, clip_id, start_beat, warping, arranger_visible, others_unchanged:true}}
```
- `create_arrangement_clip` uses the given beats, or `current_song_time` at insert time for `"playhead"`. Values are clamped to [0, 1576800]. It calls `Track.create_audio_clip(path, beats)` and finds the clip by diffing `arrangement_clips`. A diff is needed because the returned id was 0 before 12.2.13.
- **No `set_clip_name` and no colour.** Each LOM set is likely its own undo step. The WAV file is named `<friendly name>.wav`, so Live's default clip name is already right.
- The guard keeps F14's rule: it mutates only the track this request created. The readback compares every pre-existing track id and its clip count, before and after (R3).
- **Durable dedupe:** the set itself is the ledger (stolen from robustness). Node also keeps `drops/index.json` (`id → result`) so a retried POST gets the same answer.

**Position rule** (from skeptic K1):

| Source | Transport | Position |
|---|---|---|
| Chrome | stopped | `"playhead"` (`current_song_time` at insert) |
| Chrome | playing | the `song_beats` the popup read from `/v2/status` when the user pressed Record (sent as `X-Drop-At`) |
| Phone | either | `"playhead"` at insert |

If `record_mode == 1` and the transport is playing, the insert waits (state `waiting_for_recording`), so we never touch a live take.

**Insert queue:** one FIFO in Node. One insert at a time, at least 250 ms apart. A watchdog on every state turns a hang into a named failure.

### LOM facts (verified in the Cycling '74 LOM reference, docs.cycling74.com/apiref/lom)
- `Track.create_audio_clip(file_path, position)` takes an absolute path and places the clip in the Arrangement at `position` beats. Valid positions are [0, 1576800]. It errors on a non-audio track, a frozen track, or a track being recorded into. The docs list no view requirement. The minimum Live version is **unverified** (likely ≥12.0.5); Live 12.4.17 is installed.
- `Song.create_audio_track(-1)` adds the track at the end. `Song.current_song_time` is the playing position in beats (get/set). `Song.start_time` is where play starts.
- `Track.arrangement_clips` exists since Live 11.
- **Unverified (checked in the Live run):** whether the clip is auto-warped by the Prefs default, so we always set `warping=0`; what `current_song_time` reads while stopped after the user clicks in the Arrangement; and whether the call returns the clip (we diff either way).
- Bar shown to the user = `floor(beats / (4·n/d)) + 1`. It assumes a single time signature; with signature changes it is approximate.

## 2. Data flow

**Iteration 1 (Chrome)**
1. The user clicks **Record** or presses Alt+Shift+S. The offscreen ring is marked "in" and the popup shows "Recording… 0:07" with a live level meter.
2. **Stop**: the ring is marked "out", the WAV is encoded (24-bit, existing `wav.ts`) and lands in the outbox (IndexedDB) before any network call.
3. The SW sends `POST /v2/drops` with `X-Drop-At` (the song beats at Record time, when Live was playing). The popup shows "Sending to Live…".
4. Node writes `drops/2026-12/<drop_id>/<friendly name>.wav.tmp`, trims head and tail below −60 dBFS (keeping 50 ms of pad), and renames the file to `.wav` (atomic). The id folder keeps paths unique, so the path scan works.
5. Node sends `exec` to lom.js and the popup shows "Placing in Live…".
6. lom.js creates the track at the end, puts the clip at the position rule's beat and sets it unwarped and unlooped (the file name is the clip name).
7. The 200 response arrives, the outbox entry is cleared and the popup shows **"On track 7 at bar 33"**.

**Iteration 2 (phone): the added pieces are a Shortcut, `sources/folder.mjs` and one settings field**
1. The user shares a Voice Memo (or any audio) to the **Send to Live** Shortcut, which saves it to Dropbox `/Crate Capture/Inbox/` as `<yyyyMMdd-HHmmss>-<name>.<ext>`.
2. The Dropbox Mac app syncs the file to `~/Music/library Capture/Inbox/` (path configurable).
3. `folder.mjs` polls every 2 s (plus `fs.watch` as a hint) and takes a file only when its size has been stable for two polls. It skips `.tmp` and dot files.
4. Every file, WAV included, is **copied out of the sync folder** into `drops/…`. Live never references a sync-folder path, which could be evicted and go "media offline". `.m4a`, `.caf` and `.mp3` are converted with the built-in `/usr/bin/afconvert`. Then the same `ingest()` runs.
5. The source file moves to `Inbox/Done/` or `Inbox/Failed/`; nothing is deleted. The device UI shows "From phone: Memo 12 → track 8 at bar 41".
6. **Stale rule:** a drop auto-inserts only if it is at most 10 min old when the device takes it. Older drops show as "2 waiting ▸ Drop in", so last week's memo never lands in tonight's set. Chrome outbox items follow the same rule.
7. **Provider-agnostic:** the inbox is just a path. The default is Dropbox (`~/Music/library Capture/Inbox`); iCloud Drive (`~/Music/library Capture/Inbox`) is a config change.

## 3. Keep / delete / park

| Area | Keep | Delete (v1 stays in git tag `v1-final`) |
|---|---|---|
| extension | offscreen capture, `ring-client`, `wav.ts`, `outbox.ts`, `uuidv7`, `capture-guard`, `input-guard`, `log`, `badge`, hotkey | `samplette.content.ts`, `scrape.ts`, `selectors.ts`, `meta.ts`, `timeline-send`, `upload-health`, review/needs-review API, old popup view (rewritten) |
| device | `lom.js` skeleton (validate/guard/Exec/log, `create_audio_track`, `set_track_name`, `set_clip_name`, `flag_orphan_track`), `fake_lom.mjs` harness, the node.script wiring | warp-marker ops, `set_clip_region`, apply mode, `plan.mjs`, `client.mjs`, review UI in `ui.mjs`, M1 grid tests and goldens, `observe.js` selection logic |
| service | — | **all of `service/` is parked**: tag `v1-final`, then remove it from the tree. CI loses Python, which saves Actions minutes. |
| data | `~/Music/crate-capture/` stays as it is | nothing in user data is deleted |

## 4. UI status states (for the designer)

| State | Popup copy | Visual cue |
|---|---|---|
| `connecting` | "Looking for Live…" | soft pulse |
| `ready` | "Live is listening · 120 BPM · bar 33" | green dot, big Record button |
| `offline` | "Live isn't listening" + fix | grey; Record still works (the clip is saved) |
| `recording` | "Recording… 0:07" | live waveform/meter, red ring |
| `silent` (during recording, 3 s at peak < −60 dB) | "Hearing nothing — is the tab playing?" | amber hint; recording continues |
| `sending` / `placing` | "Sending to Live…" / "Placing in Live…" | progress sweep (the device mirrors all states) |
| `placed` | "On track 7 at bar 33" + name (+ "press Tab to see it" if Arranger hidden) | check mark, held for 4 s, then `ready` |
| `waiting_for_recording` | "Live is recording — it drops in when you stop" | amber |
| `waiting` | "1 clip waiting · Drop in" | button; offline capture or a drop older than 10 min |
| `error` | one line plus the fix (see §5) | red, with Retry when it can help |

## 5. Failure modes

| Cause | Detected by | User sees | Recovery |
|---|---|---|---|
| Live closed or device not loaded | connection refused | "Live isn't listening. Open Live and add **Crate Capture** to any track." | the clip stays in the outbox; "Drop in" when ready |
| Second device loaded | `EADDRINUSE` in Node | device: "Already running on another track — remove this one." | extension unaffected |
| Tab stream ended (tab closed or navigated) | offscreen `ended` | "Chrome stopped the recording. What was captured is kept." | send the partial clip |
| All silent (after trim < 0.2 s) | `trim.mjs` → `SILENT` | "That was silent — nothing was added to Live." | no track is created |
| Hit the max length (300 s, set by the leader) | ring | "Stopped at 5:00 (max)." | send as normal |
| Disk write failed | Node `fs` error → `DISK` | "Couldn't save the audio on this Mac (disk full?)." | Retry |
| Live busy (modal dialog, export) | exec timeout of 10 s → `LIVE_BUSY` | "Live didn't answer — close any open dialog in Live, then Retry." | idempotent retry |
| Live warped it anyway | readback `warping=1` after 1 s → `WARP_STUCK` | "Placed, but Live warped it — turn Warp off in the clip." | loud, never silent |
| Same drop again (retry, Node restart) | `find_arrangement_clip_by_path` | "Already in Live on track 7." | no second clip |
| LOM refused the clip | lom `CLIP_CREATE_FAILED` | "Live couldn't place the clip: <msg>." | the empty track is flagged "? capture failed" (red); nothing is deleted |
| Pre-existing tracks changed (should never happen) | readback | "Something unexpected changed — check Undo." | alarm; the ship gate tests for it |
| Device older than the extension | `api` ≠ 2 | "Update the Crate Capture device." | link to the install docs |
| Phone: unsupported file | `afconvert` exit ≠ 0 | device: "Couldn't read <file> from phone." | file moved to `Inbox/Failed/` |
| Phone: folder missing or Dropbox not running | `folder.mjs` stat | device: "Phone inbox not found: <path>." | |

Every error has a `code` (UPPER_SNAKE), a `message` and a `fix`. A silent failure is a test failure.

## 6. Relay choice (iteration 2)

| Option | Cost | Accounts | Latency (est., unverified) | Auth / privacy | Code we own |
|---|---|---|---|---|---|
| **Dropbox folder + iOS Shortcut** ✅ | $0 (2 GB free; user already uses Dropbox) | none new | ~5–30 s sync | Dropbox account auth; files sit in the user's own Dropbox | ~150 lines watcher + 1 Shortcut |
| iCloud Drive folder + Shortcut | $0 | none (Apple ID) | seconds to minutes, erratic; files can be evicted to placeholders | Apple | same watcher, plus forcing a download of dataless files |
| Cloudflare R2 + Worker | $0 within free tier (10 GB-mo, 1M writes, 10M reads, free egress); $0.015/GB-mo after | **new Cloudflare account** (payment method on file likely; unverified) | ~1–3 s, plus a poll interval | we must build and keep auth (bearer token in the Shortcut) | Worker, signed upload, device poller, token rotation |
| Supabase Storage | $0 free (1 GB) | **new account** | ~1–3 s | anon key or RLS | client plus poller; **free projects pause after ~1 week idle**, which is bad for occasional use |
| Firebase Storage | $0 usage tier, but **needs the Blaze (card) plan** since Oct 2024 | **new Google Cloud billing** | ~1–3 s | Firebase Auth | SDK plus rules |

**Recommendation: a folder source, default Dropbox, iCloud by config, R2 only as an escape hatch.**
- The watcher reads a path, so Dropbox and iCloud cost no extra code.
- Dropbox is the default: $0, no new account (the app is installed), a native Shortcuts "Save File" action, and push-based sync. iCloud has documented multi-minute stalls; Dropbox latency is **unverified**.
- Dataless placeholders download on read, and we copy every file into `drops/` before Live sees it.
- **Spike S4 decides:** time p50/p90 from Shortcut to a readable file, for both providers. Ship a folder source if either has p90 ≤ 60 s. Otherwise add `sources/r2.mjs` plus a Worker: a new Cloudflare account, $0 within the free tier, and no change to ingest or the device. What only R2 gives is a receipt on the phone and about 2 s latency.

## 7. Build plan: one deliverable, two developers

**Day 0, together (half a day):** freeze `contracts/drop-v2.md` (§1). Add `fake_device.mjs` (on a test port) and extend `fake_lom.mjs` with `Track.create_audio_clip`, `arrangement_clips` and `current_song_time`.

| # | Dev A: extension | Dev B: device |
|---|---|---|
| 1 | **A1** Record/Stop on the existing ring (button + hotkey); max length; silence hint | **B1** `server.mjs` (status, drops, idempotency, Host/Origin checks, port-in-use message) |
| 2 | **A2** Send to the device: outbox-first, timeout then GET, "Drop in" for waiting clips | **B2** `ingest.mjs` + `trim.mjs` + `wavio.mjs` (atomic write, naming, SILENT) |
| 3 | **A3** Showcase popup (designer's spec, §4 states, live meter) | **B3** `lom.js` v2 ops (`find_arrangement_clip_by_path`, `create_arrangement_clip`, `set_unwarped`, readback of untouched tracks), FIFO queue + position rule; delete warp/apply ops |
| 4 | **A4** Remove the Samplette/meta/review code; Playwright e2e against `fake_device` | **B4** small device UI (status mirror); freeze `.amxd`; tag `v1-final`, remove `service/`, slim CI |
| 5 | **Joint:** one Live run in a new empty set (gate, §8 L1–L9), then hand-off to the user | |

Ship = one frozen `.amxd` (committed plus a release asset) and one extension build. Rollback = reinstall the `v1-final` tag's `.amxd`, extension and service.
Iteration 2 later is **P1** `sources/folder.mjs` + `convert.mjs`, **P2** the Shortcut plus a setup doc, and **P3** the "waiting from phone" device UI, about 1–2 dev-days.

## 8. Test plan sketch
- **Unit (Node, vitest/node:test):** trim edges (all silent, silence on one side only, 24-bit, mono); WAV read/write round trip; slug/naming (emoji, 200-character titles, `/`); bar maths for 4/4, 3/4 and 6/8; idempotent POST; Host/Origin rejection; 200 MB cap; port in use.
- **lom.js on fake_lom:** the op whitelist; a guard that refuses mutation of any track it doesn't own; position = `current_song_time`; `warping` ends at 0 even when the fake auto-warps; the R3 readback catches a mutated foreign track; the CLIP_CREATE_FAILED path flags the track.
- **Extension:** existing unit tests plus Playwright with the headless extension, `--mute-audio` and a tone page, against `fake_device` on ports 47893–47911. Assert the received WAV, the popup state sequence `recording→sending→placing→placed`, offline then "Drop in", and every §5 message rendered.
- **Live run (gate, manual, a new empty set, 12.4.17, muted, never saved).** Merges robustness T-L and skeptic S1–S5.
  - L1 stopped after clicking bar 17 → beat 64. L2 playing → the Record-time beat ±1. L3 Session view or "Back to Arrangement" lit → still lands, `arranger_visible` reported.
  - L4 Auto-Warp on, an 8-min file, 48 k in a 44.1 k set → `warping=0`, `looping=0`, right length. L5 200 tracks (frozen, grouped, armed) → identical snapshot.
  - L6 Cmd-Z count per insert (record it in live-api-notes). L7 arrangement recording → waits, take untouched. L8 dialog open → LIVE_BUSY, then Retry. L9 focus/selection, no xruns at 128.
- **Iteration 2:** watcher on a temp dir with slow and partial writes, `afconvert` on an m4a fixture, and one manual Shortcut run by the user.
- **CI:** Node and extension unit tests only, on pull requests; Python jobs removed.

## 9. Open questions for the user (via the leader)
1. **Phone relay = a Dropbox (or iCloud) folder: free, no new account, about 10–60 s, and no "landed" receipt on the phone (the Mac shows it)?** Recommended: yes. If you want instant delivery with a receipt, R2 costs $0 but needs a new Cloudflare account.
2. **Retire the Python service and the BPM/grid analysis (parked in git tag `v1-final`, nothing deleted from your data)?** Recommended: yes. It removes one background process and all its failure modes.
3. **Will you add the device to your default set once (File ▸ Save Live Set as Default Set)?** We can't do it for you. Recommended: yes. Old sets need a drag-in, and Chrome says so in red.

Leader-level (not for the user): playhead rule while playing (proposed: Record-time beat, skeptic K1); drops older than 10 min wait for a click; max length (300 s proposed); a flagged empty track vs deleting our own empty track on failure (proposed: flag, never delete); popup vs side panel (designer).

## Changed after critique (round 2: read robustness + skeptic)
- **Adopted from robustness:** `find_arrangement_clip_by_path` dedupe; copy every phone file out of the sync folder; `looping=0` with readback and `WARP_STUCK`; wait while recording; a serial queue at least 250 ms apart; watchdogs; the 10-min stale rule; the bench rows.
- **Adopted from skeptic:** the Record-time playhead rule; fewer undo steps (no colour, no `set_clip_name`); the Session-view hint; the default-set tip; Live 12.4.17; the S1–S5 spikes.
- **Rejected:**
  - Keeping the Python service, SQLite ledger and lease. The set is the ledger, and Node holds the queue. A second process adds `service_down` for no gain at one user.
  - R2 as the default. It needs a new account, a Worker and token pairing; it stays the fallback if S4 fails.
  - Robustness Q1 (the insert marker while playing). It can land minutes from where the user was.
- **Trade-off kept:** "Live closed" and "device not in this set" share one message that gives both fixes.
