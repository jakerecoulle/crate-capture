# v2 relay design — phone → cloud → Live, for other people (robustness architect)

USER DECISION 2026-12-29: works for other people, so sync folders are out.
Leader constraints: Chrome → Live stays local; the cloud only carries off-Mac sources; the phone side is a PWA; pairing is by QR code, with no email accounts.
**[V]** = verified in docs or locally; **[U]** = unverified, a spike proves it.

## 1. Shape

```
 Phone PWA (drop.<domain>)                Cloudflare                           Mac
 ┌────────────────────────┐  HTTPS   ┌──────────────────────────────┐  WSS (outbound,  ┌──────────────────┐
 │ record (MediaRecorder) │─────────▶│ Worker  (router, auth, PWA)  │◀─held by device)─│ M4L node.script  │
 │ or pick/share a file   │ PUT blob │   │                          │                  │  relay.mjs       │
 │ AES-GCM encrypt (E2E)  │ GET stat │   ▼  one Durable Object per  │── "drop" push ──▶│  → decrypt       │
 │ show "On track 7·bar 33"│◀────────│  Mac  = "mailbox"            │◀── ack+result ───│  → ingest(drop)  │
 └────────────────────────┘          │  SQLite: drops, chunks,      │  GET blob HTTPS  │  → lom.js → Live │
                                     │  phones, status; alarm=expiry│                  └──────────────────┘
                                     └──────────────────────────────┘
 Chrome ext ──── 127.0.0.1:47823 ────────────────────────────────────────────────────▶ same ingest(drop)
```

- **A mailbox per Mac (one Durable Object per `mac_id`).** It holds the WebSocket, the queue, the
  encrypted blobs and the statuses in one transactional SQLite store. Per-user isolation is
  structural: a token only ever reaches its own DO.
- **The device holds one outbound WebSocket.** Node for Max inside Live 12 is **v22.18.0** [V, local
  binary], so it has the built-in `WebSocket` client, `fetch` and `crypto`, and needs no npm
  dependencies.
- **Why a WebSocket and not long-poll:** the DO Hibernation API costs nothing for duration while idle
  [V], and protocol pings are free [V]. Pushes are instant. Presence is exact: "socket connected" means
  Live is open with the device loaded, so the phone can say "your Mac is offline" truthfully (R1).
  Long-poll would cost one request every ~30 s per Mac and give fuzzier presence.

## 2. Pairing (no email accounts)

| Step | Who | What |
|---|---|---|
| 1 | device (first "Pair a phone") | `POST /v1/macs` → `{mac_id, mac_secret}`. The secret is stored in `~/Library/Application Support/CrateCapture/cloud.json` (0600). It is never in the device folder or git. |
| 2 | device | generates `k_e2e` (32 random bytes, kept local), then `POST /v1/macs/{id}/pairing` → `{code: "K7Q-4MZ", expires: +10 min, single_use}` |
| 3 | device UI | shows a QR code for `https://drop.<domain>/p#c=K7Q4MZ&k=<k_e2e b64url>&m=<mac_name>`, plus the typed code. The `#fragment` is never sent to the server. |
| 4 | phone | the PWA calls `POST /v1/pair/claim {code, phone_name}` → `{phone_id, phone_token, mac_id}`, and stores the token and `k_e2e` in IndexedDB |
| 5 | device | gets a `phone_paired` push: "Jo's iPhone paired ✓" |

- **Tokens:** 256-bit random. Only `SHA-256(token)` is stored, compared in constant time. The phone
  token's scope is `upload:mac_id` and `status:own drops`. The Mac secret's scope is
  `socket, blob read/delete, phones admin`.
- **Several phones:** each one has its own token. The device's "Phones" list shows name and last
  used, with **Revoke**, which deletes that token's hash so its next call gets 401.
- **Several Macs:** the PWA keeps a list of `{mac_id, name, token, k}` and shows a "Send to: Studio
  Mac ▾" picker. Pairing a second Mac just adds a row.
- **Rotation:** the phone token slides. Each upload can return a fresh token, and an unused one dies
  after 180 days. "Reset cloud link" on the device rotates `mac_secret`, revokes every phone and
  makes a new `k_e2e`. That is the lost-laptop button.
- **Abuse:** pairing codes are single-use, last 10 min, and allow 5 tries per code and per IP. Uploads
  are capped at 100 MB each, 60 per hour per phone, and 2 GB pending per Mac.

## 3. Delivery protocol (exactly-once insert, at-least-once transport)

```
phone  PUT  /v1/drops/{drop_id}        hdr: Authorization: Bearer <phone_token>, X-Meta: <enc json>
       body: AES-GCM(k_e2e, audio) in 1 MiB chunks (multipart-free: Content-Range per chunk)
DO     store chunks (BLOB rows ≤ 1 MiB; limit is 2–8 MB per row, docs disagree [U]) → state=uploaded
DO → device (WS)  {t:"drop", drop_id, bytes, sha256_ct, created_at}
device GET  /v1/drops/{drop_id}/blob  (mac_secret)  → .part → sha check → decrypt → afconvert → WAV
device → DO (WS)  {t:"ack", drop_id, result:{status:"inserted"|"duplicate"|"failed", track, bar, code?}}
DO     delete chunks, keep 7-day status row (no audio) → phone GET /v1/drops/{id} shows the result
```

- **Idempotent upload.** `drop_id` is a UUIDv7 made on the phone. A re-PUT of a complete drop returns
  200 with its current state. A re-PUT of a partial one resumes from the next missing chunk.
- **Idempotent insert.** The device ledger, plus the Live path scan (`arrangement_clips[*].file_path`),
  turn a redelivery into `duplicate`, reported with the same track and bar.
- **Redelivery.** Every pending drop is resent on each socket connect, and when no ack arrives within
  60 s. The DO never deletes audio without an ack that carries a result.
- **Expiry.** A DO alarm deletes undelivered chunks after **7 days** (the user can't change this) and
  sets the status to `expired`. The phone shows "Expired: your Mac wasn't online for 7 days".
- **Phone status.** The page polls `GET /v1/drops/{id}` every 2 s while it's open. If you leave, the
  PWA's "Sent" list re-checks the next time it opens. No push notifications in iteration 2.

| Phone sees | When |
|---|---|
| "Uploading… 62%" | chunks in flight; resumable |
| "Sent. Your Mac is offline. It drops in when Live opens with Crate Capture" | no socket |
| "Your Mac is getting it…" | socket up, drop pushed |
| "Waiting on your Mac: press Drop in" | device held it because it was stale (> 10 min, ruling in draft) |
| "On track 7 · bar 33 ✓" | ack inserted or duplicate |
| "Live couldn't add it: <reason>. Retry" | ack failed; Retry re-queues the same drop_id |
| "Expired after 7 days" / "This phone was unpaired" | alarm / 401 |

## 4. Privacy

- **E2E encryption: yes, it's worth it.** It's about 80 lines (WebCrypto AES-GCM on the phone, Node
  `crypto` on the Mac). The key only lives in the QR fragment and the two endpoints. The operator, the
  user's own Cloudflare account, never holds playable audio, even by accident or under a subpoena.
  That makes "we can't listen to your memos" a true sentence for other people.
- File names and titles are encrypted too (`X-Meta`). In clear the server sees only size, time, ids
  and status.
- **Limit (stated honestly):** we also serve the PWA's JavaScript, so a compromised server could ship
  a key-stealing page. Mitigations are a strict CSP, no third-party scripts, a versioned app hash
  shown on the device ("PWA build a1b2c3"), and Subresource Integrity. That's good enough for this
  threat model.
- **At rest:** Cloudflare encrypts DO and R2 storage [U: documented as encrypted at rest; confirm in
  the spike], and our layer is already ciphertext.
- **Retention:** audio lives until it's delivered, at most 7 days. Status rows (no audio, no names)
  are kept 7 days. Logs hold request id, route, status and bytes only; no bodies, no tokens, no
  names; Workers log retention is the platform default.
- **Delete everything:** "Reset cloud link" also calls `DELETE /v1/macs/{id}`, which wipes the DO.

## 5. Platform comparison

Load: 20 uploads × 5 MB per user per month = 100 MB in and 100 MB out per user, stored a few hours on
average (worst case 7 days).

| | **Cloudflare Workers + DO (+R2 later)** | Supabase | Firebase | Fly.io |
|---|---|---|---|---|
| 1 user | **$0**, Workers Free, no card [V: free plan has SQLite DOs] | $0, but the free project **pauses after ~7 idle days** [V], which breaks an occasional user | $0 usage, but Storage **needs Blaze (card)** [V] | ~$2.19/mo smallest machine, no free tier for new accounts [V-ish] + card |
| 100 users | **$0** (≈ 40 k req/mo, 10 GB/mo through DO storage, well under the 5 GB stored cap) | $25/mo Pro (to stop pausing) | ≈ $0–2 (egress ~10 GB) [U] | ~$3–5 |
| 10,000 users | **≈ $5–10/mo** (Workers Paid $5 base [V]; at ~1 TB/mo move blobs to R2: storage ~$1, egress $0 [V]) | ≈ $25 + egress overage on ~1 TB ≈ $90+ [U] | ≈ $120+/mo, mostly egress [U] | ≈ $30+ (bandwidth + machines + volume) [U] |
| Card needed | no until Paid; R2 needs one [V] | at Pro | yes (Blaze) | yes |
| Cold start | none in practice (isolates; DO wake is ms) | Edge Functions: some | Functions: seconds | none if always-on, 1–3 s with autostop |
| Push to Mac | DO WebSocket hibernation, $0 idle | Realtime (works, counted connections) | Firestore listeners | we write it |
| Code we own | ~450 lines TS (Worker + DO) + PWA | SQL/RLS + storage policies + function + PWA | rules + functions + PWA | full server, TLS, storage, patching |

**Recommend Cloudflare Workers + Durable Objects, with blobs stored in DO SQLite at first** (no card,
$0 for 1–100 users). A `BlobStore` interface lets R2 replace the DO chunks once storage approaches
the free 5 GB cap or the operator goes Paid at around 10k users. Supabase fails "occasional user" on
free; Firebase and Fly need a card from day one.

## 6. Distribution for other people

| Piece | Path | Notes |
|---|---|---|
| Chrome extension | Chrome Web Store, **$5 one-time** developer fee [V]; **Unlisted** listing first | Permissions: `tabCapture`, `offscreen`, `storage`, host `http://127.0.0.1:47823/*`. A privacy policy page is needed (audio stays local; phone audio is E2E). Expect a manual review of days for tabCapture [U]. Beta testers can load it unpacked meanwhile. |
| M4L device | download page (GitHub Releases or a static page on the same Worker): `CrateCapture-2.x.amxd` | **Spike:** check whether freezing embeds the `node.script` .mjs files [U]. If it doesn't, ship a zip with `.amxd` + `node/` side by side (F14 followup). The user drags it into a set, or saves it in their default set themselves. |
| PWA | `https://drop.<domain>` served by the Worker | iOS: "Add to Home Screen", record with MediaRecorder (audio/mp4) [U on the current iOS], or pick a Voice Memo via `<input type=file accept="audio/*">` after "Save to Files". Android: Web Share Target, so the PWA shows up in the share sheet [V: Chrome-only; not on iOS]. |
| macOS signing | **none needed if everything stays inside Max** | No native binaries, no npm native modules; Live's own signed Node runs our .mjs. A downloaded zip carries quarantine, but .amxd/.mjs aren't executables, so Gatekeeper shouldn't prompt [U, spike]. `afconvert` ships with macOS [V]. |
| Domain | `workers.dev` subdomain is free; a custom domain costs ~$10/yr | Phones save the PWA's URL, so pick a stable one before beta |

**One-time setup (target: under 3 minutes):** (1) install the extension; (2) the popup says "Get the
Live device", and the user downloads it and drags it onto any track; (3) the popup turns green, "Live
is listening"; (4) optional: the device's "Pair a phone" shows a QR code, the phone scans it, adds the
PWA to the home screen, and sends a test memo that lands on a new track.

## 7. What goes into iteration 1 now (the minimum)

Ship **no cloud code** in iteration 1. Dead, disabled network code is a liability. Freeze only these
seams:
1. `ingest(drop)` takes `{drop_id (UUIDv7 from the source), source: "chrome"|"phone", title,
   created_at, file, pos_policy: "record_start"|"insert_marker"}` and returns
   `{status, track, bar, code?}`, the exact shape the phone shows later.
2. The ledger is keyed by an external `drop_id`, and the Live path scan is in place, so redelivery
   from any source is safe.
3. Input formats: `ingest` already runs files through `afconvert` when they aren't WAV. The Chrome path
   doesn't need this, but it's tested once with an m4a fixture.
4. A config home at `~/Library/Application Support/CrateCapture/` (not an Ableton folder).
5. The device UI reserves a "Phone" row that reads "Coming soon".
Iteration 2 then adds `relay.mjs` (~200 lines), the Worker + DO (~450), the PWA (~500) and the
pairing UI. About 4–6 dev-days.

## 8. Risks

| Risk | Containment |
|---|---|
| iOS Safari MediaRecorder or PWA quirks (background suspend mid-upload) | chunked, resumable PUT; the file picker is always available |
| Free-plan caps reached (100 k req/day, 5 GB DO storage) | free-plan limits fail loudly, not by billing [V]; status `relay_full`; switch to Paid + R2 |
| Lost `k_e2e` (Mac reinstalled) | pending drops can't be decrypted → phone sees "Re-pair needed"; Reset cloud link |
| Device on two Macs with the same `mac_secret` (copied folder) | the secret lives in App Support, not the device; the DO accepts one socket and the second gets "already connected" |
| A malicious upload (huge or non-audio) | size caps; the Mac checks the decrypted file with `afconvert`; reject → phone sees "Couldn't read that audio" |

## 9. User questions

1. **Cloud: Cloudflare Workers + Durable Objects on the free plan?** **Price:** $0 and no card for
   you and the first ~100 users. About $5–10/mo (Workers Paid) near 10k users. *Recommend yes:* it
   needs one free Cloudflare account, and it's the only option here with $0, no card and no idle
   pausing.
2. **Publish the Chrome extension on the Web Store as Unlisted (link-only)?** **Price:** $5
   one-time, plus Google identity verification and a privacy policy page. *Recommend yes, Unlisted*,
   until you want it public.
3. **Domain:** free `crate-drop.<you>.workers.dev`, or a custom domain at about $10/yr? *Recommend
   free for beta.* Changing it later means every phone re-adds the PWA, so buy one before a public
   launch.
