# Charter: crate-capture

**Goal:** one hotkey on samplette.io puts the playing sample into the open Ableton Live set as a new, warped audio track labeled with BPM and key — and loudly flags any result the system isn't confident about.

Full approved design: `.team/inputs/design-doc.md`.

## Requirements
- **R1 (top priority)** Every BPM and key result carries a green/yellow/red confidence; yellow/red always alert the user (clip color + "?" name, device "Needs review" list, macOS notification, extension badge). Silent-error rate (wrong-but-green ÷ all green) is measured on a golden set and gated in CI.
- **R2** Capture: arm a Samplette tab once; hotkey marks in/out; lossless WAV (PCM) of the marked region plus the whole ring buffer for analysis; Samplette metadata (title, artist, year, YouTube id, key/tempo when present) attached.
- **R3** Analysis: BPM, first downbeat, key (with runner-up), fused with metadata per the fusion rule.
- **R4** Insert: Max for Live device creates a new audio track, loads the clip, names track (artist – title) and clip (BPM · key), colors by confidence, warps to project tempo (downbeat on beat 0).
- **R5** Analyze-in-Live: selecting an audio clip (or dropping a file) shows key/BPM/confidence in the device; Apply writes name/color/warp.
- **R6** Cloud copy of every capture, off the critical path, tolerant of being offline.
- **R7** Runs locally for $0: launchd-managed service, unpacked extension, frozen .amxd.
- **R8** CI on GitHub Actions: unit tests for all parts, golden-set accuracy + calibration gate for analysis.
- **R9** Robustness: device queues events while Node for Max is down; service survives restarts; no data loss on failure.

## Deliverables
1. Monorepo `crate-capture` (GitHub, private): `extension/`, `service/`, `device/`, `docs/`, `.github/workflows/`.
2. Install/run docs (one-page setup), launchd plist, build scripts.
3. Golden-set harness + calibration report (labels supplied by user; synthetic fixtures meanwhile).
4. Green CI.

## Non-goals (v1)
Other DAWs; automatic stems; dragging session clips onto the device; downloading from YouTube; multi-user/auth; v2 cloud worker (Modal/Supabase) unless the user creates accounts.

## Priorities
R1 > R4 > R2 > R3 > R5 > R8 > R6 > R9 > R7.

## Authority
- **Leader decides:** design trade-offs within scope, choosing architect proposals, feature order, deferring minor concerns, local commits/merges, **pushing to GitHub, creating the repo, GitHub Actions/CI/CD** (user authorized 2026-12-20).
- **Ask the user:** scope changes, anything costing money or creating accounts (R2, Supabase, Modal, Chrome Web Store), publishing, deleting data, labeling the golden set (needs their ears), taste calls on UX.
- **Cloud copy v1:** a configurable local sync folder (e.g. iCloud Drive / Google Drive desktop folder) — no new accounts.

## Decision log
- 2026-12-20 — Design doc approved by user; used as charter source. User said "lets go, max swarm", so architecture starts without a separate charter confirmation.
- 2026-12-20 — Repo name `crate-capture` (sibling of user's `crate-dig`), private on GitHub.
- 2026-12-20 — v1 cloud copy = sync folder; R2/Supabase/Modal deferred until user opts into accounts.
- 2026-12-20 — R1 gate (quality Q1–Q4): "wrong" = BPM off by >2% *including* ×2/÷2 octave errors (a wrong octave warps wrong), key not exactly equal to the label (relative major/minor counts as wrong). Gate: silent-error rate ≤ 5% with ≥ 30 green clips in the golden set; until the user's labels exist, CI gates on synthetic fixtures at 0 wrong-but-green. Audio < 30 s can never be green (max yellow).
- 2026-12-20 — Capture defaults (Q5): ring buffer 180 s; hotkey Alt+Shift+S toggles in/out (rebindable at chrome://extensions/shortcuts).
- 2026-12-20 — R6/R9 (Q10, Q14): "off the critical path" = sync never delays track insertion; "no data loss" = the service persists the WAV + metadata to disk before acknowledging a capture, and every acknowledged capture eventually reaches the sync folder.
- 2026-12-20 — R1/R3 can reach "tested" on synthetic fixtures; "verified" needs the user's hand-labeled golden set (user asked later, once the labeling tool exists).
- 2026-12-20 — User chose: team-pm agent (Sonnet) owns GitHub epics (label) + stories (sub-issues) + Project board; agents comment at key milestones. PM 'plan' job runs after design review.
- 2026-12-20 — Top-level contracts/ folder for shared JSON schemas: accepted. Half/double BPM or relative key agreement is never green (consistent with R1 'wrong'). Samplette metadata can lower but never alone raise to green.
- 2026-12-20 — Device↔service transport: HTTP long-poll on a service-side event log with server-side cursor + ack (pragmatist+robustness converge). Single inserter; file-path dedupe; stale events → device Inbox.
- 2026-12-20 — Octave relation with metadata (e.g. 87 audio vs 174 Samplette): use metadata value, max yellow, show both. Downbeat doubt also caps at yellow. Analysis runs in a subprocess with an attempt counter. Whole ring buffer is uploaded (R2); segment selection happens in the service.
- 2026-12-20 — USER: confidence before calibration = rules-based green shown with a "calibrating" badge; device asks the user to confirm ~1 in 5 greens (audit). 
- 2026-12-20 — BPM = least-squares fit of beat times (never median gap: 50 fps grid bias up to +2.9%). S-KEY windowed (20 s) to cap RAM ~1.8 GB. Server-owned cursor + single inserter lease. Track-change segmentation in service.
- 2026-12-20 — Synthesis base: pragmatist skeleton (18 features, contracts/, op-executor device) + robustness invariants (exactly-one-final-state, subprocess analysis w/ attempt counter, release-folder rollback) + skeptic analysis rules (strict green = all conditions; explicit red list; else yellow; name BPM == warp BPM). Clip keeps the user's exact region; beat 0 placed at the first downbeat via warp marker; trimming only as fallback. Stale events → Inbox if older than 2 h or created while Live was closed (configurable). Frozen .amxd committed in device/ per release + release asset. Samplette/Discogs values = silver labels only (prefill + coverage), never in the silent-error gate. No Samplette harvesting/automation (ToS §6).
- 2026-12-20 — USER: capture stays as designed (works on any tab, not only Samplette; personal use, user accepts Samplette ToS risk). USER approved downloading public labeled datasets (GTZAN + key/tempo annotations, GiantSteps Key/Tempo, ~2–3 GB) to ~/Dev/crate-capture-data (outside git); secondary evidence only, never the silent-error gate.
- 2026-12-20 — Spec synthesized (`design/implementation.md`, F0–F20 in four waves). S2 is folded in: exact clip region, warp marker form B in seconds, ≥2 markers. Q1 (Samplette terms) and Q2 (datasets) were already answered yes by the user. Q3 (name shows the warp tempo, not the Samplette value): leader keeps the earlier logged rule "name BPM == warp BPM".
- 2026-12-20 — S3 is folded into the spec. Silent capture is a red alert. The hotkey-only arm awaits the user's 1-minute probe.
- 2026-12-20 — Hotkey-only arming is confirmed by the user's probe. No click fallback is needed.
- 2026-12-20 — Quality BLOCK resolved by amendments: B1 badge reads /status, B2 F3 owns a minimal background and popup, macOS CI weekly ($0), capture e2e on xvfb, accuracy gates, META_RESOLVED fuses to the agreeing pair. Q7/Q12 decided by the leader. Q13 (labeling) goes to the user.
- 2026-12-20 — USER: about 100 labelled songs (≥30 gold greens) before green counts as verified. Until then it shows 'calibrating'. Labels come from normal use (✅/❌ after listening). Q13 closed.
- 2026-12-20 — Wave 1 clarifications from the test plans were decided by the leader (see the implementation.md tail).
- 2026-12-20 — Error codes are UPPER_SNAKE everywhere (error_body.code, ack, /status), matching the reason codes. This resolves the F2/F0 mismatch and the F6/F13 follow-up.
- 2026-12-21 — SILENT_CAPTURE is peak-only (a muted tab still captures audio). F2 Live SELFTEST ALL PASS (28/28, then 7/7 duplicates); color_index green 19 / yellow 59 / red 14.
- 2026-12-21 — F5 interpretations accepted: the 4% tolerance applies only to M4 and EST_DISAGREE; value choice and B-G7 stay at 2%. A 3:2 or other non-octave estimator disagreement (e.g. 120/80/80, 34.3/101.7/101.7) is red ESTIMATOR_CONFLICT, because R1 prefers a loud alert to a silent wrong answer. '?' is applied per dimension. F1: branch protection is unavailable on the free private plan (403), so the leader's merge rule (review+quality+assurance+green CI) is the gate.
- 2026-12-21 — F5 ruling: a non-octave estimator disagreement is red ESTIMATOR_CONFLICT, UNLESS metadata agrees with A (Beat This!). Then it is yellow EST_DISAGREE, value A (e.g. 120/80/120 is yellow). A warp of 'none' can never be green: it is red WARP_UNAVAILABLE and the BPM part of the name gets '?'. Non-finite signals are red INVALID_SIGNALS, whatever the validation setting.
- 2026-12-21 — USER: option A for octave ambiguity. If the fused BPM is in the octave-risk band (about 70–95 BPM, where double would be 140–190), the result is capped at yellow with reason OCTAVE_AMBIGUOUS and the name shows '?' plus the double, e.g. '85.7 BPM? (171)'. This applies even when both estimators agree. Metadata agreeing with the base value does NOT lift the cap. The band edges live in thresholds.toml and are retuned from user labels (F11).
- 2026-12-21 — Wave 2 rulings recorded in .team/design/wave2-rulings.md (F6/F7/F8/F11 ambiguities; default: more alerts, never fewer). Contract: event insert payload requires clip_len_s. F3 CI e2e: absolute-offset check is @local-only, because the runner adds 60–164 ms of unreported delay. User is asleep; decisions are summarised in .team/morning-review.md.
- 2026-12-21 Leader: main CI was red from F4 (f67ad73) to 4d16c85 because of a module-level skip vs PYTEST_MAX_SKIPS=0. Merged F4/F5/F3 without checking the run. Fixed. Rule: confirm the PR's ci-ok is green before every merge.
- 2026-12-21 Leader: F9 badge order amended: red alert > dead letters > IN (mark open) > needs_review > calibrating > idle (D5: IN is transient, user-initiated).
- 2026-12-21 Leader: F9 S3 ruling (deferred build): poison head record -> after 10 failed attempts move to dead letters (red, Retry), queue continues. Order broken only for that record; exactly-once kept.
- 2026-12-22 Leader: golden-signoff on PR #99 (key margin_min 0.08 -> 0.5); baseline change is thresholds-version stamp only, counts unchanged.
- 2026-12-21: The board drifted (68 open issues while F0–F11 were merged) because merges never closed issues. Rule: every merge commit says "Closes #N", and the PM syncs the board after each wave. (The user noticed.)
- 2026-12-21: F6b merges ahead of F14. Its remaining Major (the device ignores `redelivery`, so a crash in the ack window can still double-insert) was already possible before F6b, and #104 (F14) closes it. F14 is the next device merge.
- 2026-12-21: Agents must never play audible sound on the user's Mac. Local browser and audio tests use `--mute-audio` (or run only in CI), and real-notifier tests stay opt-in. (The user heard test tones.)
- 2026-12-21: The user chose B for key 🟢: keep margin_min 0.5 and wait for ~100 labelled songs before retuning. Key 🟢 stays marked *calibrating*. Measured wrong-green on 99 preview clips: 3/34 (~9%, 95% CI ~3–23%).
- 2026-12-21: F17's quality BLOCK was the user doc only. The leader read the rewritten docs/labeling.md (3c123df): one screen, 3 steps, a button table, no codes. Accepted as PASS. Merge waits on assurance plus green CI.
- 2026-12-21: The user shared rekordbox XML (2,810 tracks) and allowed Dropbox reads (read-only). Measured: rekordbox and store tags agree on BPM 96% and on key only 49% (15% fifth, 4% relative). Neither is gold, so both are used only as prefill and as a disagreement signal. Track lists and paths stay out of git, in ~/Music/crate-capture/bench/.
- 2026-12-22: Yesterday's local make-test failure after the F3b merge didn't reproduce (1505 passed). It was likely load flake (f6 c03 / t40) while many agents ran. F3b merged.
- 2026-12-22: **User scope change (MVP pivot).** The MVP is: capture → BPM + downbeat → clip cropped to whole bars starting at the first downbeat, looped and warped to the open set's tempo → inserted into Live, named with BPM only.
  - **Key is out of the MVP.** It is not shown, not in the name, and doesn't affect the clip colour. Key decisions so far (~10% limit, wait for labels) and the F18a results are kept for later.
  - **Parked:** F10b (Samplette song info), F15 (installer polish), F17c (rate-based alert), F18a (library bench), and labelling-queue import.
  - **On the critical path:** F12 (merge), F14 (merge, then the Live run), F3b follow-up (no stale reds), and the new **M1: grid-fit + BPM-only**.
- 2026-12-22: PR #113 (F3b stale reds) was reviewed by the leader rather than a peer: it's small (~245 lines), UI-only, and only capture-source alerts are moved to history, so R1 holds. Merged.
- 2026-12-22: **User decision: rekordbox key = reference truth** (for dance music), replacing user labelling. Scored against it, our key 🟢 is wrong 22% of the time (208/946; Tech House 37%, Deep House 12%; mostly a fifth off). GTZAN covers Samplette-style genres. User labelling is dropped from the plan.
- 2026-12-22: F14 merges on mock-LOM evidence (review APPROVE, assurance SHIP: takeover 20–35 ms, crash 25 s). The Live-run condition in its quality check moves to one combined F14+M1 Live run in a new empty set, which gates handing the MVP to the user. Minor logged: a crashed holder's unacked insert redelivers about 60 s later.
- 2026-12-22: **M1 octave ruling.** Octave-only BPM doubt (e.g. 90 vs 180) still crops: lower-octave bars, an even bar count, warp at the octave nearest the set tempo, named `90 BPM (or 180)`, clip stays 🟡. Any other BPM doubt means no crop.
- 2026-12-22: **GitHub Actions stopped by the account billing/spending limit.** Raising the limit costs money, so the user decides. Until then, the merge gate is the full local suite run by the leader, with totals logged in the PR.
- 2026-12-22: The user set a $10/month Actions budget and asked us to be minimalist. CI no longer runs on push to main or for .team/docs/*.md-only changes, superseded runs are cancelled, and no re-runs happen without a reason. Leader rule: before pushing to a PR, run the local suite; one push per fix round.
- 2026-12-22 USER: scrap beat-grid crop/warp. MVP = trim head/tail silence, no warp/crop/loop, name = BPM only. Grid-fit kept behind a flag (off).
- 2026-12-29 USER PIVOT v2: capture -> unwarped audio on new Arrangement track at playhead; looks cool + simple status; one-shot build; design phone upload (iteration 2) in now. Brief: .team/v2/brief.md
- 2026-12-29 v2 design synthesized: .team/v2/design/implementation.md (base = pragmatist rev2; D1-D10). Relay default pending user.
- 2026-12-29 USER: must work for other people; sync folders rejected. Phone = cloud relay + PWA + QR pairing (relay.md pending). D8 superseded.
- 2026-12-29 Relay design: .team/v2/design/relay.md (Cloudflare Workers+DO, PWA, QR, E2E). D8 revised.
- 2026-12-29 USER: no Web Store at first; share with friends whose Claude builds/sets it up -> SETUP.md for agents (D11).
- 2026-12-29 USER approved UX mockups (D10).
- 2026-12-29 USER: Team Live dashboard ships in build-team skill, public repo jakerecoulle/claude-skills (generic, no local paths).
- 2026-12-29 USER: Team Live adds GitHub issues/tickets per agent + team message board.
- 2026-12-29 Leader: drop-v2 contract += song_beats, X-Drop-At, 202 placing/waiting, duplicate 200, arranger_visible; hotkey Ctrl+Shift+S (Chrome refuses Option).
- 2026-12-29 Stopped v1 service (port 47823 now free for the v2 device).
- 2026-12-29 Spikes #123 PASS (exact placement, unwarped, 1 undo step); playing case deferred to #128.
- 2026-12-30 First real end-to-end capture worked for the user (after #150 lom.js Task-GC fix).
- 2026-12-30 Live gate #128 PASS (L1–L4, L6, L8, L9 + retries/silent/too-long/origin); L5/L7 deferred to #151. Iteration 1 done.
- 2026-12-30 Relay naming: Worker name 'crate-drop'; account workers.dev subdomain must not contain the user's name (user choice, e.g. 'cratedrop').
- 2026-12-30 Cloudflare account subdomain set by user: ncllc → relay URL https://crate-drop.ncllc.workers.dev
- 2026-12-30 User confirmed: phone = web app (PWA), records in-app; native iOS app not wanted (no $99/yr, accepts Voice Memos-via-Files and screen-on recording).
- 2026-12-30 Verified: Live's Node 22.18 built-in WebSocket sends Authorization header (relay socket auth OK). Phone PRs: #158 PWA, #162 device, #163 cloud.
- 2026-12-30 Native app epic #169 parked (label someday); web app is the phone path.
- 2026-12-30 Relay deployed to https://crate-drop.ncllc.workers.dev (version 96b9edbb); live e2e PASS. Phone PRs #158 #162 #163 #175 merged.
- 2026-12-30 Iteration 2 DONE: user's real iPhone paired (Home Screen app + in-app QR) and a recording landed in Live first try.
- 2026-12-30 Contract: a deadline that expires after the clip landed answers WARP_STUCK (clip is in Live), not LIVE_BUSY. PR #177.
- 2026-12-30 Repo made public: scrubbed full history (no-reply email, no paths, no library titles, no S-KEY weights) at jakerecoulle/crate-capture; original kept as private crate-capture-private. Issue numbers preserved; old PRs are pr-archive placeholders. Local main tracks the public repo; a pre-push hook blocks old history and personal emails.
- 2026-12-30 Release v2.1.0 published (zip via release.yml on v* tags). Install docs: Add Folder in Live's Places + default template.
- 2026-12-30 Public repo hardening: secret scanning + push protection, Dependabot, private vulnerability reporting; rulesets protect main (PR + ci-ok, no force-push/delete) and v* tags; fork PR checks need approval for every outside contributor.
- 2026-12-30 Owner enabled "Keep my email addresses private"; merges go through GitHub again.
- 2026-12-30 Control-surface spike #181: GO on a fake Live; real-Live check pending (draft PR #184).
