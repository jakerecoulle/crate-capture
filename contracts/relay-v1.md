# Relay contract v1 (phone → cloud → Live)

Spec: `.team/v2/design/relay.md` (§1–4). This file is the binding wire format for the three pieces:
`cloud/` (Cloudflare Worker + one Durable Object per Mac), `phone/` (PWA served by the Worker) and
`device/src/node/relay.mjs` (Node inside the Live device). Change it only with the leader.

## Ids, tokens, keys
- `mac_id`, `phone_id`: 16 random bytes, base64url (22 chars). `drop_id`: UUIDv7 made on the phone.
- `mac_secret`, `phone_token`: 32 random bytes, base64url. The server stores only `SHA-256(token)` and
  compares in constant time. Header: `Authorization: Bearer <token>`.
- `k_e2e`: 32 random bytes made by the device, base64url. It travels only in the QR URL **fragment**
  and lives only on the device (`cloud.json`) and the phone (IndexedDB). The server never sees it.
- Pairing code: 6 chars from `23456789ABCDEFGHJKMNPQRSTUVWXYZ`, shown as `K7Q-4MZ`, sent without the dash.

## Encryption (AES-256-GCM, WebCrypto on the phone, `node:crypto` on the Mac)
- Audio is split into plaintext chunks of exactly 1 MiB (the last may be shorter). `n` = chunk count.
- Per drop the phone makes an 8-byte random `nonce_prefix`. Chunk `i` (0-based):
  `iv = nonce_prefix ‖ uint32_be(i)`, `aad = utf8("<drop_id>:<i>:<n>")`, body = ciphertext ‖ 16-byte tag.
- Meta: JSON `{title, mime, created_at, bytes, n, nonce_prefix}` (`nonce_prefix` base64url), encrypted
  with a fresh random 12-byte iv and `aad = utf8("<drop_id>:meta")`; sent as
  `X-Meta: base64url(iv ‖ ciphertext ‖ tag)`. Titles and mime types are never in clear.
- The device rejects a drop whose chunk fails authentication (`BAD_AUDIO`, "Couldn't read that audio").

## HTTP API (Worker), JSON bodies, CORS only for the PWA's own origin
| Method + path | Auth | Request → Response |
|---|---|---|
| `POST /v1/macs` | none (rate-limited: see Hardening) | `{name}` → `201 {mac_id, mac_secret}` |
| `POST /v1/macs/{mac_id}/pairing` | mac | → `201 {code, expires_at}` (10 min, single use; a new one replaces the old) |
| `POST /v1/pair/claim` | none (5 tries per code; per client: see Hardening) | `{code, phone_name}` → `201 {phone_id, phone_token, mac_id, mac_name}`; bad/expired → `404 {code:"PAIR_CODE"}` |
| `GET /v1/macs/{mac_id}/phones` | mac | → `{phones:[{phone_id, phone_name, paired_at, last_used_at}]}` |
| `DELETE /v1/macs/{mac_id}/phones/{phone_id}` | mac | → `204` (revoke: that token gets 401 next call) |
| `DELETE /v1/macs/{mac_id}` | mac | → `204`, wipes the Durable Object (reset cloud link) |
| `PUT /v1/drops/{drop_id}` | phone | headers `X-Meta`, `X-Chunks: n`, `X-Bytes: <total ciphertext bytes>` → `200 {state, have:[i…]}` (create or resume) |
| `PUT /v1/drops/{drop_id}/chunks/{i}` | phone | body = one encrypted chunk (≤ 1 MiB + 16) → `200 {have_count}`; idempotent |
| `GET /v1/drops/{drop_id}` | phone (own drops) or mac | → `{drop_id, state, result?, mac_online}` |
| `GET /v1/drops/{drop_id}/chunks/{i}` | mac | → the stored chunk bytes |
| `GET /v1/macs/{mac_id}/socket` | mac | WebSocket upgrade (hibernation API) |
| `GET /` , `/p`, assets | none | the PWA |

Phone `state`: `uploading` → `uploaded` → `delivering` (pushed to the socket) → `placed` | `duplicate` |
`waiting` (device held it: "press Drop in") | `failed` (with `result.code`, `result.message`) | `expired`.
Errors: `{code, message}` with 400 `BAD_REQUEST`, 401 `UNAUTHORIZED`, 404 `NOT_FOUND`/`PAIR_CODE`,
409 `CONFLICT`, 413 `TOO_LARGE` (100 MB per drop), 429 `RATE_LIMITED` (60 drops/h per phone), 429
`RELAY_FULL` and `DAILY_LIMIT`, 503 `RELAY_PAUSED` (see Hardening, which supersedes the 2 GB figure).

## WebSocket (device ↔ Durable Object), JSON text frames
- Device → DO on connect: `{t:"hello", device_version}`. DO → device: `{t:"welcome", mac_name}`, then
  every drop in state `uploaded|delivering` as `{t:"drop", drop_id, n, bytes, meta, created_at}`
  (`meta` = the X-Meta string). A second socket for the same Mac is refused: `{t:"error", code:"ALREADY_CONNECTED"}`, close 4009.
- DO → device on a new complete upload: `{t:"drop", …}`. Redelivered on reconnect and when no ack in 60 s.
- Device → DO: `{t:"ack", drop_id, result:{status:"placed"|"duplicate"|"waiting"|"failed", track_number?, track_name?, bar?, code?, message?}}`.
  `placed`/`duplicate`/`failed` are final: the DO deletes the chunks and keeps a 7-day status row (no
  audio, no names). `waiting` keeps the chunks; a later ack finalizes it. Retry from the phone
  (`POST /v1/drops/{drop_id}/retry`, phone auth) re-queues a `failed` drop.
- DO → device: `{t:"phone_paired", phone_id, phone_name}`.
- Pings: the DO auto-responds to `"ping"` with `"pong"` (setWebSocketAutoResponse); the device pings every 30 s.
- Expiry: a DO alarm deletes undelivered chunks after 7 days and sets `expired`.

## Device side
- `~/Library/Application Support/CrateCapture/cloud.json` (mode 0600): `{relay_url, mac_id, mac_secret, k_e2e, mac_name}`.
  `relay_url` comes from `config.json` `relay_url` (set by `make setup RELAY_URL=…`); without it the Phone row says "Phone: not set up".
- Pairing UI: the device's "Pair a phone" button opens `http://127.0.0.1:47823/pair` in the default
  browser: a local page (Host/Origin rules as v2, GET only) that shows the QR code for
  `<relay_url>/p#c=<code>&k=<k_e2e>&m=<mac_name urlencoded>`, the typed code, and the paired phones with Revoke.
- A decrypted drop goes through `ingest(drop)` with `source:"phone"` (afconvert for m4a/mp4/caf/webm→WAV),
  position = the playhead (phone drops ignore `X-Drop-At`), same trim/SILENT/TOO_LONG rules, same 10-min "Drop in" hold.

## Local dev and tests
- Worker: `wrangler dev` / Miniflare; no Cloudflare account needed until deploy.
- Ports: relay tests 47905–47909, PWA tests 47910–47911. Never 47823. No audible sound.
- No key-shaped strings in commits: tests generate tokens and keys at run time.

## Leader rulings (2026-12-30, binding)
1. **Retry keeps audio.** A `failed` ack with a retryable code (`LIVE_BUSY`, `LIVE_ERROR`, `CLIP_CREATE_FAILED`,
   `DISK`, `TRACKS_CHANGED`, `WARP_STUCK`, `RECORDING_TOO_LONG`) keeps the chunks until the 7-day expiry;
   `POST /v1/drops/{id}/retry` sets the state back to `uploaded` and pushes it again. A non-retryable failure
   (`SILENT`, `TOO_LONG`, `BAD_AUDIO`, `TOO_LARGE`) deletes the chunks; its retry answers `409 CONFLICT`.
   The ack's `result.retryable: bool` tells the DO and the phone which kind it is.
2. **RELAY_FULL** is `429 {code:"RELAY_FULL"}` on `PUT /v1/drops/{id}` (2 GB pending for that Mac). Phone copy:
   "Your Mac's inbox is full. Open Live with Crate Capture so it can empty, then try again."
3. **`created_at`** is an ISO 8601 UTC string with milliseconds (`2026-12-30T02:21:21.321Z`) everywhere (meta, frames, status).
4. **No typed-code pairing.** The code alone can't carry the key, so the PWA has no "type a code" entry; pairing
   is QR only. The device still shows the code next to the QR so the user can check the phone shows the same one.
5. **The phone always sends WAV.** The PWA decodes every recording or picked file in the browser
   (`AudioContext.decodeAudioData`) and encodes 16-bit PCM WAV (source channels ≤ 2, decoded sample rate) before
   encrypting, so Android WebM/Opus never reaches `afconvert` (#155). The device keeps its afconvert fallback.
   `meta.mime` is then `audio/wav`; `meta.bytes` is the **plaintext** size.
6. **Held drops survive restarts.** On every socket connect the DO also re-sends drops in state `waiting`;
   the device re-holds them (10-min rule from `created_at`) until Drop in (#156).
7. `/pair` on the device takes POSTs only from its own page (per-page token + Origin check). `GET /v2/status`
   `phone` gains `relay` and `phones`; the extension ignores unknown fields.
8. **WARP_STUCK is not a failure on the relay** (amends rule 1, #171). The clip IS in Live, so the device acks
   `{status:"placed", code:"WARP_STUCK", message:"Placed, but Live warped it. Turn Warp off on the clip."}`; it is
   final (chunks deleted). The phone shows the placed line plus that note, with no Retry.
9. **Acks carry no names** (#172). `result` has `track_number` and `bar`, never `track_name` or any title;
   the phone shows "On track 7 · bar 33" and already knows its own title.

## Hardening (2026-12-29, #178): safe for strangers on the free Workers plan
No paid-only features: every limit is a counter in the existing Durable Objects. No class is renamed or
deleted, so paired Macs and phones keep working across the deploy; old Macs need no migration.

**Client key.** `SHA-256(salt ‖ ":" ‖ CF-Connecting-IP)`, hex. The salt is 32 random bytes per UTC day, made
on first use in the `Directory` instance `salt:<YYYY-MM-DD>`, which deletes itself after two days. Raw IPs are
never stored or logged (counter instances are named `rl:<bucket>:<client key>`).

| Limit | Value | Over → |
|---|---|---|
| New Macs (`POST /v1/macs`) per client | 5 per hour, 20 per UTC day | 429 `RATE_LIMITED` |
| New Macs, whole relay | 500 per UTC day | 429 `RATE_LIMITED` |
| Pair-claim tries per client | 20 per 10 min (each code still allows 5 tries) | 429 `RATE_LIMITED` |
| Drops started per Mac (all phones) | 200 per UTC day | 429 `DAILY_LIMIT` |
| Ciphertext declared per Mac (`X-Bytes`) | 2 GiB per UTC day | 429 `DAILY_LIMIT` |
| Audio pending per Mac (replaces ruling 2's 2 GB) | 500 MiB | 429 `RELAY_FULL` |
| Drops per phone (unchanged) | 60 per hour | 429 `RATE_LIMITED` |

- Every 429 and 503 body is `{code, message, retry_after}` (whole seconds) and carries `Retry-After`.
  `DAILY_LIMIT` waits until the next UTC midnight; `RELAY_FULL` says 60 s when the Mac is online, else 3600.
- Daily counts come from the drop rows (kept ≥ 7 days), checked when a drop is created; a resumed upload is not counted again.
- **Idle Macs.** `last_seen` (Mailbox `meta`) is set when the Mac is made and on every socket connect. The
  Mailbox alarm deletes the whole Mailbox 60 days after `last_seen`, after removing the `tok:` routing entries
  for the Mac secret and every phone. A socket still open at that moment restarts the clock instead. Macs made
  before this change get `last_seen` = their next activity; one that never comes back keeps its (small) rows.
- **`RELAY_MODE`** (`wrangler.toml` `[vars]`, default `on`): `on` | `paused` | `off`; unknown values act as `off`.
  - `paused`: `POST /v1/macs`, `PUT /v1/drops/{id}` and chunk PUTs answer 503 `RELAY_PAUSED`. Sockets,
    deliveries, status, Retry, pairing codes and claims keep working.
  - `off`: every API call answers 503 `RELAY_PAUSED` (message "The shared relay is off for now"). `GET /p`
    answers 200 with a plain notice page; other pages 503. CORS preflights still answer. Stored data is untouched.
- Phone copy: `DAILY_LIMIT` "Daily limit reached — try again tomorrow."; `RELAY_PAUSED` "The shared relay is
  paused. Try again later."; both with "Your recording is saved on this phone." and Retry. `RELAY_PAUSED` is not
  retried automatically. `RELAY_FULL` keeps ruling 2's copy.
- Device: a 429/503 on `POST /v1/macs` sets the Phone row to "the relay is busy" / "the shared relay is
  paused", shows the same in plain words on `/pair`, and does not ask again until `retry_after` (default 1 h,
  at most 1 day). The socket's existing backoff (≤ 60 s) covers `off`.

## Reports (2026-12-29, #183): "Report a problem"
A user-sent support report becomes an issue in a **private** repo. The relay stores nothing; it never sees audio.

| Method + path | Auth | Request → Response |
|---|---|---|
| `POST /v1/reports` | none (rate-limited) | JSON ≤ 256 KB → `201 {report_id}` (`r-` + 8 characters) |

- **Body:** `{source: "device"|"extension"|"phone", versions: {app, …}, os, note, errors: [{code, at, ms, …}], log_tail: [lines] | "text", …}`
  (at most 30 top-level fields). Bad shape → 400 `BAD_REQUEST`; over 256 KB → 413 `TOO_LARGE`.
- **Scrubber** (`device/src/node/scrub.mjs`; `cloud/src/scrub.mjs` and `phone/src/scrub.mjs` are byte-identical copies,
  a test checks). The sender scrubs, and the relay scrubs again: home and other absolute paths, emails, IPv4/IPv6
  (not 127.0.0.1), `Bearer …`, base64url tokens over 20 characters (UUIDs stay), pairing codes, URL query strings
  and fragments, and caller secrets (user name, computer name, Mac and phone names) are replaced by `<path>`,
  `<email>`, `<ip>`, `<token>`, `<code>`, `?<q>`, `<redacted>`. Track and tab titles become `title#<7 base36>` (FNV-1a,
  stable). Keys like `*token*`, `*secret*`, `k_e2e` are dropped. Caps: note 2000 characters, 300 log lines of 500,
  arrays 50, depth 5, 200 000 characters of JSON (oldest log lines go first).
- **Limits:** 5 per UTC day per client key (as Hardening), 500 per UTC day for the whole relay → 429 `RATE_LIMITED`.
- **Switches:** no `GITHUB_REPORTS_TOKEN` secret → 503 `REPORTS_OFF` ("Reports are turned off on this relay"), checked
  first. `RELAY_MODE=off` → 503 `RELAY_PAUSED` as every API call; `paused` still takes reports (that is when people
  need them). GitHub failing → 502 `REPORTS_FAILED`.
- **Issue:** in `REPORTS_REPO` (wrangler `[vars]`, default `jakerecoulle/crate-capture-private`). Title
  `[report] <source> <first error code or "no error"> v<versions.app>`; body opens "## In plain words" with a readable
  summary and the note in a fenced block (no mentions), then the report JSON in a collapsed `<details>`. Labels
  `report` and `area:<source>` (a 422 is retried without labels).
- **Device:** the "Report a problem" button opens `http://127.0.0.1:47823/report` (same Host/Origin/token rules as
  `/pair`): the exact scrubbed report, a note box and Send. `POST /report/send` posts to `<relay_url>/v1/reports` and
  shows the id or the error in plain words. `relay_url: "off"` → "Reports are turned off", nothing sent.
- **Extension:** the popup's "Report a problem" opens the device's `/report` when `GET /v2/status` answers, else its
  own help page (how to report from the device or the phone).
- **Phone:** "Report a problem" at the bottom of the app: phone-side state only (app version, user agent, Mac counts,
  recent drops' codes and timings, this session's event log), same preview → note → Send.
