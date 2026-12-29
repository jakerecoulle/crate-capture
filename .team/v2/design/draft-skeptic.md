# v2 draft — SKEPTIC (red team)

Lens: attack the assumptions in `.team/v2/brief.md`. Verdict up front:

- **Bridge: keep the Max for Live device.** It is the only way that needs no writes to Ableton user folders, and our team can't do those writes. Its real cost is that the device must be in each set. Handle that with honest status (R1), not a new bridge.
- **Phone: no cloud service.** Use an iCloud Drive inbox folder plus a share-sheet Shortcut. That costs $0 and needs no new account. Accept that it is slow and gives no feedback on the phone.
- **Biggest product risk:** the clip lands in the wrong place, or the user can't undo it cleanly. The API calls aren't the risk.

Checked locally: Live **12.4.17** is installed at `/Applications/Ableton Live 12 Suite.app`. iCloud Drive is enabled (`~/Music/library` exists). Dropbox.app is installed (`~/Music/library`).

## 1. Top risks, ranked

| # | Risk | Severity | Likelihood |
|---|---|---|---|
| K1 | "At the playhead" is ambiguous while the transport is playing: the clip lands seconds later than the user expects | High (feels broken) | High |
| K2 | Undo: one insert takes 5+ undo steps. Cmd+Z removes the name or the warp change, not the track | High (feels unsafe, R3) | Likely, unverified |
| K3 | The device isn't in the set the user opened, so captures go nowhere | High (silent failure, R1) | High, every new or old set |
| K4 | The clip comes in **warped** anyway: Live's "Auto-Warp Long Samples" pref. Today `lom.js` only allows `set_warping 1` | High (breaks the core ask) | Certain unless handled |
| K5 | The sample file lives outside the project. If the service moves or deletes it, the set shows "media files missing" | High (data loss, months later) | Medium |
| K6 | Focus or view theft: the new track goes to the end of the list, may get selected, and may scroll the view | Medium | Unverified |
| K7 | Track-level API quirks: the returned clip id is 0, version gates, errors on frozen or recording tracks | Medium | Known bugs, fixed in 12.2+ |
| K8 | Phone path: iCloud lag of seconds to minutes, placeholder (dataless) files, `.m4a` decode | Medium (iteration 2) | High |
| K9 | CPU or dropouts during insert: a big file decode, `.asd` analysis, LOM calls on Max's low-priority thread | Low-Med | Low for WAV under 3 min |
| K10 | Live is in Session view, or Arrangement is overridden ("Back to Arrangement" lit). The user doesn't see the clip | Medium (looks like a failure) | Medium |

## 2. Evidence

**K1 playhead.**
- The LOM defines `Song.current_song_time` only as "the playing position in the Live Set, in beats" ([Song LOM](https://docs.cycling74.com/apiref/lom/song/)).
- While playing, it keeps moving. A 2–3 s path (stop → trim → POST → long-poll → LOM) puts the clip about 1–2 bars after where the user pressed stop.
- When stopped, it is presumably the insert marker. That is unverified.
- The brief says "at the playhead". The user almost certainly means "where I was looking".

**K2 undo.**
- The Song page documents `undo()` but has no begin/end undo-step grouping ([Song LOM](https://docs.cycling74.com/apiref/lom/song/)).
- Our insert does: create track, create clip, set warping, set name, set color, plus trim markers.
- Each LOM set is likely its own undo step. That is unverified, so spike S2.

**K3 device presence.**
- Ableton's own advice is to save M4L devices used in templates to the User Library, or Live makes redundant copies ([Saving M4L devices in Templates](https://help.ableton.com/hc/en-us/articles/6195586576146-Saving-Max-for-Live-devices-in-Templates)).
- The default set is saved via File > Save Live Set as Default Set ([Default Set and Template Sets](https://help.ableton.com/hc/en-us/articles/209067189)).
- Both write into the Ableton user folders. Only the user can do this, by hand. Our hook blocks us.
- Old sets never get the device. The user must drag it in each time.

**Remote Script alternative.**
- It is global: one Preferences > Link/Tempo/MIDI > Control Surface choice, no per-set device.
- But it must be installed in `…/User Library/Remote Scripts` ([AbletonOSC README](https://github.com/ideoforms/AbletonOSC)). That is the blocked folder.
- The Python API is undocumented. We would also rewrite `lom.js` and its tests (954 lines) in Python.
- Recommendation: park it as a possible v3 upgrade. Only the user can install it. The team can't build or test it here.

**K4 warp.**
- `device/src/live/lom.js:162` has `set_warping: { args: ["clip", "one"] }`, so warp-off is not allowed today.
- Live auto-warps clips longer than a threshold when the pref is on (default on, from memory, unverified).
- So a 2-minute capture arrives warped unless we explicitly `set_warping 0` and then verify it.

**K5 file location.**
- `create_audio_clip` references the file at an absolute path ([Track LOM](https://docs.cycling74.com/apiref/lom/track/): "creates an audio clip that references the file").
- R3 forbids saving, so we can't collect the file into the project.
- The capture store becomes permanent media. Retention, cleanup and the sync-folder move must never break that path.

**K7 API.**
- Track-level `create_audio_clip(file_path, position)` exists. It errors on non-audio, frozen or recording tracks. Position must be in [0, 1576800] ([Track LOM](https://docs.cycling74.com/apiref/lom/track/)).
- The page has no "available since" note. Early 12.0 builds lacked `create_audio_clip` entirely. ClipSlot came in 12.0.5 ([forum](https://cycling74.com/forums/function-createaudioclip-class-clipslot-and-track-missing-lom)).
- `Track.create_midi_clip` arrived in 12.1.10. Its returned id was **0** for both midi and audio, confirmed by Ableton. The fix was reported in the 12.2.13 beta ([forum](https://cycling74.com/ja/forums/trackcreatemidiclip-function-doesnt-return-correct-clip-id)).
- The workaround is to diff `arrangement_clips` before and after.
- On 12.4.17 this should be fine. Still, we gate on version and verify by diffing anyway.
- Paths must be absolute ([forum](https://cycling74.com/forums/unexpected-error-message-when-calling-liveobject-createaudioclip)).
- No doc says Arrangement view must be open. API calls work on the model, not the view (unverified, spike S1).
- Today the device uses **ClipSlot** (Session) creation (`lom.js:477-483`). That is a real change, not reuse.

**K8 phone.**
- Community reports show iCloud Drive Shortcut writes taking 20 min to hours to propagate in some cases ([Obsidian forum](https://forum.obsidian.md/t/apple-shortcut-to-capture-text-by-editing-md-files-directly-not-reflected-in-mobile-vault-instantly-avaiable-on-laptop/98225)).
- A share-sheet Shortcut with Save File can stall for about 30 s ([Obsidian forum](https://forum.obsidian.md/t/ios-share-sheet-performance-bug/116634)).
- These reports are anecdotal. Mac-side arrival in a watched folder needs measuring (spike S4).
- Voice Memos are `.m4a` (AAC). Live decodes compressed files into its decoding cache on import. Convert to WAV with macOS `afconvert` before the insert, for a predictable path and no decode stall.
- Dropbox: the CloudStorage File Provider can leave files dataless until they are read. It also needs the Dropbox iOS app and an account. Prefer iCloud, which the user already has.

**K9/K10.**
- Unverified. Covered by spikes S1 and S3.

## 3. The simpler alternative I'd pick (revised after round 2)

```
Chrome ext ──POST wav (X-Drop-Id)──▶ M4L device node.script server (127.0.0.1:47823) ──exec──▶ lom.js ──▶ Live
                                         ▲  sources/folder.mjs (it.2): poll 2 s, size-stable,
                                         │  afconvert → drops/*.wav, source file → Inbox/Done only after insert
       iCloud Drive/CrateCapture/Inbox ──┘
                                         ▲
       iPhone share sheet ▶ Shortcut "Send to Live" ▶ Save File (no prompt) to that folder
```

**1. No Python service on the hot path. The device's node.script is the server** (stolen from the pragmatist).
- "Live closed" and "device not in this set" become one honest state.
- No launchd, no venv. Persist before ack: `.tmp` → rename → then the 200.
- Sweep stale `.tmp` files at startup.
- The phone is a second `source` feeding the same `ingest()`. R4 = one module plus one Shortcut.

**2. Device = Track API insert, with explicit rules:**
- `create_audio_track(-1)`, then `track.create_audio_clip(abs_wav, pos)`. Find the clip by diffing `arrangement_clips` (K7).
- Then `warping = 0` and `looping = 0`, verified by reading them back. If still warped: `WARP_STUCK`, loud (K4).
- Name it `"<source title> · HH:MM"`. No color tweaks: fewer undo steps.
- **Position (K1):** if stopped, use `current_song_time`. If playing, use the song time captured at **Record start**.
  - The extension reads it from `/v2/status` at Start.
  - If no device was reachable at Start, fall back to the playhead at insert, and say "placed at bar 41 (Live was not reachable when you started)".
- Phone memos: the playhead at arrival, but only if Live is **stopped**. If Live is playing, hold the memo as "1 from phone · Drop in".
- Arrangement recording active (`record_mode && is_playing`): wait, with the state "drops in when you stop" (stolen from robustness).
- Dedupe by `X-Drop-Id` in the device's own ledger, plus a path scan of **only the tracks we created**. Never scan the whole set (robustness's scan stalls on 200-track sets).
- One insert at a time, ≥ 250 ms apart. The auto-insert window is 10 min; older drops wait for "Drop in".
- `placed` state copy: "On track 7 · bar 33". If Live is in Session view, add "press Tab to see it" (K10).

**3. Presence (K3).**
- The extension shows a red "Drop the CrateCapture device into this set" plus a 10-second GIF.
- It never queues silently: the outbox keeps the WAV and shows "waiting for Live".
- The user docs offer "add it to your default set (File > Save Live Set as Default Set)". The user does this by hand, once.

**4. Files (K5).** Inserted WAVs go to `~/Music/crate-capture/drops/YYYY-MM/`. That is not an Ableton folder and never inside a cloud-sync folder. Never delete them automatically. The UI shows the disk size.

**5. Delete or park.**
- Park all of `service/` and the BPM/key/grid code under git tag `v1-final`.
- The leader must log that this supersedes the 2026-12-22 "grid-fit behind a flag" decision.
- Delete apply mode and the warp ops from `lom.js`.

**Relay ranking for iteration 2:** iCloud (default) > R2 (opt-in upgrade, gives a phone receipt) > Dropbox.
- **Dropbox Basic is capped at 3 logged-in devices** ([Dropbox help](https://help.dropbox.com/account/computer-limit)). Adding the phone may log another device out, and the cap is 2 GB. It has no latency gain over iCloud.
- **R2:** $0 within the free tier. But it needs a new Cloudflare account (a card may be asked; sources conflict), plus a Worker, tokens and pairing. That is a second product; build it only if spike S4 fails or the user wants phone confirmation.
- **Rejected:**
  - Remote Script: it needs a hand install into the Ableton user folders.
  - Phone → Mac LAN POST: it needs a port bound beyond loopback.

## 4. Must-have spikes (each ≤ 1 h, in a NEW EMPTY set, muted)

| ID | Question | Pass |
|---|---|---|
| S1 | On 12.4.17 from the M4L device: `Track.create_audio_clip(abs_wav, pos)` while in **Session** view, while **playing**, and with Arrangement overridden. Does it work? Is the id non-zero? Is `warping` forced on by the pref? Does `warping=0` stick? | The clip appears at `pos` exactly in all 3 states, and `warping` reads 0 |
| S2 | Undo: count Cmd+Z presses to fully remove one insert. Does the LOM merge steps? Try `Song.begin_undo_step` if present at runtime (`dir`/`info` on live.object) | Ideally 1–2 presses. If more, show "Undo: press ⌘Z ×N" or offer a device "Remove last" button that deletes only our own track |
| S3 | Focus and CPU: does the new track get selected or scrolled to? Does the app steal focus from Chrome? Any dropout with a 3-min 48 k WAV during playback at 128 buffer? | No xruns. Note the selection behaviour |
| S4 | iCloud lag: Shortcut "Save File" from iPhone (on cellular and on Wi-Fi) to `iCloud Drive/CrateCapture/Inbox`. Time until the file is fully readable on the Mac. Is it a dataless placeholder? Does `brctl download` or a plain read fix that? | p50 < 30 s, p90 < 2 min. Otherwise the copy must say "can take a minute" |
| S5 | Playhead semantics: `current_song_time` when stopped vs. the insert marker vs. the start marker. Drift between Chrome Start and the insert while playing | Rule K1 lands within 1 beat of the user's intent |

S1–S3 and S5 need the user to have Live open, or a supervised session. S4 needs the user's phone. All run in a scratch set, with no saving (R3).

## 5. Open questions for the user (max 3)

1. **Where does "at the playhead" go if Live is playing?**
   - Options: (a) where it was when you hit Start in Chrome; (b) where the playhead is when the clip arrives; (c) always at the arrangement insert marker.
   - **Rec: (a).** It matches intent and needs no grid snapping.
2. **The phone path is iCloud Drive (free, no new account), but it can take 10 s to a few minutes, and the phone gets no "landed" confirmation.** Is that OK for iteration 2?
   - **Rec: yes.** The Mac shows the toast. Revisit LAN direct-send only if the lag annoys you.
3. **The device must be in each set.** Will you add it to your default set once (File > Save Live Set as Default Set)? Old sets need a drag-in.
   - **Rec: yes**, plus a clear red "device not in this set" in Chrome. A global Remote Script avoids this, but you'd have to install it by hand. Park it for later.

## Changed after critique (round 2, from reading pragmatist + robustness; no critique of this draft received yet)
- **Adopted:**
  - The in-device Node server, replacing the Python service.
  - From robustness: `waiting_for_recording`, the 10 min auto-insert window, `looping=0`, `WARP_STUCK`, the 250 ms rate limit, and never referencing a cloud-sync path.
- **Changed:**
  - The position fallback when the device was unreachable at Start.
  - Phone memos are held while Live is playing.
  - The dedupe scan is limited to our own tracks.
- **Rejected:**
  - R2 as the default: too many pieces for R4.
  - Dropbox: the device cap and 2 GB limit.
  - Robustness's Q1(b) `start_time` while playing: the clip can land far from where the user is listening.

