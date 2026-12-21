# F13 plan: alerts (macOS notification channel)

Binding: wave3-rulings F13 A1-A8, test-plan.md, R1. Codes UPPER_SNAKE.

## Files

| File | Change |
|---|---|
| `service/src/crate_capture/alerts.py` | replace the stub (all logic) |
| `service/src/crate_capture/app.py` | **one line** in lifespan `finally`: `alerts.shutdown()` after `pipeline.stop()`, before `store.close()` (A3) |
| `service/src/crate_capture/api/health.py` | `/status` gains `"alerts": alerts.status()` → `{ok, last_failure_at}` (A5) |
| `service/tests/unit/alerts/**` | new tests (mocked runner, fake clock, fake scheduler) |
| `service/tests/conftest.py` | new, autouse: every test gets a fresh notifier with a recording fake runner, so **no real osascript ever runs in pytest** (also on the Mac) |
| `service/tests/unit/api/test_core.py::test_s05` | the stub test becomes "non-darwin is honest" (N15/N73): force platform `linux` |

## Public interface (alerts.py)

```python
IMPLEMENTED: bool                       # sys.platform == "darwin" (N15, N72)
Runner = Callable[[list[str], float], tuple[int, str]]   # (argv, timeout) -> (returncode, stderr)
def notify(*, capture_id: str, level: str, reasons: list[str], title: str) -> bool   # unchanged (N70)
def set_runner(fn: Runner | None) -> None                 # A1; None = default subprocess runner
def set_failure_sink(fn: Callable[[str, str, str | None], None] | None) -> None  # (code, message, capture_id)
def send_test() -> bool                                  # A6: one immediate test banner, bypasses the window
def status() -> dict                                      # {"ok": bool, "last_failure_at": iso | None}  (A5)
def shutdown() -> None                                    # A3: flush pending summary now, cancel the timer
```

Internals: class `Notifier(runner, clock=time.monotonic, wall=time.time, platform=sys.platform, schedule=_timer)`;
a module-level `_N` instance; `notify` etc. delegate. Tests build their own `Notifier` with a fake clock and a
fake `schedule(delay, fn) -> cancel` that they fire by hand (no wall time).

## Data flow / rules

1. `green` → True, no runner call (N40). Unknown level (`None`, `""`, `"GREEN"`, `"purple"`) → WARNING, treated
   as **red** (fail loud, N42).
2. Not darwin → WARNING (first time per notifier, then DEBUG), mark failure, return **False** (A8, N15).
3. **Red** → sent immediately, always, never merged (A7). Sets `last_sent`.
4. **Yellow**: if no summary pending and `now - last_sent >= 10 s` → sent immediately. Otherwise appended to
   `pending` (capture ids), a timer is armed for `last_sent + 10 s`, return **True** (covered, N08).
5. Timer fires → `_flush()`: 1 pending → that capture's own banner; n > 1 → summary
   "n captures need review". Under a lock; the runner call is made outside the lock.
   Fired early (clock skew) → re-arm. Timer thread is daemon; any exception in flush is caught and logged.
6. Deferred failure (summary flush fails, no caller to return False to): ERROR log listing every covered
   capture id, `status().ok=False`, and `ALERT_FAILED` per covered capture through the failure sink when set
   (N08). See "Gap" below.
7. Immediate send result: True iff runner returned 0 and stderr has no known suppression text (N16).
   Non-zero / `OSError` / `FileNotFoundError` / `TimeoutExpired` → False, ERROR log with stderr tail (300 ch).
   F6 records `ALERT_FAILED` from the False (N21: F13 does not double-record).
8. Fallback (N22): if osascript fails and `terminal-notifier` is on PATH, try it once; log which was used.
9. `status()`: `ok` = darwin and last attempt did not fail; a later success resets it (N23/N24).
10. Log throttle: failure ERRORs at most one per 10 s (N19); the rest DEBUG with a suppressed count.

## osascript argv (R1-6, N30-N36)

```
["osascript", "-e", SCRIPT, "--", "Crate Capture", subtitle, body]
SCRIPT = 'on run argv\n display notification (item 3 of argv) with title (item 1 of argv) subtitle (item 2 of argv)\nend run'
```
`SCRIPT` is a constant; user text only ever arrives as `argv` items after `--` (verified on this Mac: `--` is
consumed, `-x` arrives as data). No shell, no stdin (`DEVNULL`), output captured, `timeout=5`, child killed and
reaped on timeout (`subprocess.run` does both). Text sanitised: control chars → space, collapsed, capped
(subtitle 120, body 200); empty/None title → "Capture needs review". No sound (A4).

Wording: red subtitle "Capture FAILED: <clip>" / yellow "Needs review: <clip>"; body = first reason's meaning
from `scoring.rules.REASONS` (code if unknown) + "(+n more)" + " · Open the Crate Capture device." No capture
id, no path (N44).

## Edge cases

Concurrency: one `threading.Lock` around state; 50 threads → counts add up (N27). Shutdown flushes once and
cancels the timer; the notifier stays usable (tests build many apps). `kill -9` loses a pending summary:
accepted, documented (A2). Hung osascript blocks the caller ≤ 5 s (the ack handler calls `raise_alert`
inline; bounded by the timeout, N25).

## Gap I will flag (not fix, per the edit limit)

Deferred summary failures reach `ALERT_FAILED` in `last_errors` only if `alerts.set_failure_sink(ctx.record_error)`
is wired in `create_app` (one more line in app.py). Without it they are still visible: ERROR log +
`/status.alerts.ok=false` + `last_failure_at`. Leader decides.

## Tests (unit/alerts, CI, no real osascript)

N01-N09 coalescing (fake clock + scheduler), N10-N16 runner results, N17/N18/N24 `/status.alerts` (integ via
TestClient), N20/N21 via F6 path, N22 fallback, N23 recovery, N27 50 threads, N28 runner kwargs, N30-N36
argv/injection (constant script for a hostile title corpus), N40-N44 levels/wording, N70/N72/N73/N74/N75
contract, shutdown flush. `mac` marker: one real osascript run with a hostile title (canary file not created),
local only.

## Bench

On this Mac: `alerts.send_test()` once (real banner) + one hostile-title run; record banner seen / permission
prompt. Timing of one osascript call. No system setting changed.
