# F14 review (R1): device UI, PR #104, branch team/f14-device-ui

Reviewer: peer developer. Date 2026-12-21. Head reviewed: 54737a4.

## Verdict: **APPROVE** (no blocking findings; fix S1 and S2 before merge if cheap, else log them as follow-ups)

## Tests run
- `cd device && node --test $(find test -name '*.test.mjs' | sort)`: 271 pass, 0 fail. bench.md says 273; small drift, probably counted before the main merge.
- `node --test` from the repo root: 279 pass, 25 fail. All 25 failures are `extension/tests/unit/*.test.ts`, because plain node cannot load .ts files. F14 does not touch the extension, so these failures are not F14's.
- `python3 device/tools/f14_patcher.py check`: OK (108 boxes, 117 lines).

## R1 checklist
| Check | Result | Where |
|---|---|---|
| Doubt always visible; no green or clean name for a non-green result | PASS. `checkResultForApply` refuses when the colour does not match the level, when a non-green name lacks `?`/`!`, when a green name has a flag, and when a level is missing on any dimension. An override can only lower a green to yellow and adds `?`. `levelWords` never says plain "green" unless calibrating === false. 🟢 appears only in the legend. | device/src/node/ui.mjs:305-337, 376-379, 228-233 |
| A bare Apply posts no label; only a changed value posts `source=apply` | PASS. Covered by tests T62 and A3. Duplicate labels are possible on repeat: see S1. | ui.mjs:395, 829, 864-889; device/test/ui/ui_panel.test.mjs:301-325 |
| Orphan tracks renamed and coloured, never deleted | PASS. `flag_orphan_track` renames the track to `? capture failed` and sets RED_RGB. There is no delete op anywhere. Covered by test T72. | device/src/live/lom.js:467-488; device/test/ui/lom_apply.test.mjs:120-158 |
| lom.js whitelist not widened | PASS. The only addition is one op, `flag_orphan_track`, gated by `cleanupOnly`, and cleanup mode takes exactly one op. Apply mode now *requires* `expect {clip_id, file_path}` and fails with SELECTION_CHANGED, which tightens it. The track-colour guard already existed (markFailed). | lom.js:165, 175-181, 192, 628-635 |
| Insert disabled for observers, with the reason shown | PASS. The Insert, Insert all and Retry buttons are off. The status line says "observer: another Live set holds the inserter lease" or "waiting for lease (N s)". The Inbox shows a note, and `insertBlocked()` refuses on the code path as well. | ui.mjs:451-454, 484-491, 651-655 |
| Lease release in brain.stop() wired; a failure is logged, never thrown | PASS. The release runs after the poll is aborted, only in inserter mode, and a failure logs WARN. `releaseLeaseNow` is fire-and-forget from the crash handler. SIGTERM and SIGINT call `brain.stop()`. | device/src/node/main.mjs:539-553, 600, 618-622; device/test/ui/lease_release.test.mjs |
| Patcher writes only inside the repo | PASS. It writes only `device/build/*` (git-ignored), `device/CrateCapture.amxd`, `device/lom.js` and `device/observe.js` (`install`). There is no HOME, Library or Ableton path. The bake-in of the absolute path is covered in S3. | device/tools/f14_patcher.py:28-37, 207-224; device/tools/m1_insert.py:33-36 |

## Green colour: which value is canonical
**0x3DC300 (4047616) is canonical.** Every authority agrees on it:
- docs/contract.md:49: green `0x3DC300` (4047616)
- .team/design/implementation.md:257
- service/src/crate_capture/scoring/score.py:30 `COLORS = {"green": 0x3DC300, ...}`, which is the value the service actually emits (:258)
- device/src/node/plan.mjs:7 `LEVEL_RGB.green = 0x3dc300` (F8 insert check)
- docs/live-api-notes.md:42 (F2, measured in Live 12.4.16): green 0x3DC300 maps to color_index 19

`0x3AD13A` (3854650) is the **S2 spike colour** (docs/live-api-notes.md:41, which maps it to index 61 and calls it "not the spec colours"). Commit 84b4702 copied it into `contracts/examples/valid/result.green-all.json:59` by mistake.

Impact: real service greens carry 0x3DC300, so real green Apply and insert calls do **not** refuse. Only the example is wrong. F14 is right to refuse it, and its test T08 (device/test/ui/ui_pure.test.mjs:251-262) adapts: it expects success once the example is fixed.

**Fix (the contracts owner, not F14):** change `result.green-all.json:59` to `"color_rgb": 4047616`. Also add a contract test asserting `display.color_rgb == COLORS[level]` for every `contracts/examples/valid/result.*.json` and `event.*.json`, so a wrong colour cannot be committed as "valid" again. No F14 change is needed. Then drop the `(3854650)` comment at ui_pure.test.mjs:256.

## Blocking
None.

I checked one suspect and it is fine. ui.mjs:574 drops `needs_review` items whose level is not red or yellow, but the service applies the same filter (`service/src/crate_capture/api/captures.py:286`, `api/health.py:139`), so device counts match /status. Not a finding.

## Should fix
- **S1: re-Apply posts duplicate gold labels.** ui.mjs:881 clears `a.labelId` after a successful post, and `labelled: !!ov` (ui.mjs:395) stays true. Scenario: the user picks x2, presses Apply (label 1 posted), then presses Apply again. The second Apply is idempotent in Live (T59), but `postApplyLabel` posts label 2 with a fresh `review_id`. That is two gold labels for one decision, which inflates the ~100-label gate. Fix: remember `{result request_id, override}` once posted and skip the post when they are unchanged. Keep the id only for retries after a failure. Add a test: two Applies with the same override give one `/reviews` POST.
- **S2: the device lease TTL changed before the service side exists.** main.mjs:34-35 sets `holderSilenceS: 20` and `observerCheckMs: 5000`. client.mjs:74 posts `/lease/release`. Neither `/lease/release` nor `inserter.ttl_s` exists on main: the service still has `lease_timeout_s = 60` (service/src/crate_capture/config.py:37). Two scenarios:
  - Between 20 and 60 s of holder silence, an observer tries to take over every 5 s. The service answers `observer`, so the status flickers and `/status` is polled 12x more often.
  - Every clean shutdown logs a WARN with a 404.

  This is harmless to R1, but ruling A1 says F6b lands first. Fix: either merge F6b (service) before this PR, or keep `holderSilenceS: 60` until `/status` reports `ttl_s` (the code already prefers `ttl_s`). ui.mjs:32 `leaseTtlS: 60` already disagrees with main.mjs's 20. Pick one default.
- **S3: the patcher bakes an absolute repo path into the device.** f14_patcher.py:76 and :85 produce `node.script /abs/path/device/src/node/main.mjs`. Scenarios:
  - A build from a worktree (like this review's) points at a folder that is later removed, and the device boots with no Node.
  - The F15 installer copies the .amxd to `~/Library/Application Support/crate-capture/device/` (F15 A2), and it still points at the dev checkout.

  The docstring already lists this as an open Live fact. Before F15, either copy `src/node` next to the .amxd and use a relative name (as lom.js does), or let F15 rewrite the path at install. Log it as an F15 interface item.
- **S4: the label and the clip can disagree on BPM.** planApply bases the x2 or /2 name on `bpm.warp_bpm ?? bpm.value` (ui.mjs:367), but `postApplyLabel` uses `bpm.value` (ui.mjs:871). When they differ (meta-locked warp_bpm), the clip says one tempo and the gold label records another. Use the same base in both places, and test it with a result where `warp_bpm != value`.

## Nits
- N1: when the user picks the key the service already gave, `override.key` is set. A green is then demoted to yellow with `?` (ui.mjs:376), and the code posts `key_verdict: correct, source: apply`. This is R1-safe, but surprising. Treat "picked the same key" as no override, or as an explicit confirm that keeps green.
- N2: `flag_orphan_track` matches by name only (lom.js:467-480). A user's own empty track that has the same name as a failed capture's track could be renamed. The rename is non-destructive. Mention it in the banner text ("if this was your track, rename it back").
- N3: the Retry button on the Needs review tab is off for observers, but the per-button note only shows on the Inbox tab (ui.mjs:491). The status line does give the reason, so A8 is met. Showing the note on both tabs would be clearer.
- N4: bench.md reports 273 tests; this run gives 271. Re-run the bench after the main merge.

## Author response
- S1 fixed: labels keyed by (clip_id, dimension, value), sent once; retry keeps the review_id. Tests "S1 ..." x2. F17 service dedupe noted (plan choice 6).
- S2 fixed: no 20 s; TTL from poll `ttl_s`, then `/status ttl_s`, then 60 s (brain and panel agree). `redelivery: true` runs `flag_orphan_track` before inserting. Tests: lease_release.test.mjs S2 x3, redelivery.test.mjs x3.
- S3 fixed: `node.script node_main.mjs` (shim in device/); patcher check refuses an absolute path. F15 item logged (plan choice 9).
- S4 fixed: one base (`overrideBase`) for name and label. Test "S4".
- N1 fixed (same key = no override), N2 fixed (banner says "rename it back"), N4 fixed (281). N3 left: the status line already gives the reason.
- Green colour: result.green-all.json is now 4047616; contract tests in device T08 and service test_levels.
