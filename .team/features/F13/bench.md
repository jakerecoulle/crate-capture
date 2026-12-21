# F13 bench (2026-12-21, user's Mac, macOS Darwin 25.5, arm64)

| Check | Command | Result |
|---|---|---|
| Real test banner (A6) | `uv run python -c "from crate_capture import alerts; print(alerts.send_test())"` | `True`, osascript rc 0, stderr empty, **90 ms**. `status()` = `{ok: true, last_failure_at: null}` |
| Second raw osascript call | `_subprocess_runner(TEST_MESSAGE.osascript_argv(), 5)` | rc 0, 71 ms |
| Hostile title, real osascript (N32/N36) | `uv run pytest -m mac tests/unit/alerts/test_alerts_mac.py` | pass, 0.7 s; canary file **not** created; Björk/quotes/backslash/`do shell script`/backticks passed as data |
| `--` handling (N33) | `osascript -e 'on run argv …' -- '-x'` | `-x` arrives as argv item 1; `--` consumed |
| Unit + integ | `uv run pytest tests/unit/alerts` | 77 pass (CI-safe, fake runner) |
| Full suite | `make test` | see PR / CI |

## Was the banner seen?

**Not visually confirmed by me.** osascript returned 0 with empty stderr and no permission dialog was reported
by the command. I did not take a screenshot (it would take over the user's screen) and changed **no system
setting**. macOS shows osascript banners as "Script Editor"; if Script Editor notifications are off, osascript
still exits 0 and nothing appears (test plan N63). **Action for the user:** run `send_test()` (or F15's
`crate-capture alert-test`) and confirm the banner by eye. N61 (from the launchd job) stays for F15/F20.

## Known limits

- Hung osascript blocks the caller up to 5 s (the ack handler calls `raise_alert` inline). Measured: test N25.
- A failed *summary* is visible as ERROR log + `/status.alerts.ok=false`, but lands in `last_errors` as
  `ALERT_FAILED` only if `alerts.set_failure_sink(ctx.record_error)` is wired in app.py (one extra line; not done,
  per the edit limit).
- `kill -9` with a pending summary loses that summary (A2, accepted).
- `status.v1.json` does not yet describe the new `alerts` field (allowed: no `additionalProperties: false`).
