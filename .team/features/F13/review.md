# F13 review (R1 peer review), branch team/f13-alerts, PR #100

Reviewer: developer peer. Date 2026-12-21. Read: charter, wave3-rulings F13 A1-A8, implementation.md F13 row,
plan/bench/test-plan, `git diff main...HEAD`.

Ran: `uv run --frozen pytest -q -m "not slow and not mac"` → **1396 passed**, 25 deselected.
`ruff check .` → clean; `ruff format --check .` → clean.

## Verdict: **APPROVE** (with should-fix items; none blocks the merge)

What holds up under the R1 questions:
- **Injection:** sound. `SCRIPT` (alerts.py:54-58) is a constant; user text only travels as argv items after
  `--` (alerts.py:117), read via `on run argv`. No shell, stdin DEVNULL, minimal env, 5 s timeout
  (alerts.py:69-85). `"`, `\`, `do shell script`, backticks, `$(…)` are inert data; a leading `-` is safe
  after `--` (bench confirmed). `clean()` strips C0/C1 and bidi overrides (alerts.py:65, 96-100). A lone
  surrogate makes the runner raise, which is caught → False → ALERT_FAILED (alerts.py:291).
- **Red never swallowed:** red skips the pending path and always sends (alerts.py:207-212, A7).
- **Failures reach last_errors:** immediate failures (rc≠0, timeout, OSError, suppressed stderr) return False
  (alerts.py:286-298) → `AppContext.raise_alert` records ALERT_FAILED (app.py:99-100). Deferred summary
  failures go through the sink wired at app.py:199 (alerts.py:341-348). `/status.alerts.ok` survives
  last_errors rollover (test N18).
- **Shutdown:** `alerts.shutdown()` runs after `pipeline.stop()` and before `store.close()` (app.py:205).
- **Non-macOS:** returns False, warns once then DEBUG, `status.ok=false` (alerts.py:243-254), so F6 records
  ALERT_FAILED. That's honest per A8.
- **No real osascript in CI:** autouse conftest (tests/conftest.py) swaps in a recording runner +
  platform linux; every unit Notifier gets a fake `Runner`. The only real call is
  tests/unit/alerts/test_alerts_mac.py:17 (`-m mac`), deselected by `make test` and CI (see S3).

## Blocking

None.

## Should fix

**S1. A stream of reds starves a pending yellow summary indefinitely.** alerts.py:211 sets `_last_sent` on
every red; `_on_timer` then sees the window busy and re-arms (alerts.py:269-271). Reproduced with the
fake clock: yellow y0 sent at t=0, yellow y1 pending at t=1, then a red every 9 s → after 261 s y1 is
**still pending, 0 summaries sent** (script at the end of this file). If the process is then `kill -9`'d,
y1 is never announced. Realistic trigger: a broken analyzer turns most captures red while the user
captures quickly. Fix: give the summary a fixed deadline when it is first armed (first pending time +
window), or keep a yellow-only `_last_yellow_sent` for the summary check. Add a test: reds every 9 s;
the summary must go out by first-pending + 10 s.

**S2. A summary in flight at shutdown can lose its ALERT_FAILED.** `shutdown()` (alerts.py:230-240) only
cancels and flushes what is *pending*. If the timer thread already took the items (alerts.py:272) and
is inside `_deliver` (up to 5 s osascript, plus 5 s terminal-notifier), lifespan carries on to
`store.close()` (app.py:206). A failure then calls the sink against a closed store. `record_error`
swallows that and logs "could not record error" (app.py:90-91), so the user is not notified and
`last_errors` never shows it; only the log does. Fix: track the in-flight flush (an Event or a
join with a timeout ≤ 2×TIMEOUT_S) and wait for it in `shutdown()`.

**S3. terminal-notifier fallback: values that start with `-` are not neutralised.**
alerts.py:119-120 passes the clip title as `-subtitle <title>`. terminal-notifier reads its options
through NSUserDefaults' argument domain, which (a) has no `--` terminator and (b) parses values as
property lists. A title such as `-execute` or `-open` may be read as a key rather than as the subtitle's
value. I could not show code execution (the value that follows is the constant `-message`, and the body
is not attacker-led at that position), but option and plist parsing of web-scraped text is the class of
bug R1-6 exists for. terminal-notifier is not installed here, so this is unverified. Fix: prefix any
value that starts with `-`, `(`, `{` or `"` with a no-break space (or a zero-width space) in
`terminal_notifier_argv`, and add a unit test.

**S4. A bare `uv run pytest` on the Mac shows a real banner.** pyproject.toml:77 `addopts` does not
deselect `mac`; only the Makefile:24 and CI filters do. The prompt rule "tests never call the real
osascript" holds for `make test` and CI, but not for a developer's bare `pytest`. Either add
`-m "not slow and not mac"` to addopts (and run `-m mac` explicitly), or document this in the test file
docstring. Leader call; this is the project-wide marker convention.

## Nits

- **N1.** alerts.py:275-276: if `_send_pending` raises after the items were taken, they are dropped. The log
  says "flush crashed" but names no capture ids and calls no sink. Log `[i.capture_id for i in items]`
  and call `_failed(..., deferred=True)`.
- **N2.** Red has no rate limit (alerts.py:207-212). That's correct per A7, but 20 analysis failures in a
  burst means 20 banners. Worth a line in docs/operations.md, or a leader decision to cap reds (for
  example, collapse reds after N in a window into a red-only summary).
- **N3.** The sink stays set after `shutdown()` (app.py:199 is never undone). Harmless in production; in the
  test suite it points at a closed ctx until the next app or conftest reset. Consider
  `set_failure_sink(None)` in `shutdown()`.
- **N4.** The bench did not visually confirm a banner (bench.md "Was the banner seen?"). N60/N61 stay open
  for the user or F20. osascript exits 0 even when Script Editor notifications are off, so `ok=true` is not
  proof.

## S1 reproduction

```python
from crate_capture.alerts import Notifier
t=[0.0]; timers=[]
class R:
    def __init__(s): s.calls=[]
    def __call__(s,a,to): s.calls.append(a); return 0,""
def sched(d,fn):
    e=[t[0]+d,fn,False]; timers.append(e); return lambda: e.__setitem__(2,True)
r=R(); n=Notifier(r,clock=lambda:t[0],platform="darwin",schedule=sched,which=lambda _:None)
n.notify(capture_id="y0",level="yellow",reasons=[],title="y0")
t[0]=1; n.notify(capture_id="y1",level="yellow",reasons=[],title="y1")
for k in range(1,30):
    while True:
        due=[e for e in timers if not e[2] and e[0]<=t[0]]
        if not due: break
        for e in due: e[2]=True; e[1]()
    t[0]=k*9.0; n.notify(capture_id=f"r{k}",level="red",reasons=[],title="r")
print(n.pending_count())   # 1 -> y1 never announced
```

## Author responses

- **S1 fixed.** Reds no longer touch the yellow window. A pending summary gets a hard deadline (last yellow + 10 s, so at most 10 s after the first pending capture) that later reds and yellows cannot move. Tests: `test_s1_reds_every_9s_never_starve_the_yellow_summary` (the review's repro) and `test_s1_summary_deadline_fixed_from_first_pending`. Test N02 now expects the summary at t=10.
- **S2 fixed.** The timer thread counts summaries in flight. `shutdown()` waits for them (up to 2×timeout+1 s, with an ERROR log if that runs out) before returning, so the sink records ALERT_FAILED before `store.close()`. Tests: `test_s2_shutdown_waits_for_inflight_summary_failure` and `test_s2_shutdown_wait_is_bounded`.
- **S3 fixed.** terminal-notifier values starting with `- ( { " < '` get a zero-width space prefix. Tests: `test_s3_*`, and N22 updated.
- **S4 fixed.** The root `tests/conftest.py` deselects (does not skip) the alerts `mac` test unless `-m` names `mac`. Test: `test_s4_mac_tests_are_opt_in`.
- **N1 fixed.** When `_send_pending` crashes, the log names the capture ids and `_failed(deferred=True)` sends them to the sink (`test_n1_*`).
- **N3 fixed.** `shutdown()` clears the sink.
- **N2 fixed per the leader ruling.** Capture reds: the first 5 in 60 s go out at once; the 6th and later merge into one "N more red captures" banner within 10 s, and none are dropped. System reds (`notify_system`, or `notify` with no capture_id) are de-duplicated by code within 60 s, and a failed send is not counted as a duplicate. Tests: `test_n2_*`.
- **N4 closed.** The user confirmed they see the notifications.
