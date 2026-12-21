# F13 test plan: alerts (macOS notification channel)

Written from the spec (charter R1; §6 F13; §3.4 `INSERT_FAILED`; confidence.md `ALERT_FAILED` is info-level) and the merged stub contract in `alerts.py` and `app.AppContext.raise_alert/after_delivery` before F13 code. Author: assurance. Date 2026-12-21.

F13 is one of the four R1 alert channels (clip color + `?`, device list, **macOS notification**, extension badge). It is small, but its failure mode is the worst kind: a notification that never appears while everything else looks fine. The test plan therefore centres on (1) never dropping an alert silently, (2) never blocking delivery, and (3) never letting a clip title become code.

## Legend

- **Kind**: `unit` (mocked runner), `integ` (real app + real SQLite + mocked runner), `e2e` (several features), `manual` (the Mac).
- **Where**: `CI` = every PR on ubuntu; **no real `osascript` ever runs in CI**. `local` = macOS only (`-m mac`, deselected elsewhere by marker, not skipped: `PYTEST_MAX_SKIPS=0`).
- **Pri**: P0 = R1 loss of an alert, hang, injection. P1 = correctness. P2 = polish.
- **Interface under test**: `alerts.notify(*, capture_id, level, reasons, title) -> bool` (True = user alerted, or green; False = NOT alerted). F6 already records `ALERT_FAILED` when it gets False or an exception. F13 adds `alerts.IMPLEMENTED = True`. The runner is injectable (`alerts.set_runner(fn)` or a `Runner` argument; see A1) with signature `runner(argv: list[str], timeout: float) -> (returncode, stderr)`.

## R1: where an alert can be lost, faked or turned into an attack

| # | Risk | Cases |
|---|---|---|
| R1-1 | **Coalescing swallows alerts.** "≤ 1 per 10 s" implemented as "drop the rest": captures 2 and 3 of a burst never reach the user and `notify` still returns True | N01-N08 |
| R1-2 | **Coalesced summary never sent** (timer not armed, process stops first, timer thread dies) | N05-N08 |
| R1-3 | **`notify` returns True when nothing was shown**: runner exit 0 but nothing displayed; or runner never ran | N10-N16 |
| R1-4 | **Failure is silent**: osascript missing / non-zero / times out and nobody can see it. Must give `ALERT_FAILED` in `/status.last_errors`, an ERROR log, and (m7) be visible to the user | N17-N24 |
| R1-5 | **A hung `osascript` blocks delivery.** `raise_alert` is called synchronously from the async `POST /events/{seq}/ack` handler and from the pipeline thread; a stuck subprocess freezes the event loop or the queue | N25-N28 |
| R1-6 | **Title/reason injection.** Clip names contain artist and title scraped from a web page. A `"` or `\` in the text breaks out of the AppleScript string even when no shell is used | N30-N36 |
| R1-7 | **Level handling**: green notifies, unknown level silently ignored, red and yellow indistinguishable | N40-N44 |
| R1-8 | **Alert only on the happy path**: `INSERT_FAILED` (ack `failed`), `inboxed` stale captures, red from analysis failure, re-deliveries | N50-N56 |
| R1-9 | **LaunchAgent visibility**: osascript works from a terminal but the notification never shows from the launchd job (permission, Focus, wrong session) | N60-N64 |

## A. Coalescing (R1-1, R1-2)

Coalescing rule from the spec: at most one notification per 10 s; a burst becomes a summary such as "3 captures need review". Clock is injected (`clock=` or monkeypatched `time.monotonic`), so these tests take no wall time.

| ID | Case | Expected | Kind / Where | Pri |
|---|---|---|---|---|
| N01 | One yellow capture, quiet system | one runner call, title/body name the clip and its reasons; returns True | unit CI | P0 |
| N02 | Yellow at t=0, red at t=3 s, yellow at t=6 s | first shown at once (t=0). The other two are **not lost**: a summary "2 more captures need review" is shown at t=10 s (or the first call at t>=10 s) | unit CI | P0 |
| N03 | Same burst, then silence for 60 s | exactly 2 notifications total (immediate + summary), the summary count is 2, not 3 and not 0 | unit CI | P0 |
| N04 | Two bursts 30 s apart | each burst gets its own immediate + summary; counters reset | unit CI | P1 |
| N05 | Burst of 20 captures in 1 s | immediate + one summary "19 captures need review" at +10 s; no 20 separate popups; no lost count | unit CI | P0 |
| N06 | The trailing summary needs no later `notify` to fire (the user captured a burst and then stopped): a timer (or the next worker tick) flushes it | summary fires at +10 s with no further call | unit CI | P0 |
| N07 | Service stops (lifespan exit) with a pending summary | flushed at shutdown, or persisted so it fires at next start; never dropped. See A3 | integ CI | P0 |
| N08 | `notify` for a coalesced capture returns **True only if the capture is covered by a pending or sent summary** | True, and the pending count includes it. If the flush later fails -> `ALERT_FAILED` recorded against **each** covered capture id (or one record listing the count) | unit CI | P0 |
| N09 | Counter reflects reds vs yellows ("1 red, 2 yellow need review") | text shows both counts, red first | unit CI | P1 |

## B. Result of the runner (R1-3, R1-4)

| ID | Case | Expected | Kind / Where | Pri |
|---|---|---|---|---|
| N10 | Runner returns 0 | `notify` True | unit CI | P0 |
| N11 | Runner returns non-zero (osascript error 1) | False; stderr tail in the log and the `ALERT_FAILED` message (first 300 chars) | unit CI | P0 |
| N12 | Runner raises `FileNotFoundError` (no `osascript`, e.g. ubuntu or a stripped PATH) | False, no exception escapes (or the F6 wrapper catches it); ERROR log; `ALERT_FAILED` | unit CI | P0 |
| N13 | Runner raises `PermissionError` / `OSError` | same as N12 | unit CI | P0 |
| N14 | Runner times out (`subprocess.TimeoutExpired`) | False; process killed (no zombie); `ALERT_FAILED` | unit CI | P0 |
| N15 | Not on macOS (`sys.platform != "darwin"`) | `notify` returns **False** and logs a WARNING once; never True. `IMPLEMENTED` stays accurate (`/status` warning stays) so a Linux dev run is honest | unit CI | P0 |
| N16 | Runner returns 0 but stderr has a known suppression message (e.g. `not allowed to send notifications`) | False | unit CI | P1 |
| N17 | Failure -> `/status.last_errors` shows `ALERT_FAILED` with the capture id and count; `warnings` contains an `ALERTS_FAILING` marker (or the error stays at the top of the list) | visible | integ CI | P0 |
| N18 | 11 other errors arrive after an `ALERT_FAILED` (list is capped at 10) | the alert failure is still discoverable (kept in its own field, or `/status.alert_ok=false`). See A5 | integ CI | P0 |
| N19 | Repeated failures | `errors` table coalesces by code with a count; no unbounded growth; log not spammed (one ERROR per 10 s) | integ CI | P1 |
| N20 | Failure of the notification **never** changes the capture's level, never blocks `delivering` | level unchanged; insert event delivered | integ CI | P0 |
| N21 | `ALERT_FAILED` is recorded exactly once per failed alert (F6's `raise_alert` records it from the False return); F13 does not also record it | one row increment | integ CI | P1 |
| N22 | Fallback to `terminal-notifier` when `osascript` is silent (spec) | only used if installed; the choice is logged; if neither works, N11 | unit CI | P1 |
| N23 | Alert for a failure after a first success (permissions revoked at runtime) | next call fails -> recorded; success resets the failing marker | unit CI | P1 |
| N24 | `/status` after recovery | the marker clears when a later notification succeeds | integ CI | P1 |

## C. Blocking and concurrency (R1-5)

| ID | Case | Expected | Kind / Where | Pri |
|---|---|---|---|---|
| N25 | Runner hangs forever; call `POST /v1/events/{seq}/ack` with `failed` | ack responds within the notify timeout (<= 5 s) or immediately (notify off-thread); the event loop keeps serving `/health` in parallel | integ CI | P0 |
| N26 | Runner hangs; the pipeline delivers 3 captures | delivery of all three is not delayed by more than the timeout; queue not stuck | integ CI | P0 |
| N27 | 50 threads call `notify` concurrently | no race in the coalescing state: counts add up (N + pending == calls); no exception | unit CI | P0 |
| N28 | Subprocess limits: output captured, bounded; no stdin; env minimal; the child is killed on timeout and reaped | no zombie after 20 timeouts | unit CI | P1 |

## D. Argument list and injection (R1-6)

The spec requires an argument list with no shell. AppleScript is itself a language: building `display notification "<title>"` by string formatting is injectable even with `shell=False`. Tests use a **fake runner that records argv** and, on macOS, a real run.

| ID | Case | Expected | Kind / Where | Pri |
|---|---|---|---|---|
| N30 | `subprocess` is never invoked with `shell=True` and `argv` is a list (assert on the recorded call) | true | unit CI | P0 |
| N31 | Title `Artist "quote" – Title` | the user text reaches the script as an **argument** (`on run argv`) or is fully escaped; the script source passed to `-e` is a constant that does not contain the title | unit CI | P0 |
| N32 | Title with `"`, `\`, newline, `"; do shell script "touch /tmp/pwned" --`, backticks, `$(…)`, `%`, emoji, RTL text, a 2 kB string | script source identical for every title (constant); a canary file is not created (macOS real run) | unit CI + integ local | P0 |
| N33 | Title beginning with `-` (looks like an osascript option) | not interpreted as an option: separated with `--` or placed after `-e` script | unit CI | P0 |
| N34 | Title is empty, None, whitespace, only control characters | falls back to a fixed text ("Capture needs review"); still notifies; no crash | unit CI | P0 |
| N35 | Reasons list is long (30 codes) or contains unexpected characters | body truncated to a safe length (<= 200 chars); codes shown as short text, not raw; never empty | unit CI | P1 |
| N36 | Non-ASCII (UTF-8) text round-trips: `Björk – Hyperballad`, Japanese titles | argv bytes valid UTF-8; real run on the Mac shows the text correctly | unit CI + manual | P1 |

## E. Levels and content (R1-7)

| ID | Case | Expected | Kind / Where | Pri |
|---|---|---|---|---|
| N40 | `level="green"` | no runner call, returns True | unit CI | P0 |
| N41 | `level="yellow"` and `"red"` | notify; red wording stronger (e.g. "Capture failed / needs review") and different from yellow; a sound only on red is optional (A4) | unit CI | P0 |
| N42 | Unknown level (`"purple"`, `None`, `""`, `"GREEN"`) | treated as needing an alert (fail loud): notify + WARNING; **never** silently ignored | unit CI | P0 |
| N43 | Body names the first reason in plain words (from `docs/confidence.md` registry text) and says where to look ("Needs review in the Crate Capture device") | present; test uses the registry, so a new code needs no code change | unit CI | P1 |
| N44 | Subtitle/title does not leak the capture id or a file path | absent | unit CI | P2 |

## F. Alert call sites (R1-8)

| ID | Case | Expected | Kind / Where | Pri |
|---|---|---|---|---|
| N50 | Pipeline finalises a yellow capture | exactly one `notify` | integ CI | P0 |
| N51 | Pipeline finalises a red analysis failure (`ANALYSIS_FAILED`) | one `notify`, level red | integ CI | P0 |
| N52 | Device acks `failed` -> `INSERT_FAILED` (system red) | one `notify` red naming the cause | integ CI | P0 |
| N53 | Stale event acked `inboxed` for a yellow/red capture | the **analysis-time** alert already fired; the inbox ack does not suppress or double it (one total) | integ CI | P0 |
| N54 | A green capture reviewed/ack'd/redelivered | no alert | integ CI | P1 |
| N55 | `redeliver` of a red capture | no second notification (it was already announced) | integ CI | P1 |
| N56 | Service restart with a `delivering` red capture re-appended by `recover` | no second notification; documented that a notification lost to a crash is not replayed, see A2 | integ CI | P1 |

## G. LaunchAgent and the real Mac (R1-9, local only)

| ID | Case | Expected | Kind / Where | Pri |
|---|---|---|---|---|
| N60 | From a terminal on the user's Mac: `notify` of a yellow capture shows a banner in Notification Centre | seen | manual local | P0 |
| N61 | Same from the **launchd service** (`launchctl kickstart` the installed service, trigger a red capture): banner appears; if only silent, switch to `terminal-notifier` and record in `docs/operations.md` | seen, recorded | manual local | P0 |
| N62 | Focus / Do Not Disturb on | the banner is suppressed by the OS. The system cannot know; documented. The other channels (clip color, device list, badge) still carry the alert | manual local | P1 |
| N63 | Notification permission for Script Editor / osascript denied | `osascript` returns 0 but nothing shows. Detect with a preflight self-check (`crate-capture doctor`, a `test-alert` CLI) that the user confirms by eye | manual local | P0 |
| N64 | `crate-capture alert-test` (or doctor) command sends a test notification and says what it did | exists and works; see A6 | integ local | P1 |
| N65 | Real osascript, 20 notifications in 5 s | coalesced, no popups storm, CPU low | integ local (`mac`) | P1 |

## H. Contract and regressions

| ID | Case | Expected | Kind / Where | Pri |
|---|---|---|---|---|
| N70 | Signature unchanged: `notify(*, capture_id, level, reasons, title) -> bool`; module attribute `IMPLEMENTED` exists and is True on macOS | as stated | unit CI | P0 |
| N71 | `app.after_delivery` and `api/events.py` need no change (F13 owns only `alerts.py`) | no edits outside `alerts.py` + its tests | review | P1 |
| N72 | `/health`/`/ready` warnings: `ALERTS_NOT_IMPLEMENTED` gone when implemented; present when not darwin | as stated | integ CI | P1 |
| N73 | F6 stub test "stub never pretends" still true on non-darwin (N15) | passes | unit CI | P0 |
| N74 | Module import has no side effects (no subprocess at import; no threads until first use) | pass | unit CI | P2 |
| N75 | Threads and timers stop at shutdown (no leaked timer thread; no flush after the DB is closed) | pass | integ CI | P1 |

## Cross-feature checks

| ID | Neighbour | Case | Expected | Kind / Where | Pri |
|---|---|---|---|---|---|
| X01 | F12 | Real pipeline: 3 captures finalise within 2 s (red, yellow, green) | one immediate + one summary notification; the green silent; `ALERT_FAILED` absent | e2e CI | P0 |
| X02 | F6 | `POST /events/{seq}/ack` `failed` under a hung runner (N25) | handler not stalled | integ CI | P0 |
| X03 | F9 | Badge counts equal notifications' covered captures after a burst (every counted capture was announced) | equal | e2e CI | P1 |
| X04 | F14/F20 | All four channels seen for one yellow capture (the F20 acceptance) | recorded in SELFTEST | manual local | P0 |

## Open questions for the leader

1. **A1 (injection point).** How does the test replace `osascript`? **Suggest** a module-level `set_runner(fn)` plus a `Runner` default that wraps `subprocess.run(argv, capture_output=True, timeout=5, text=True)`; tests never need a monkeypatch of `subprocess`. Assurance will write N01-N36 against that seam.
2. **A2 (lost notification on a crash).** A `kill -9` between the commit and the notification loses that alert. The capture is still in the device list, badge and clip color. **Suggest** accept and document; do **not** build a persisted alert queue. Optional cheap safeguard: at start, one summary "N captures need review" if `needs_review > 0` and unannounced (needs a column; not worth it for v1).
3. **A3 (pending summary at shutdown).** **Suggest** flush it synchronously in a `shutdown()` hook (F6 lifespan has no hook for alerts; F13 owns only `alerts.py`). Option: a daemon timer and accept that a stop within 10 s of a burst drops the *summary* (not the first notification). Leader: accept the daemon-timer limit, or allow a one-line `alerts.shutdown()` call in `app.py`.
4. **A4 (sound).** **Suggest** red notifications use a sound, yellow none. Taste call for the user; default to no sound until asked.
5. **A5 (`ALERT_FAILED` visibility, followup m7).** `/status.last_errors` shows only 10 rows, so a failed alert can scroll off. **Suggest** `/status` gains `alerts: {ok: bool, last_failure_at}` (F6 file; tiny change) and the popup shows a banner. If F6 is frozen, the minimum is that `ALERT_FAILED` never scrolls off: keep one row pinned.
6. **A6 (self-test command).** **Suggest** a `crate-capture alert-test` CLI (owned by `cli.py`, F15/doctor) so the user can see a banner on demand; F13 supplies `alerts.send_test()`. If out of scope, N64 is dropped and N63 stays manual.
7. **A7 (what coalesces).** Does the 10 s window apply per **level** or globally? **Suggest** globally, but the first red inside a window is never merged into a yellow summary: red goes out immediately (it overrides the window), since a failed capture is the most urgent. Tests N02/N09 assume this; tell assurance if not.
8. **A8 (non-macOS).** On Linux/CI the channel cannot work. **Suggest** `notify` returns False (honest) and the warning stays; the tests do not rely on a skip.
