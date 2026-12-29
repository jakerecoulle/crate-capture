# Critique: SKEPTIC on pragmatist + robustness

## Relay verdict: iCloud Drive wins for iteration 2, R2 is the upgrade path, Dropbox loses

| | iCloud folder | Dropbox folder | Cloudflare R2 + Worker |
|---|---|---|---|
| New account or app | none: Shortcuts' "Save File" goes to iCloud Drive natively | the phone must have Dropbox logged in | **new Cloudflare account**: user decision, card possibly asked (conflicting sources) |
| Hidden limits | 5 GB free (user's plan unknown) | **Basic plan = 3 devices max** ([Dropbox help](https://help.dropbox.com/account/computer-limit)). Adding the phone may log out another device. 2 GB cap | 100 MB body; free tiers |
| Latency | seconds to minutes, erratic (anecdotal) | ~similar (File Provider), unverified | ~1–3 s plus the poll interval |
| Phone receipt ("on track 8") | no | no | **yes**: the only option that can give one |
| Code we own | watcher plus 1 Shortcut | the same | Worker, tokens, pairing QR, Keychain, lifecycle, poller |

- **Why iCloud wins:** R4 says "minimal extra pieces" and the user said "extremely simple". iCloud adds zero apps, zero accounts and zero servers.
- **Why Dropbox loses:** it has the same watcher and the same latency as iCloud, plus two real ways to break: the device limit and the 2 GB cap. It only wins if the user is on a paid Dropbox plan *and* already uses Dropbox on the phone. That's worth one question.
- **Why not R2 now:** R2 is clearly better UX (a receipt, ~2 s). But it is a second product: auth, pairing, token rotation and a deployed Worker. Ship iCloud first behind the same `source` interface. Offer R2 only if S4 shows a p90 above 2 min, or the user asks for phone confirmation.

## Pragmatist draft

**Gets right (I'm stealing it):**
- **Kill the Python service; the device's node.script is the server.** This fixes my K3 better than I did: "Live closed" and "device missing" become one honest message, with no launchd and no venv. Persist-before-ack still holds (`.tmp` → rename before the 200).
- A synchronous POST plus an idempotent `X-Drop-Id` is simple and enough.
- Old phone files wait for a "Drop in" click. `afconvert` to `drops/`, so Live never references a cloud-sync path.

**Breaks:**
1. **Wrong place while playing (K1).** §1 reads `current_song_time` *at insert*. With Live playing at 124 BPM, the stop → encode → POST → trim → LOM path takes ~2–4 s. That is a clip 1–2 bars after the moment the user meant, every time. L1's "±1 beat" test doesn't fit that design.
2. **A device-hosted server dies with the set.** Opening another set kills node.script mid-POST. The outbox covers Chrome. But `folder.mjs` can be halfway through `afconvert` when it dies: the stale `.tmp` needs a sweep at startup, and the source file must only move to `Done/` after the insert.
3. **Two sets, two Lives?** Not possible on one Mac, fine. But two copies of the device in one set → `EADDRINUSE` → the second device shows an error, while the first keeps working. Good. Test that the *first* one doesn't die when the second is deleted.
4. **Dropbox recommendation** has the 3-device limit unexamined (above).
5. **Facts:** the installed Live is **12.4.17**, not 12.4.16. Also, the returned clip id was **0** until about 12.2 ([forum](https://cycling74.com/ja/forums/trackcreatemidiclip-function-doesnt-return-correct-clip-id)). Diffing is right; keep it.
6. **Deleting `service/` from the tree** conflicts with the 2026-12-22 decision ("grid-fit kept behind a flag"). A tag is fine, but the leader must record that this supersedes the decision.

**Change:** take the position at **Record start** when playing (Q1 below). Sweep `.tmp` at startup. Ask the Dropbox-plan question or default to iCloud.

## Robustness draft

**Gets right (stealing it):**
- The `waiting_for_recording` state (don't insert during arrangement recording).
- The ≤ 10 min auto-insert rule.
- `looping=0` alongside `warping=0`.
- `WARP_STUCK` as a loud state.
- Never reference a cloud-sync path.
- A watchdog on every state.
- Rate-limit bursts (≥ 250 ms).
- "Tell the user to delete the track, not Cmd+Z ×N."

**Breaks:**
1. **Path-scan dedupe stalls Live.** "Scan `track.arrangement_clips[*].file_path`" on every insert. In a 200-track set with thousands of clips, each `get` is a LOM round trip on Max's low-priority thread. That is seconds of work, and it can delay the UI. Scan only the tracks we created (name or color tag), or keep a ledger in the device.
2. **Keeps the Python service and launchd.** That adds a `service_down` state, a "Start helper" button and release symlinks. Those are failure modes the pragmatist simply deletes. Under R1 (the top priority), fewer processes win.
3. **R2 as the default for iteration 2** costs a new account, a deployed Worker, two token scopes, QR pairing and Keychain storage. That is not "a small addition" (R4). It is right as phase 2b.
4. **Q1 recommends (b), the insert marker / `start_time`, while playing.** If the user started playback at bar 1 and is now listening at bar 33, the clip lands at bar 1: far from what they were looking at. `start_time` while stopped is also unverified (the insert marker and `start_time` can differ after a click). Spike S5 must settle this.
5. **The phone status endpoint** has the Mac posting state back to the Worker. That is more cloud surface, and the phone Shortcut must poll after ~20 s. That's ugly in Shortcuts, which has no background wait-and-notify.

**Change:** keep the state table and the safety rules. Swap the service for the pragmatist's in-device server. Make iCloud the default source and R2 the opt-in upgrade. Limit the dedupe scan to tracks we own.

## Shared blind spots (both drafts)
- **Undo count unknown.** Both log it as a test (T-L6 / not in L1–L6). It must be a pre-build spike: if one insert takes 6 Cmd+Z presses, "Undo: delete track" copy belongs in the popup spec.
- **The user can't see it.** Live in Session view, or Arrangement overridden: the clip lands but is invisible. Neither draft surfaces "switch to Arrangement (Tab)" in the `placed` state.
- **Auto-Warp pref is unverified.** Both handle it defensively (good). Confirm in S1 before the designer writes copy about it.
