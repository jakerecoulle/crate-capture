# F14 test plan: device UI (Needs review, Audit, Inbox, calibrating, analyze-in-Live, Apply)

Written from the spec before any F14 code. Author: assurance. Date 2026-12-21.
Sources: charter (R1, R4, R5, R9; decision log: calibrating badge + 1-in-5 audit, option A octave cap, ~100 labels), implementation.md (§3.1 `/reviews` `/captures` `/analyze` `/redeliver` `/dismiss`, §3.3, §4.5, §5 Guardrails + Panel, §6 F14, amendments m4/m5), wave2-rulings (F6 A6, F8 A3/A4/A8/A9/A16), followups (F8 orphan track, lease release, `PREVIOUS_INSERT_FAILED`), `device/SELFTEST.md` (row 15 is F14's), F8 `registerUi()` / `exec()` hooks in `device/src/node/main.mjs`.

F14 never decides a level. Its R1 job is to avoid **hiding** or **laundering** one: a review item that vanishes without an answer, a Confirm that is really a skip, an Apply that writes a green color or a name without `?` for a non-green result, an analysis result shown against the wrong clip, a label the user did not give.

## Safety rules for this plan (hard)
- No test touches the user's real Ableton projects, the Ableton Music folder, or the Ableton Preferences folder under the user's Library. Automated tests run with `HOME=$(mktemp -d)` and a fake service on an ephemeral port.
- Live tests (type **local-only**) use **File > New Live Set** only: an empty, unsaved set. Never open a saved project. The fixtures in `device/fixtures/` are the only audio used. Close the set without saving. Each SELFTEST row records "set: new, unsaved".
- Tests never call `save`, never change global tempo from code (set by hand in the new set), never delete user tracks. The device must not delete either (§5 guardrail); cleanup of the orphan track is rename + red, not delete (A4).

Type key. **unit** = node:test, pure module (`ui.mjs` state/format/validate). **integration** = node:test with FakeService (`device/test/node/fake_service.mjs`) + FakeLom + the real `createBrain`. **e2e** = real F6 service (tmp HOME, stub pipeline) + FakeLom + F8 client. **CI** = runs in the device job on ubuntu (Node 22, explicit file list). **local-only** = needs Live 12.4.16 on the Mac (new empty set) and a human.

## R1. Paths where F14 could hide or launder a wrong answer (run first)

| T-id | Case | Steps / expected | Type |
|---|---|---|---|
| T01 | Failed review POST keeps the item | FakeService returns 500, timeout or refused on `POST /reviews`. Click Confirm. Item stays in the list marked "not saved, retry"; visible error; `needs_review` count unchanged. Retry with the same `review_id` succeeds once; service sees one review. | integration, CI |
| T02 | Items leave only on service confirmation | No optimistic removal. After 201 the list reloads from `GET /captures?needs_review=true`; an item the service still returns is still shown. | integration, CI |
| T03 | Button -> verdict table | Confirm -> `correct/correct`; x2 -> `double`; /2 -> `half`; pick candidate -> `wrong` + `true_bpm`/`true_key`; relative -> `relative`; skip -> `skip/skip`. Each posted body validates against `contracts/schemas/review.v1.json`. Confirm is never a skip and skip is never a Confirm. | unit, CI |
| T04 | Per-dimension answers | BPM yellow + key green: key is not posted as `correct` unless the user pressed it. Property: no body carries a non-skip verdict for a dimension the user did not act on. | unit, CI |
| T05 | Skip never clears | Skip posts nothing (or `skip/skip`); the item stays in Needs review and in the count. | integration, CI |
| T06 | Audit item is a real question | A green with `audit=true` is listed under Audit with the same controls; answering posts `source=audit`. Closing the panel, restarting Node or refreshing does not clear it; only a service-side review does. | integration, CI |
| T07 | Audit "wrong" is loud | Audit answer `wrong`/`double`/`half`/`relative` on a green: persistent red banner "A green was wrong" until acknowledged; capture stays visible; `/status.audit.wrong_green` increments (cross-check F17). | integration, CI |
| T08 | Apply never disagrees with the result | `/analyze` yellow or red: Apply sets yellow/red color and a name with `?` (and `!` for system red), never green. Property over every `contracts/examples/valid/result.*.json`: ops use `display.clip_name` and `color_rgb` verbatim; color matches level; non-green name has `?` or `!`; green has neither (same checks as F8 A3/A4). Mismatch: refuse, show an error, send no ops. | unit, CI |
| T09 | No green from unscored data | Result with `level` missing/null/unknown, or from another analyzer version than `/health.version`: Apply disabled, "re-analyze". | unit, CI |
| T10 | Apply targets the analyzed clip | Select A, analysis starts, select B, A's result arrives: panel shows "result is for A" or discards it. Apply is enabled only when the selected clip's id and `file_path` equal the analyzed ones. Select A, see result, select B, press Apply: no ops. | integration, CI + local-only (T80) |
| T11 | File changed after analysis | `/analyze` cache key includes size+mtime. If either changed between result and Apply, Apply re-analyzes or refuses. | integration, CI |
| T12 | `calibrating` never hidden | `/health.calibrating=true`: badge on the main view, on each green insert summary and on green Apply results ("green, calibrating, not verified"). `false`: none. Field missing or service lying: treat as calibrating. Health call fails: keep last value marked "unknown", never flip to calibrated. | unit, CI |
| T13 | Service down never reads as "all clear" | `/captures` fails: "service down, list may be stale" with age; counts show `?`, not 0; Review and Insert buttons disabled. "Nothing to review" renders only for a successful empty reply. | integration, CI |
| T14 | Count matches the service | UI count == `/status.needs_review.red+yellow` == F9 badge, with 3 red, 2 yellow, 1 inboxed red: all 6 listed. Dismissing the inboxed one removes it from Inbox only (F6 A6). | e2e, CI |
| T15 | A failed insert is a review item | `insert_failed` and `PREVIOUS_INSERT_FAILED` show red in Needs review with `error.code` and a Retry (redeliver); they stay until reviewed. | integration, CI |
| T16 | Apply cannot create or delete | Apply op lists have no `create_audio_track`, `create_audio_clip`, `set_track_name`, no op outside the whitelist. FakeLom state diff: only that clip's name, color, warping, markers changed; track count and other tracks identical; set not saved; tempo and transport unchanged. | integration, CI |
| T17 | Apply never replaces user markers silently | > 2 non-tail markers: confirm "Replace your warp markers?"; No, timeout or panel closed -> no ops. <= 2: no prompt. Property: prompt iff count > 2. | integration, CI |
| T18 | Insert all cannot launder a red | Inbox mixing green, yellow, red: each redeliver keeps its level, color, name (from the service). One failure does not stop the rest and is reported ("4 of 5 inserted, 1 failed"). Nothing is marked done before its ack. | integration, CI |
| T19 | UI failure cannot stop inserts | Throwing or hanging handlers via `registerUi()`, or a throw in a render path: the F8 loop keeps inserting; UI shows "UI error"; the status dot still works (F8 R1-13). | integration, CI |

## F. Needs review panel

| T-id | Case | Expected | Type |
|---|---|---|---|
| T20 | Boot load | On Node boot and every `review.changed`: one `GET /captures?needs_review=true`; red first, then yellow, newest first (A5). | integration, CI |
| T21 | Reasons rendered | Reason texts for every non-green dimension (BPM, key, downbeat, system); an unknown code is shown raw, never dropped. Option A: an `OCTAVE_AMBIGUOUS` item shows `85.7 BPM? (171)`; x2 resolves to 171.4. | unit, CI |
| T22 | Candidates and typed value | BPM candidates from `bpm.candidates`, key from `key.candidates`; x2 and /2 from the displayed value. "Type value" rejects NaN, 0, negative, < 20, > 400, text; key picker limited to the 24 names. Invalid input posts nothing. | unit, CI |
| T23 | Post body fidelity | Fresh uuid `review_id` per press, reused on retry of the same press; `capture_id` set, `path` null; `source=needs_review`; contract-valid. | unit, CI |
| T24 | Burst | 200 items: no event-loop lag > 50 ms for the F8 loop; first 50 shown with "show more"; total count shown. | integration, CI |
| T25 | `review.changed` from the label page | A review on `/label` drops the item from the device list within 2 s with no manual refresh. | e2e, CI |
| T26 | Two reviews of one item (device + page) | Both accepted (distinct ids); UI converges to service state; no error toast for the loser. | e2e, CI |
| T27 | Observer device | `lease=observer`: lists and reviews work; Insert and Insert all disabled with "another set holds the inserter lease" (A8). | integration, CI |

## I. Inbox

| T-id | Case | Expected | Type |
|---|---|---|---|
| T30 | List | `GET /captures?state=inboxed`; title, level, age, reasons; "offline" vs "older than 2 h" labelled. | integration, CI |
| T31 | Insert one | `POST /redeliver {force:true}` -> 202 {seq}; item "inserting"; ack `inserted` removes it; no ack in 30 s shows "waiting for the set", never "done". | e2e, CI |
| T32 | Double click | Two quick clicks: one seq, one track in FakeLom. | integration, CI |
| T33 | Live closed / device observer | Event waits; Inbox says "waiting"; on Live open, exactly one insert; reopening twice does not duplicate. | e2e, CI |
| T34 | Dismiss | `POST /dismiss` -> dismissed; leaves Inbox only; a yellow/red capture stays in Needs review and the UI says so. 409 `bad_state` refreshes the list. | integration, CI |
| T35 | Insert all | Sequential in `created_at` order, concurrency 1, cancel button; 20 items < 60 s in FakeLom; one failure continues; summary count. A capture arriving meanwhile is neither swallowed nor doubled. | integration, CI |
| T36 | Target set stated | "Inserts into the set that holds the lease" is shown before Insert all. | integration, CI |
| T37 | Large inbox | 500 items: first 50 + count; Insert all asks to confirm when > 10. | unit, CI |

## C. Calibrating badge

| T-id | Case | Expected | Type |
|---|---|---|---|
| T40 | Source | `GET /health.calibrating` on boot, every 60 s and on reconnect; both flips shown within one poll. | integration, CI |
| T41 | Wording | No "verified", "confirmed" or "accurate" copy while calibrating (grep the render strings). | unit, CI |
| T42 | With audit | Calibrating + audit: "Confirm this green (1 in 5 greens are audited)". Not calibrating: Audit section hidden for new items; existing audit items stay until answered. | integration, CI |

## A. Analyze-in-Live (selection, drop) and Apply

| T-id | Case | Expected | Type |
|---|---|---|---|
| T50 | Selection -> request | Audio clip with `file_path` -> `POST /analyze {request_id, path (absolute), region?}`; region from the clip's start/end markers (m4). FakeLom selection events. | integration, CI |
| T51 | Debounce | 10 selections in 1 s: one in-flight request, last wins, stale results discarded. | integration, CI |
| T52 | Not analyzable | MIDI clip, empty selection, group track: "cannot analyze" with reason; no request. | unit, CI |
| T53 | Unsaved clip | No `file_path`: red `UNSAVED_CLIP`, Apply disabled. | unit, CI |
| T54 | Paths | Relative or `..` never sent; spaces, unicode, `'` `"` `&` sent verbatim, JSON-encoded. Service 400/404/415/504 each get a distinct message, none rendered as a level. | integration, CI |
| T55 | 504 at 60 s | "analysis timed out", spinner cleared, retry allowed, no stale previous result. | integration, CI |
| T56 | Display | Key, BPM, level (three colors), reasons, candidates, calibrating badge on green, "Samplette: 85" line when present. | unit, CI |
| T57 | Drop | `live.drop` of wav/aiff/mp3/m4a/flac absolute path -> same flow. Folder, `.als`, `.amxd`, non-audio, 3 files, `file:///...%20` form: clear message or first file only (A7). A dropped file is never inserted into the set. | integration, CI |
| T58 | Apply happy path | Green, yellow, red result: ops `set_warping 1`, `remove_existing_warp_markers`, `add_warp_marker` x n (>= 2, last at the clip's audio end), `set_clip_color`, `set_clip_name`, `readback`. Readback mismatch: UI "Apply failed", clip red + `!`. | integration, CI |
| T59 | Idempotent | Twice: same end state, no marker growth, no name drift (`? ? name`). | integration, CI |
| T60 | `warp.mode == none` | Red `WARP_UNAVAILABLE`: no `set_warping`, no markers; `?` name, red color. | integration, CI |
| T61 | Clip edited by the user | Apply shows the name it will replace; markers > 2 -> T17. | integration, CI |
| T62 | No label from a plain Apply | Unchanged Apply posts no `source=apply` body (A3). | integration, CI |
| T63 | Re-analysis of an inserted clip | Old and new name shown; result level comes only from the service (no client upgrade logic). | integration, CI |
| T64 | Concurrency with an insert | Serialized by the shared lock; neither starves; hung executor -> "EXECUTOR_BUSY" text. | integration, CI |
| T65 | Executor timeout mid-Apply | 15 s: "Apply timed out, clip state unknown"; no retry loop; clip not claimed updated. | integration, CI |

## R. Resilience and F8 follow-ups owned by F14

| T-id | Case | Expected | Type |
|---|---|---|---|
| T70 | Restart supervisor (F8 A16) | Node exits 1: status "stopped"; restart with backoff, 5 tries per 5 min, then "Node stopped, click to restart"; click restarts. Events made while down arrive once. Supervisor logic is a pure module with a fake clock; patcher wiring is Live. | unit, CI + local-only |
| T71 | Restart pause (followup, F8 assurance major) | Lease blocks inserts up to ~100 s after a Node restart. With the lease-release endpoint (A1): first insert < 10 s after restart. Without it: UI shows "waiting for lease (N s)" and nothing is lost. | integration, CI (blocked on A1) |
| T72 | Orphan track (followup) | Timeout after `create_audio_track`, before the clip: ack `failed` (red, alert); the empty track is renamed `? capture failed` and colored red, never deleted. Redeliver creates a second track only when none has a clip with that path. | integration, CI + local-only |
| T73 | `PREVIOUS_INSERT_FAILED` (followup) | Leftover red track: next insert shows the code red with Retry; retry works after the user renames or removes the red track. | integration, CI |
| T74 | Service restart mid-session | Banner, buttons off; recovery reloads; a review pressed during the outage is kept (T01). | e2e, CI |
| T75 | Leaks | 1000 `review.changed`, 200 selection changes: bounded heap; one UI handler (re-register replaces). | integration, CI |
| T76 | Large and odd payloads | 300-marker DRIFT_SEVERE in Apply; 500-char title; control chars stripped, unicode kept (F8 A12). | unit, CI |

## L. Live rows (local-only; new empty unsaved set; add to `device/SELFTEST.md` from row 15)

| T-id | Row | Steps / expected |
|---|---|---|
| T80 | L15 Apply on a fixture clip | New empty set at 120. Load the device. Drag `click_120bpm_lead0.25s.wav` onto a new audio track (in the empty set only). Select the clip: result within 60 s; Apply; readback PASS; 2 markers; clip name equals `display.clip_name`. Also covers T10 (select another clip mid-analysis). |
| T81 | L16 Apply idempotent | Apply again: no new markers, no rename drift. |
| T82 | L17 4-minute file | Generated 4-minute click WAV (not the user's music) in a new set. Selection to result within 60 s. |
| T83 | L18 Drop | Drop a fixture WAV on the device: result shown; set unchanged. |
| T84 | L19 MIDI clip | New MIDI track and clip in the new set: "cannot analyze". |
| T85 | L20 > 2 markers | Add a third marker by hand; Apply asks; No keeps it; Yes replaces; Cmd-Z restores. |
| T86 | L21 Yellow and red events | Service stub on a tmp HOME, upload a fixture capture: yellow in Needs review; red also gives notification (F13) and badge (F9). |
| T87 | L22 Audit | Calibrating service, a capture id whose tail hex % 5 == 0: listed under Audit; answer posts `source=audit`. |
| T88 | L23 Inbox | Stale event: Insert, Insert all, Dismiss. |
| T89 | L24 Node killed | Kill the node process; supervisor restarts; a capture made during the outage arrives once. |
| T90 | L25 Orphan | A failed insert leaves a red `? capture failed` track and deletes nothing. |
| T91 | L26 Guardrails | Other tracks, tempo, transport and saved state unchanged after Apply and Inbox actions. |
| T92 | L27 Disk safety | Before the run, `touch` a marker file in a temp dir; after, a read-only `find` of the Ableton Music folder and Preferences folder with `-newer marker` returns nothing. |

## X. Cross-feature

| T-id | Case | Type |
|---|---|---|
| T95 | Real F6: F14 against the real service (tmp HOME) for `/captures`, `/redeliver`, `/dismiss`, `/reviews`, `/analyze`, `/health`, `/status`. Until F12 lands `/analyze` returns what the stub returns; F14 handles it without showing a level. | e2e, CI |
| T96 | F8: `registerUi()` handlers get `onStatus/onReviewChanged/onError`; Apply's `exec()` shares the lock with inserts. | integration, CI |
| T97 | F9: popup link `/label?capture_id=` matches F17's route; badge count equals device count. | e2e, CI |
| T98 | F12/F5: Apply uses `result.display` only; a service threshold change changes UI output with no device change. | e2e |
| T99 | F13: a red capture gives exactly one notification and appears in the device list. | e2e, local-only |
| T100 | Contracts: every UI-posted body and every response read validates against `contracts/schemas`; unknown fields ignored. | unit, CI |

## Open questions for the leader

1. **A1. Lease release before F14 ships?** The F8 assurance followup says the 60-100 s insert pause after a Node restart must be fixed before F14. Is the F6 endpoint (release on clean shutdown, shorter TTL) in F14's scope? Suggested: a separate small F6 ticket that lands first. If it slips, F14 ships the visible "waiting for lease" state (T71).
2. **A2. What does Confirm mean on a green audit?** Suggested: `correct/correct` for the dimensions shown, source `audit`, counts as a gold label (A15). Skip leaves the item in Audit.
3. **A3. Does Apply create a gold label?** A15 lists Apply. An unchanged Apply of a service result is not a human judgement and would let a wrong green become a gold "correct", which poisons the silent-error gate. Suggested: post `source=apply` only when the user changed or picked a value.
4. **A4. Orphan track cleanup.** F14 may not delete tracks. Suggested: rename `? capture failed`, color red, never delete, tell the user to remove it.
5. **A5. Needs-review order.** Suggested: failed inserts pinned first, then red, then yellow, newest first within each.
6. **A6. Apply guardrails.** Suggested: confirm when > 2 non-tail markers (as spec); show the old name when it differs from the system pattern; the tail pseudo-marker never counts.
7. **A7. Multi-file drop.** Suggested: analyze the first audio file and say so; never queue.
8. **A8. Observer device actions.** Suggested: lists and reviews work; Insert and Insert all disabled with a reason.
9. **A9. Failed review POST.** Suggested: no offline queue in the device; keep the item, show the error, user retries (T01). A queue would need its own R9 tests.
10. **A10. Repeatable Live recipe.** Suggested: write `device/tools/f14_fixture_set.md` (manual steps for the new empty set) so T80-T92 are repeatable, each row signed "new unsaved set".
