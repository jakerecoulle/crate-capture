# Drop contract v2 (frozen, day 0)

Source: `.team/v2/design/draft-pragmatist.md` §1, copied verbatim. Owners: Dev A (extension, client) and
Dev B (device, server). Any change goes through the leader.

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


### Leader additions (2026-12-29, binding)
1. `GET /v2/status` adds `live.song_beats` (float, `Song.current_song_time`). `POST /v2/drops` takes an optional header `X-Drop-At`: the song beats at Record time (sent when Live was playing).
2. `GET /v2/drops/{id}` while the drop is in flight returns `202 {id, state:"placing"|"waiting_for_recording"}`. An unknown id returns `404 {id, code:"NOT_FOUND", message, fix}`.
3. A duplicate (the file is already in the set, found by `find_arrangement_clip_by_path`) returns `200 {id, state:"duplicate", track_number, track_name, bar, ...same fields as placed}`. A retried POST of an id the device already finished returns the stored body unchanged (§1 idempotency).
4. The POST 200 body adds an optional `arranger_visible: bool` when the LOM can read it.

### Error codes (leader ruling 2026-12-29)
Every error body is `{id, code, message, fix}`. The extension shows an unknown code by its `message`.

| Code | HTTP | message | fix |
|---|---|---|---|
| `SILENT` | 422 | That was silent — nothing was added to Live. | Check the tab is playing, then record again. |
| `DISK` | 507 | Couldn't save the audio on this Mac (disk full?). | Free some disk space, then Retry. |
| `LIVE_BUSY` | 503 | Live didn't answer. | Close any open dialog in Live, then Retry. |
| `WARP_STUCK` | 500 | Placed, but Live warped it. | Turn Warp off in the clip. (Body also has `track_number`, `track_name`, `bar`.) |
| `CLIP_CREATE_FAILED` | 500 | Live couldn't place the clip: `<detail>`. | The empty track is flagged "? capture failed"; delete it, then Retry. |
| `TRACKS_CHANGED` | 500 | Something unexpected changed in your set. | Check Undo in Live. |
| **Added by Dev B (leader approved 2026-12-29):** | | | |
| `BAD_REQUEST` | 400 | Missing or bad `X-Drop-Id` / headers. | Update the extension. |
| `FORBIDDEN` | 403 | Wrong `Host` or `Origin`. | Only the Crate Capture extension can send. |
| `NOT_FOUND` | 404 | Unknown drop id (GET only). | Send the drop again. |
| `TOO_LARGE` | 413 | The body is over 200 MB. | Record a shorter clip. |
| `TOO_LONG` | 413 | Longer than 5:00 — nothing was added. | Record a shorter clip. |
| `BAD_AUDIO` | 415 | Couldn't read that audio. | Record again; if it repeats, report it. |
| `LIVE_ERROR` | 500 | Live refused the insert: `<detail>`. | Retry; if it repeats, report it. |
| `RECORDING_TOO_LONG` | 503 | Live was recording for over an hour — nothing was added. | Stop recording in Live, then Retry. (Added after PR #131 review; leader approved 2026-12-29.) |

### Host and Origin (leader ruling 2026-12-29)
- `Host` must be exactly `127.0.0.1:47823` (the port the device listens on) on every request, else `403 FORBIDDEN`.
- Any `Origin` starting `http://` or `https://` is refused on ALL endpoints (`403 FORBIDDEN`): web pages can never call the device.
- An `Origin` of `chrome-extension://<32 letters a-p>` is accepted (unpacked extension ids differ per machine; no manifest key).
- `POST` requires an `Origin`. A `GET` with no `Origin` is accepted (local tools, curl).
- Optional allow-list: `~/Library/Application Support/CrateCapture/config.json` `{"allowed_origins": ["chrome-extension://<id>"]}`. When present and non-empty, only those extension origins pass.
- Accepted extension origins get `Access-Control-Allow-Origin: <origin>`; `OPTIONS` preflight answers 204 with `Access-Control-Allow-Headers: Content-Type, X-Drop-Id, X-Drop-Name, X-Drop-Source, X-Drop-At`.

### Retry storage (leader ruling 2026-12-29)
- The device stores and replays (by `X-Drop-Id`, POST and GET) only outcomes where the clip IS in Live: `placed`, `duplicate`, and `WARP_STUCK` (placed but warped).
- Every other error (no clip placed: `DISK`, `LIVE_BUSY`, `LIVE_ERROR`, `CLIP_CREATE_FAILED`, `SILENT`, `TOO_LONG`, `BAD_AUDIO`, `TRACKS_CHANGED`, ...) is NOT stored. A POST with the same `X-Drop-Id` retries for real; `find_arrangement_clip_by_path` still prevents a second clip. `GET /v2/drops/{id}` returns the last such error until the retry, then the new outcome.
- On a retry after `CLIP_CREATE_FAILED`, the device reuses its own flagged empty track ("? capture failed") if it is still there and untouched (same name, no clips), restoring its name and colour; otherwise it creates a new track.

### Clarifications after the PR #131 review (2026-12-29)
- `GET /v2/status` also returns `update: {latest:"x.y.z", url} | null` (#193): a newer release than this device, from the device's daily, cached GitHub check (`url` is the release page). `null` when up to date, offline, or `update_check: false` in config.json.
- `GET /v2/status` returns `live: null` while lom.js has not answered for 5 s (device loaded, Live busy or still starting). The extension shows "Looking for Live…" then.
- A clip that IS placed but fails a readback check (for example Live put it at another beat) returns `200 {state:"placed", ...the ACTUAL values, readback_mismatch:"<detail>"}`, and it is stored like any placed drop. It is never `LIVE_ERROR`.
- Dedupe and readback match a clip's `file_path` by NFC-normalised equality, or by the ASCII drop folder `.../<X-Drop-Id>/<name>.wav`, so an NFD or symlink-resolved path from Live still dedupes.
- The 5:00 limit (`TOO_LONG`) applies to the length AFTER the silence trim.
- Phone drops ignore `X-Drop-At`: they always go to the playhead.
- Internally Node sends lom.js an `expires_at` (now + the request timeout) with each insert, and `abort <id>` when it gives up; it answers `LIVE_BUSY` only after a further 5 s grace. lom.js checks the deadline before **each** Live change (create or reuse the track, create the clip, set warping/looping) and stops there with `EXPIRED`; a Live call already running is not interrupted. What that guarantees:
  - No Live change for the drop starts after its deadline, except flagging our own clip-less track.
  - A track made before the deadline but left without a clip is flagged "? capture failed" (red, never deleted), as for `CLIP_CREATE_FAILED`, the answer is `LIVE_BUSY`, and the retry reuses that track.
  - If the deadline passes after the clip landed but before it was unwarped, the answer is `WARP_STUCK` (the clip is in Live, stored), not `LIVE_BUSY`.
  - So a `LIVE_BUSY` answer is not followed by a late clip, unless one single Live call runs longer than the 5 s grace.

### Native helper: Mac Capture (leader ruling 2026-12-30, #203)
A native client (today only Mac Capture, `mac/`) uses the same endpoints and body as the extension. It has no
Origin, so it proves itself with a per-install secret instead. Design: `docs/mac-capture.md`.
- **The secret.** At start the device writes `~/Library/Application Support/CrateCapture/helper-token`: 64 lowercase
  hex chars (32 random bytes) and a newline, mode `0600`, folder created `0700`. It is created once and kept. A file
  with wider permissions is tightened to `0600`; a damaged one is replaced; a symlink is refused (the helper path stays off).
- **The header.** The helper sends `X-Crate-Helper-Token: <token>` and **no `Origin`**, on every request.
- **Checks, in order** (`checkRequest` in `server.mjs`):
  1. `Host` must be exactly `127.0.0.1:47823`, as before (DNS rebinding).
  2. If `X-Crate-Helper-Token` is present: an `Origin` of any kind → `403 FORBIDDEN`; a device without a token →
     `403`; a value that is not this install's token (constant-time compare) → `403`. Otherwise accepted.
  3. Without the header, the Origin rules above are unchanged (POST still needs an extension Origin).
- **`X-Drop-Source: mac`** is accepted only on the helper path, and the helper path accepts only `mac`
  (anything else → `400 BAD_REQUEST`).
- No CORS: helper answers carry no `Access-Control-Allow-Origin`, and the preflight's allowed headers do not
  include `X-Crate-Helper-Token`, so a web page can never send it.
- **Position and staleness:** a `mac` drop follows the Chrome rule: `X-Drop-At` (the song beats at Record, sent
  when Live was playing) or the playhead. Like Chrome it is never held as `waiting` for being old; the helper's own
  outbox does not auto-send takes older than 10 minutes.
- Everything else is unchanged: 16-bit (or any supported) WAV body, `X-Drop-Id` UUIDv7 idempotency, the 200 MB
  cap, the 5:00 `TOO_LONG` limit after the device-side silence trim, error bodies and retry storage.
- Threat model: the token keeps out web pages and other users on the Mac. Any process running as the same user
  can read it, as it could already drive Live; that is accepted.
