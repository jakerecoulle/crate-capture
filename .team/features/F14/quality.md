# F14 quality done-check (PR #104, head e013b0f)

Date 2026-12-21. I re-ran the checks myself, not from summaries.
- `cd device && node --test $(find test -name '*.test.mjs' | sort)`: 281 pass, 0 fail.
- `python3 device/tools/f14_patcher.py check`: OK (108 boxes, 117 lines).
- `gh pr checks 104`: ci-ok, contracts, device, extension, service, golden, changes all pass. capture-e2e and plist-lint are skipped (path filter).

## Verdict: PASS, conditional on the Live run below

Everything that Node and FakeLom can prove is proven. The .amxd was not rebuilt (plan.md), so nothing about the panel itself, observe.js callbacks, live.drop or the real LOM has run in Live. R5 and the R1 device list stay "tested", not "verified", until the Live checklist is signed in `device/SELFTEST.md` rows 15-20.

## Definition of done
| Item | Result |
|---|---|
| Acceptance criteria met | Yes for all Node-testable ones; Live-only ones are in the checklist |
| Unit tests pass | 281/281 |
| Bench recorded | bench.md (event-loop lag max 6.2 ms; Insert all of 20 in 31 ms; 300-marker Apply 104 ms; no heap growth) |
| Peer review approved | review.md APPROVE; S1, S2, S3, S4 and N1, N2, N4 fixed (re-checked below); N3 left on purpose |
| Assurance test plan | test-plan.md T01-T100 is covered by the tests (ui_pure, ui_panel, lom_apply, observe, patcher, lease_release, redelivery); the L rows (T80-T92) are Live-only |
| Docs | f14_fixture_set.md and SELFTEST rows 15-20 added. README/setup text is F15's |
| No open blocker/major | None. Follow-ups logged (below) |

## Acceptance criteria -> proof (implementation.md F14 row and §5 Panel)
| Criterion | Proof | Live-only |
|---|---|---|
| Needs review list from `/captures?needs_review=true`, on boot and `review.changed` | T20, T25 (ui_panel) | |
| Reasons + Confirm / x2 / /2 / candidate / typed value post `/reviews` | T03, T04, T21-T23 (ui_pure) | |
| Items leave only on service confirmation; failed POST keeps item | T01, T02, T05 | |
| Audit list, `source=audit`, wrong-green banner | T06, T07, T42 | L22 (real buttons) |
| Inbox: Insert (redeliver force), Insert all, Dismiss | T30-T37 | L23 |
| Calibrating badge | T12, T40, T41 | |
| Select audio clip -> `/analyze` -> key, BPM, level | T50-T56 (FakeLom selection events) | L15, L17: real selection and the 4-min file within 60 s |
| MIDI / empty -> "cannot analyze"; unsaved -> `UNSAVED_CLIP` (A7) | T52, T53 | L19 |
| Drop; first audio file only, never queued (A7) | T57 | L18: the real `live.drop` path format |
| Apply runs no `create_*`, no delete | T16, T58 (FakeLom state diff) | L26 |
| Apply idempotent; confirm on > 2 markers | T59, T17, T61 | L16, L20 (Cmd-Z) |
| Orphan track renamed `? capture failed`, red, never deleted (A4) | T72, lom_apply flag_orphan_track | L25 (hard to force) |
| Lease: release in stop(), TTL from the response, waiting state | lease_release x7 | L29 (needs F6b) |
| Redelivery orphan check | redelivery x3 | |
| Node supervisor restart (F8 A16) | observe.test (fake clock) | L24 |
| Legend (i) | ui_pure legend, ui_panel legend toggle; text shared in contracts/ui/legend.v1.json | L28 |
| Apply label dedupe | ui_panel "S1" x2 (one post per clip, dimension, value; retry keeps review_id) | |

Every criterion has a test. No criterion is untestable.

## Specific checks
- **Doubt always visible (R1): PASS.** `checkResultForApply` refuses an Apply when the colour does not match the level, when a non-green name lacks `?`/`!`, when a green name carries a flag, or when a level is missing (T08, T09, over every `contracts/examples/valid/result.*.json`). A user override can only lower green to yellow (a `?` is added). A failed health call keeps "calibrating" as unknown, never "calibrated" (T12). Service down shows counts as `?`, not 0 (T13). A failed review POST keeps the item (T01). Unknown reason codes are shown raw (T21). The 🟢 appears only in the legend.
- **A bare Apply is never gold: PASS.** T62 asserts zero `/v1/reviews` posts on a plain Apply. Only a user-changed value posts `source=apply` (A3 test). Picking the key the service already gave is not an override (N1 fix). The label base equals the clip-name base (S4 fix).
- **No track is ever deleted: PASS.** The only new op is `flag_orphan_track` (rename + red), allowed in `cleanup` mode with exactly one op. No delete op exists in lom.js. In ui.mjs the `.delete` calls are Map/Set bookkeeping. Apply requires `expect {clip_id, file_path}` and refuses with `SELECTION_CHANGED`. T16 shows track count unchanged. The Live proof is L25/L26.
- **Green colour:** the example now holds 0x3DC300 and a contract test checks colour against level for every example (review fix). Verified.
- **Patcher** writes only inside the repo (`device/build`, `device/`), no `"project"` block, no absolute path (`node.script node_main.mjs`).

## Leader additions
| Addition | Result |
|---|---|
| (i) colour legend | PASS in Node. Five entries from the shared `contracts/ui/legend.v1.json`. Text matches the alert rules (red: banner plus sound if enabled; the default is no sound, per F13 A4). Live: L28 |
| Lease release in stop() | PASS. Releases after the poll is aborted, inserter mode only; a failure logs WARN and never throws; crash handler fire-and-forget |
| TTL read from the lease response | PASS in code and tests (poll `ttl_s`, then `/status inserter.ttl_s`, then a 60 s fallback). **Not exercisable against the real service:** `/lease/release` and `ttl_s` do not exist in `service/src` on this branch (F6b has not landed). Until it does, a clean stop logs a 404 WARN and the TTL stays 60 s. Harmless to R1 (inserts wait in the Inbox, nothing is lost). |
| Redelivery orphan check | PASS. A `redelivery:true` insert flags a leftover empty track first (rename + red, not delete); a finished clip is found by path and not inserted twice |
| Apply label dedupe | PASS on the device. Memory is lost on a Node restart, so the service also needs to dedupe (follow-up F17) |

## Live-run checklist for the leader
All in a **new, unsaved** set; recipe in `device/tools/f14_fixture_set.md`; record in SELFTEST rows 15-20. Build first: `python3 device/tools/f14_patcher.py install`, then load the device.
1. **Load (L14a-c):** `panel f14-1 attached`; node.script finds `node_main.mjs` beside the .amxd; the right outlet sends `running 1`. If any fails, stop.
2. **L15/L16 Apply:** select the fixture clip, result in 60 s, Apply readback PASS, 2 markers, clip name equals the result name; Apply again, no drift.
3. **L17 4-minute file** result within 60 s. Also check the "region ... s" line (start/end marker units, seconds vs beats).
4. **L18 Drop:** `live.drop` path form works; the set is unchanged; 3 files gives "first audio file of 3".
5. **L19 MIDI** says "cannot analyze"; an unsaved clip shows red `UNSAVED_CLIP`.
6. **L20 more than 2 markers:** prompt; No or a 30 s wait changes nothing; Yes replaces; Cmd-Z restores.
7. **L21-L23:** yellow and red in Needs review (red first); Audit answer posts `source=audit`; x2 on a green gives the red banner; Inbox Insert / Insert all / Dismiss.
8. **L24 Node killed:** restart within about 10 s; a capture made meanwhile arrives once; 6 kills in 5 min gives "click to restart".
9. **L28 legend:** the (i) button shows the five lines and hides them again.
10. **L26/L27:** no other track, tempo or transport change, set never saved; `find -newer` on the Ableton folders is empty.
11. **L29 lease** only after F6b merges. **L25 orphan** only if a timeout happens.
12. **Known gap to look at:** button enable states are printed, not wired to the textbuttons. Node refuses disabled actions, but check that a disabled Insert looks inert, or accept it as a follow-up.

## Follow-ups (logged in `.team/followups.md`)
F6b service endpoint and `ttl_s`; F15 must install `node_main.mjs` + `src/node/` beside the .amxd; F17 server-side dedupe of `source=apply`; wire button enable states; observer note on the Needs review tab (N3); the Chrome popup legend (already logged).

**PASS** (conditional on the Live run above; nothing in this PR may be called "verified" before then).
