# Critique: pragmatist lens (round 2)

Reviewed: `draft-robustness.md`, `draft-skeptic.md`, `spike-deps.md`, and the charter decision log, including the latest entry: contracts/ accepted; octave or relative agreement never green; metadata can lower but never alone raise to green.

## 0. Where all three drafts already agree (the leader can lock these now)

| Topic | Consensus |
|---|---|
| R9 mechanism | Durable SQLite event outbox in the service, a monotonic seq/cursor, and the device acks after apply. This replaces a device-side queue. |
| Idempotent insert | Before inserting, the device scans for an existing clip with the same `file_path`. I didn't have this and I adopt it: one pass over the tracks, and it survives every crash ordering. |
| Analysis split | Estimators (audio → raw signals) are separate from pure scoring. The CI gate runs on committed signal snapshots with no audio in git. |
| Device split | Pure JS plans the ops and is tested in CI with a fake LOM. A thin Live API file runs them. Node for Max needs zero npm deps. |
| Warping | Two warp markers computed by the service. The F2/S1 spike on `add_warp_marker` is day-one work. |
| Python deps | Python 3.12, `essentia==2.1b6.dev1389`, `uv.lock` committed, our own audio I/O (soundfile + soxr), models loaded once. |
| CI | Ubuntu only on PRs. macOS runs (10× minutes) only nightly or on tag. |
| Arming capture | Arm by clicking the action. Offscreen document reason `USER_MEDIA` only. |

## 1. What I missed (stolen; will go into my revision)

1. **Windowed S-KEY.** The skeptic measured about 5 GB peak RAM on a 3-min clip, running next to Ableton. That rules out my "S-KEY over the whole segment" plan. Use 20 s windows with a 10 s hop, and use the **window vote share** as an extra key signal.
2. **BPM by least-squares fit, not median inter-beat interval.** Measured bias of −1.2% at 92 BPM, which is inside the 2% tolerance, so a wrong answer could still pass. Also take Essentia BPM from its `ticks`; its `bpm` output is histogram-quantized (172.27 instead of 174).
3. **Downbeat sanity check.** On static harmony, Beat This! marks every beat as a downbeat (seen in both spikes). Add a check on downbeat spacing (mode in {3,4} beats with share ≥ 0.8, from the skeptic) or the robustness draft's `downbeat_ratio`. If it fails, the downbeat goes yellow and the warp anchors on the first beat.
4. **Clip file aligned to the downbeat (robustness).** The service writes `clip.wav` starting exactly at the first downbeat at or after the in-point, and keeps `region.wav` as the exact user region. Sample 0 is then beat 0, so only the end warp marker carries risk. No negative start markers. This settles my open question Q4.
5. **Anti-degenerate gate.** The CI gate also requires a minimum green fraction (both drafts), so an all-red system can't pass R1. The skeptic's **per-clip regression gate against `baseline.json`** is meaningful even at n=50; I add it next to the charter's 5% rate.
6. **Capture-health signals.** Count dropped audio quanta in the worklet (robustness) and record `playbackRate` (skeptic). Dropouts → yellow. A playback rate other than 1.0 → red for BPM and key.
7. **Stamp `analyzer_version` + thresholds version** into every result and snapshot. The gate fails if the snapshots are stale.
8. **Pre-fetch the model with sha256 at install** and cache it in CI. Otherwise the first capture hangs on an 81 MB download from a single JKU host.
9. **Library never inside iCloud; sync only copies out** (skeptic A16). My draft allowed a configurable library dir. Install will refuse a library path inside `~/Music/library`.
10. **Develop with an unfrozen `.amxd` that loads JS from the repo; freeze by hand at tag time.** Node 22.18 inside Max 9.1.5 is verified by both drafts, so freezing becomes trivial.
11. **Old events go to an Inbox (light version).** Robustness' 15-min stale rule fixes a real UX problem: open Live after a day of digging and 20 tracks land at once. I take it as one timestamp check in `plan.mjs`, not a protocol feature.
12. **My key-margin thresholds were too strict.** The spikes show correct real music at p1 = 0.27 vs p2 = 0.18 (margin 0.09); my yellow threshold of 0.15 would flag it. Use robustness' 0.03 (red) / 0.08 (yellow) as placeholders until calibration.

## 2. draft-robustness

**Right:** the invariants I1–I5 are the right acceptance framing for R9. Other good ideas: idempotent POST with sha check, the aligned clip, reason codes, `/ready` separate from `/health`, an Origin/CORS defence, and failure inserts that still land as red clips (`ANALYSIS_FAILED` → `?? BPM · ?? key !`). That last one keeps I1 and I2 true together.

**Contradicts recorded decisions (must change):**
- **Relative-key agreement can be green.** `EST_RELATIVE_ONLY` fires only when `skey_margin < 0.08`, so S-KEY "D minor" vs Essentia "F major" with margin 0.10 and no other rule firing is **green**. The charter says relative agreement is never green. Fix: `key_rel == relative` → yellow, unconditionally.
- **Metadata can raise an octave case to green.** `EST_OCTAVE_ONLY` fires only "with no meta". With meta present and in agreement, fusion picks M and nothing forces yellow. The same applies to `EST_DISAGREE_META_RESOLVED` at the key level (that one is yellow, so fine). Concrete failure: Beat This 87, Essentia 174, Samplette 174 → value 174, green. The charter says octave agreement is never green and metadata cannot alone raise to green. Fix: an octave relation between any two sources → yellow.
- **Gate threshold.** `silent_error_rate ≤ 0.02` conflicts with the recorded "≤ 5% with ≥ 30 greens". Stricter is allowed, but it then needs about 150 greens to pass honestly, which the user won't label soon. Keep the charter number plus the per-clip regression.
- **Ring buffer and hotkeys.** A 120 s buffer and separate `Alt+Shift+I`/`O` keys contradict the recorded 180 s buffer and the `Alt+Shift+S` toggle.

**Missing:** the multi-song / seek pollution of the ring buffer (skeptic A1). There's no segment boundary at all, so after "next sample" in Samplette the analysis mixes two records. This is the most likely real-world way to get a confidently wrong result.

**Overbuilt for one user on one Mac (cut or defer):**
- **Inserter lease + observer role + hello/ping/pong protocol.** Live opens one set at a time. A device placed twice in a set is handled by the `file_path` dedupe. The lease adds state and tests for a case the dedupe already covers.
- **Subprocess worker pool + releases/ dir + `current` symlink + auto-rollback on failed `/ready` + `reindex` + `replay` + `doctor` with ≥ 10 checks.** Each is reasonable, but together they make F11 a multi-sitting feature. Ship `install.sh` and `uninstall.sh` against the working copy with git-tag rollback. Add `doctor` as a follow-up after the first real failure tells us what to check.
- **JSON-Schema → TS + pydantic codegen with a drift check.** It's a third toolchain to keep alive. Hand-written pydantic and TS types validated against shared `contracts/examples` in both test suites catch the same drift with less tooling.
- **F21 chaos harness as a release gate.** Keep 3 scenarios: kill service mid-ingest, kill it before ack, service down 10 min. A fake device is a 50-line Python script.
- **22 features** where about 16 do the same job.

**Cost scenario:** the analyze-over-WS path (`202` + `analysis.result` event + `GET /analyses/{id}` poll fallback + cache) is three code paths for one button. A synchronous `POST /v1/analyze` (≤ 30 s, the device shows a spinner) is one path.

## 3. draft-skeptic

**Right:** this is the best evidence base of the three. Points E3 (RAM), E5 (BPM bias), E6 (synthetic audio doesn't test the models) and A1 (polluted buffer) each change the design, and A2/A3 are now charter decisions. The **red-by-default first slice** is R1-safe and ships the pipeline early. **Green audits** and the review loop that grows the golden set for free are the right long-term calibration answer. The global `Ctrl+Shift+digit` command, so the user can mark in/out while Ableton is in front, is a cheap, real UX win.

**Contradicts or risks recorded decisions:**
- **The extension upload queue is in memory, max 3 pending.** If Chrome restarts or the offscreen doc is closed while the service is down, captures are lost. The charter's "no data loss" is anchored at the service ack, but losing a dig because launchd was mid-restart is exactly what R9 is for. Use an IndexedDB outbox (robustness and me), with blob kept until 2xx.
- **Uploads only the analysis segment.** R2 says "plus the whole ring buffer". That's defensible (smaller upload), but it's a charter deviation the leader must log. I'd keep the whole buffer plus the timeline map and let the service choose the segment, so a better segmenter later can re-analyze old captures.
- **`ser_max` starts at 0** vs the charter's 5%. Same objection as for robustness: report it, but gate on the charter number plus the per-clip regression.

**Overbuilt or premature:**
- **"Spike before swarm" with 4 spikes.** S3 is already done (spike-deps + the skeptic's own §0). S4 (Node lifecycle) doesn't matter once the service outbox exists: whatever Node does, the cursor catches up. Only S1 (LOM) and S2 (tabCapture on samplette.io) gate anything, and both are plain wave-1 features in my plan.
- **`ytframe.content.ts` inside the YouTube embed frame** (seek/pause/rate events) means a second content script on youtube.com and more host permissions. A cheaper v1 that covers the dangerous cases:
  - Samplette track-change boundary (YouTube id change in the top frame).
  - Silence gaps (pause) → segment break in the service.
  - The skeptic's own drift metric over 8-beat windows → yellow/red on a seek's phase jump.

  A seek **within the same record** doesn't change the key, and its BPM damage is caught by drift. Defer ytframe to a follow-up unless S2 shows Samplette auto-seeks to "sample start" points (it may; S2 should check).
- **Green disabled (`enabled_levels = yellow, red`) until ≥ 50 real labels.** Honest, but every capture then fires a macOS notification for weeks, which is the alert fatigue the skeptic warns about in A6. Compromise:
  - Green stays disabled until the gate passes (R1 first).
  - The labeling tool (`crate-golden label` plus the device "Confirm/Fix") ships in **wave 2, not last**, so the provisional period is days.
  - The leader asks the user now for a labeling date.
- **Self-hosted runner for the golden gate.** It installs a persistent runner on the user's Mac (needs the user's OK) and isn't needed for the gate itself: the gate scores committed signal snapshots and `baseline.json` on ubuntu. Only snapshot regeneration needs the audio, and that's a local `make golden` that the PR diff makes reviewable.
- **Three knobs max while n < 150.** I agree with the principle. The skeptic's key green rule already has four conditions (same, margin, vote, meta), which is fine because only `margin_min` is tuned.

## 4. WebSocket vs long-poll (my Q1): updated position

Node 22.18 has a global `WebSocket`, so my "no npm dependency" argument for long-poll is gone. What's left:
- Long-poll is plain HTTP, tested with FastAPI TestClient and `node:test` + `fetch` mocks.
- It has no ping/pong, lease or reconnect state machine.
- Both sides of the protocol are about 40 lines.

WS saves at most 25 s of idle-request churn, which doesn't matter on loopback. I still recommend long-poll, but this is **low stakes**. The invariants that matter are the outbox, cursor, ack after readback and `file_path` dedupe, and all three drafts share them. If the leader picks WS, drop the lease/observer parts.

## 5. Recommended synthesis (what I'd tell the leader)

- **Shape:** my feature list and contracts (17 features, wave plan), with robustness' aligned clip, reason codes, failure-as-red-clip and IndexedDB outbox, plus the skeptic's measured analysis fixes (windowed S-KEY, LS-fit BPM, Essentia ticks, downbeat sanity, capture health, playback rate) and segment selection from the timeline (track change + silence, ytframe deferred).
- **Confidence:** the skeptic's form (explicit green conjunction, everything else yellow, explicit red conditions). It makes "never green" decisions auditable in one line each, plus robustness' reason codes for display. Placeholders: margin 0.03/0.08, `conf_min` 1.5, drift 0.02/0.05.
- **Gate:** charter's ≤ 5% with ≥ 30 greens, per-clip regression vs baseline, green floor 0.3, version stamp check. Runs on ubuntu from snapshots.
- **Rollout:** red-by-default slice first; green enabled when the gate passes on real labels; labeling tool in wave 2.
- **Ops:** `install.sh`/`uninstall.sh` + launchd + git-tag rollback now; releases-dir symlink swap and `doctor` as follow-ups.
