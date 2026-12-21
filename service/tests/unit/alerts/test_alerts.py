"""F13 alerts unit tests (test-plan N01-N44, N70-N75). Fake runner, fake clock, fake scheduler: no wall time,
no real osascript."""

from __future__ import annotations

import logging
import subprocess
import sys
import threading
import time

import pytest

from crate_capture import alerts
from crate_capture.alerts import OSASCRIPT, SCRIPT, Notifier


class Runner:
    def __init__(self, rc: int = 0, err: str = "", exc: BaseException | None = None):
        self.rc, self.err, self.exc = rc, err, exc
        self.calls: list[list[str]] = []
        self.lock = threading.Lock()

    def __call__(self, argv, timeout):
        with self.lock:
            self.calls.append(list(argv))
        assert isinstance(argv, list) and timeout == alerts.TIMEOUT_S
        if self.exc is not None:
            raise self.exc
        return self.rc, self.err

    def texts(self, i: int = -1) -> tuple[str, str, str]:
        a = self.calls[i]
        return a[-3], a[-2], a[-1]


class Clock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


class Sched:
    """Fake ``schedule``: records timers; ``fire()`` runs the due ones (by fake time)."""

    def __init__(self, clock: Clock):
        self.clock = clock
        self.timers: list[list] = []  # [due, fn, cancelled]

    def __call__(self, delay, fn):
        t = [self.clock.t + delay, fn, False]
        self.timers.append(t)

        def cancel():
            t[2] = True

        return cancel

    @property
    def live(self):
        return [t for t in self.timers if not t[2]]

    def advance(self, s: float) -> None:
        """Move time forward, firing each due timer at its own due time (in order)."""
        end = self.clock.t + s
        while True:
            due = sorted((t for t in self.timers if not t[2] and t[0] <= end), key=lambda t: t[0])
            if not due:
                break
            t = due[0]
            self.clock.t = max(self.clock.t, t[0])
            t[2] = True
            t[1]()
        self.clock.t = end


def make(rc=0, err="", exc=None, platform="darwin", which=lambda _n: None):
    clock = Clock()
    sched = Sched(clock)
    runner = Runner(rc, err, exc)
    n = Notifier(
        runner, clock=clock, wall=lambda: 1_800_000_000.0, platform=platform, schedule=sched, which=which
    )
    return n, runner, sched


def y(n: Notifier, cid: str = "c1", title: str = "Artist - Title", reasons=("AUDIO_SHORT",)):
    return n.notify(capture_id=cid, level="yellow", reasons=list(reasons), title=title)


def r(n: Notifier, cid: str = "r1", title: str = "Red clip", reasons=("ANALYSIS_FAILED",)):
    return n.notify(capture_id=cid, level="red", reasons=list(reasons), title=title)


# -- A. coalescing ------------------------------------------------------------------------------------------


def test_n01_one_yellow_immediate():
    n, run, _ = make()
    assert y(n, title="Björk - Hyperballad") is True
    assert len(run.calls) == 1
    title, sub, body = run.texts()
    assert sub == "Björk - Hyperballad"
    assert "needs review" in title.lower()
    assert "Active audio under 30 s" in body  # registry meaning, not the raw code (N43)
    assert "Crate Capture device" in body


def test_n02_burst_red_immediate_yellow_coalesced():
    n, run, sched = make()
    assert y(n, "c1") is True  # t=0 immediate
    sched.advance(3)
    assert r(n, "r1") is True  # t=3: red is never merged (A7)
    sched.advance(3)
    assert y(n, "c2", title="Second") is True  # t=6: covered by a pending summary
    assert len(run.calls) == 2 and n.pending_count() == 1
    sched.advance(3.9)  # t=9.9 < last yellow (0) + 10; the red does not move the window (S1)
    assert len(run.calls) == 2
    sched.advance(0.2)  # t=10.1
    assert len(run.calls) == 3 and n.pending_count() == 0
    assert run.texts()[1] == "Second"  # one pending capture gets its own banner


def test_n03_n05_burst_of_20_gives_one_summary_with_exact_count():
    n, run, sched = make()
    for i in range(20):
        assert y(n, f"c{i}", title=f"T{i}") is True
        sched.advance(0.05)
    assert len(run.calls) == 1
    sched.advance(60)
    assert len(run.calls) == 2
    title, sub, body = run.texts()
    assert sub == "19 captures need review"
    assert "T1; T2; T3; +16 more" in body
    sched.advance(60)
    assert len(run.calls) == 2  # no third notification


def test_n04_two_bursts_each_get_immediate_and_summary():
    n, run, sched = make()
    for burst in range(2):
        for i in range(3):
            y(n, f"b{burst}c{i}")
            sched.advance(0.1)
        sched.advance(30)
    subs = [a[-2] for a in run.calls]
    assert len(run.calls) == 4
    assert subs[1] == subs[3] == "2 captures need review"


def test_n06_summary_fires_from_timer_without_another_notify():
    n, run, sched = make()
    y(n, "a")
    y(n, "b")
    y(n, "c")
    assert len(sched.live) == 1  # one timer armed, not one per capture
    sched.advance(10)
    assert len(run.calls) == 2 and run.texts()[1] == "2 captures need review"


def test_timer_firing_early_rearms():
    n, run, sched = make()
    y(n, "a")
    y(n, "b")
    t = sched.live[0]
    t[2] = True
    t[1]()  # fires at t=0, too early
    assert len(run.calls) == 1 and n.pending_count() == 1 and len(sched.live) == 1
    sched.advance(10)
    assert len(run.calls) == 2


def test_n07_shutdown_flushes_pending_and_cancels_timer():
    n, run, sched = make()
    y(n, "a")
    y(n, "b")
    y(n, "c")
    n.shutdown()
    assert len(run.calls) == 2 and run.texts()[1] == "2 captures need review"
    assert not sched.live
    n.shutdown()  # idempotent
    assert len(run.calls) == 2
    # still usable afterwards (a new app in the same process)
    sched.advance(20)
    assert y(n, "d") is True and len(run.calls) == 3


def test_n08_failed_summary_reports_every_covered_capture(caplog):
    n, run, sched = make()
    sink = []
    n.sink = lambda code, msg, cid: sink.append((code, cid, msg))
    assert y(n, "a") is True
    run.rc, run.err = 1, "execution error: boom"
    assert y(n, "b") is True and y(n, "c") is True  # covered by the pending summary
    with caplog.at_level(logging.ERROR, logger="crate_capture.alerts"):
        sched.advance(10)
    assert [(c, cid) for c, cid, _ in sink] == [("ALERT_FAILED", "b"), ("ALERT_FAILED", "c")]
    assert "boom" in sink[0][2]
    assert n.status()["ok"] is False
    rec = [x for x in caplog.records if x.levelno == logging.ERROR]
    assert rec and rec[0].capture_ids == ["b", "c"] and rec[0].deferred is True


def test_n08_failed_summary_without_sink_is_still_visible(caplog):
    n, run, sched = make()
    y(n, "a")
    run.rc = 1
    y(n, "b")
    with caplog.at_level(logging.ERROR, logger="crate_capture.alerts"):
        sched.advance(10)
    assert any(x.levelno == logging.ERROR for x in caplog.records)
    assert n.status() == {"ok": False, "last_failure_at": "2027-01-15T08:00:00.000Z"}


def test_sink_exception_is_contained():
    n, run, sched = make()
    n.sink = lambda *a: 1 / 0
    y(n, "a")
    run.rc = 1
    y(n, "b")
    sched.advance(10)  # no exception escapes the timer


def test_timer_crash_is_logged_not_silent(caplog):
    n, run, sched = make()
    y(n, "a")
    y(n, "b")
    n._deliver = lambda *a, **k: 1 / 0  # type: ignore[method-assign]
    with caplog.at_level(logging.ERROR, logger="crate_capture.alerts"):
        sched.advance(10)
    assert any("flush crashed" in x.message for x in caplog.records)


def test_window_after_summary_still_coalesces():
    n, run, sched = make()
    y(n, "a")
    y(n, "b")
    sched.advance(10)  # summary at t=10 reserves the window
    y(n, "c")
    assert len(run.calls) == 2 and n.pending_count() == 1
    sched.advance(10)
    assert len(run.calls) == 3


# -- B. runner results --------------------------------------------------------------------------------------


def test_n10_rc0_true():
    n, run, _ = make()
    assert r(n) is True and n.status()["ok"] is True and n.sent == 1


@pytest.mark.parametrize(
    "kw,needle",
    [
        ({"rc": 1, "err": "execution error: x (-2700)"}, "exit 1"),
        ({"exc": FileNotFoundError(2, "No such file", "osascript")}, "FileNotFoundError"),
        ({"exc": PermissionError(13, "denied")}, "PermissionError"),
        ({"exc": OSError(5, "io")}, "OSError"),
        ({"exc": subprocess.TimeoutExpired(["osascript"], 5)}, "timed out"),
        ({"rc": 0, "err": "Notifications are not allowed for this application"}, "suppressed"),
        ({"exc": RuntimeError("broken runner")}, "RuntimeError"),
    ],
)
def test_n11_n16_failures_return_false_and_log(kw, needle, caplog):
    n, run, _ = make(**kw)
    with caplog.at_level(logging.ERROR, logger="crate_capture.alerts"):
        assert r(n) is False
    rec = [x for x in caplog.records if x.levelno == logging.ERROR]
    assert len(rec) == 1 and needle in rec[0].detail and rec[0].capture_ids == ["r1"]
    assert n.status()["ok"] is False and n.status()["last_failure_at"] is not None


def test_n11_stderr_tail_capped():
    n, run, _ = make(rc=1, err="x" * 5000)
    seen = {}
    n._failed = lambda detail, ids, deferred: seen.update(d=detail)  # type: ignore[method-assign]
    r(n)
    assert len(seen["d"]) <= 320


def test_n21_immediate_failure_not_recorded_by_f13():
    n, run, _ = make(rc=1)
    sink = []
    n.sink = lambda *a: sink.append(a)
    assert r(n) is False
    assert sink == []  # F6's raise_alert records it from the False


def test_n15_not_darwin_false_and_warns_once(caplog):
    n, run, _ = make(platform="linux")
    with caplog.at_level(logging.DEBUG, logger="crate_capture.alerts"):
        assert r(n) is False
        assert y(n) is False
        assert n.send_test() is False
    assert run.calls == []
    warns = [x for x in caplog.records if x.levelno == logging.WARNING]
    assert len(warns) == 1 and "NOT notified" in warns[0].message
    assert n.status()["ok"] is False
    assert n.notify(capture_id="g", level="green", reasons=[], title="x") is True


def test_n22_fallback_terminal_notifier():
    n, run, _ = make(which=lambda name: "/opt/homebrew/bin/terminal-notifier")
    calls = []

    def runner(argv, timeout):
        calls.append(argv)
        return (1, "osascript broke") if argv[0] == OSASCRIPT else (0, "")

    n.runner = runner
    assert r(n, title="-x clip") is True
    assert [a[0] for a in calls] == [OSASCRIPT, "/opt/homebrew/bin/terminal-notifier"]
    tn = calls[1]
    assert tn[tn.index("-subtitle") + 1] == "\u200b-x clip"  # S3: never read as an option


def test_n22_fallback_both_fail():
    n, run, _ = make(rc=1, which=lambda name: "/usr/local/bin/terminal-notifier")
    assert r(n) is False and len(run.calls) == 2


def test_n22_no_fallback_when_not_installed():
    n, run, _ = make(rc=1)
    assert r(n) is False and len(run.calls) == 1


def test_n23_recovery_resets_ok():
    n, run, sched = make(rc=1)
    assert r(n) is False and n.status()["ok"] is False
    run.rc = 0
    assert r(n, "r2") is True
    st = n.status()
    assert st["ok"] is True and st["last_failure_at"] is not None  # history kept, flag cleared


def test_n19_error_logs_throttled(caplog):
    n, run, sched = make(rc=1)
    with caplog.at_level(logging.DEBUG, logger="crate_capture.alerts"):
        for i in range(5):
            r(n, f"r{i}")
        sched.advance(61)  # past the red burst window, so r9 is sent at once
        r(n, "r9")
    errors = [x for x in caplog.records if x.levelno == logging.ERROR]
    assert len(errors) == 2 and errors[1].suppressed_logs == 4


def test_n28_default_runner_kills_on_timeout():
    if sys.platform == "win32":  # pragma: no cover
        return
    t0 = time.monotonic()
    with pytest.raises(subprocess.TimeoutExpired):
        alerts._subprocess_runner(["sleep", "30"], 0.3)
    assert time.monotonic() - t0 < 3


def test_n28_default_runner_arguments(monkeypatch):
    seen = {}

    class P:
        returncode, stderr = 0, ""

    def fake_run(argv, **kw):
        seen.update(kw, argv=argv)
        return P()

    monkeypatch.setattr(alerts.subprocess, "run", fake_run)
    monkeypatch.setenv("SECRET_TOKEN", "x")
    assert alerts._subprocess_runner(["osascript", "-e", "x"], 5) == (0, "")
    assert seen["stdin"] is subprocess.DEVNULL and seen["capture_output"] is True
    assert seen["timeout"] == 5 and "shell" not in seen and isinstance(seen["argv"], list)
    assert "SECRET_TOKEN" not in seen["env"]


def test_n25_hung_runner_bounded_by_timeout():
    n, run, _ = make()

    def hung(argv, timeout):
        return alerts._subprocess_runner(["sleep", "30"], 0.3)

    n.runner = hung
    t0 = time.monotonic()
    assert r(n) is False
    assert time.monotonic() - t0 < 3


# -- C. concurrency -----------------------------------------------------------------------------------------


def test_n27_fifty_threads_counts_add_up():
    n, run, sched = make()
    results = []
    lock = threading.Lock()

    def go(i):
        ok = y(n, f"c{i}")
        with lock:
            results.append(ok)

    ts = [threading.Thread(target=go, args=(i,)) for i in range(50)]
    for t in ts:
        t.start()
    for t in ts:
        t.join()
    assert all(results) and len(results) == 50
    assert len(run.calls) + n.pending_count() == 50 and len(run.calls) == 1
    sched.advance(10)
    assert run.calls[-1][-2] == "49 captures need review"


# -- D. argv and injection ----------------------------------------------------------------------------------

HOSTILE = [
    'Artist "quote" – Title',
    'a\\b"c',
    "line1\nline2\rline3",
    '"; do shell script "touch /tmp/pwned" --',
    "`touch /tmp/pwned` $(touch /tmp/pwned)",
    "100% %s %n",
    "🎛️ Jazz 🎷",
    "مرحبا עברית",
    "x" * 2048,
    "-e",
    "--",
    "-l JavaScript",
    "\u202eevil\u202c",
]


@pytest.mark.parametrize("title", HOSTILE)
def test_n30_n33_constant_script_and_argv(title):
    n, run, _ = make()
    r(n, title=title, reasons=[title])
    argv = run.calls[0]
    assert argv[:5] == [OSASCRIPT, "-e", SCRIPT, "--", argv[4]]
    assert argv[4].startswith("Crate Capture")  # first positional is constant: never parsed as an option
    assert len(argv) == 7
    sub, body = argv[5], argv[6]
    assert "\n" not in sub + body and "\r" not in sub + body
    assert "\u202e" not in sub
    assert len(sub) <= alerts.SUBTITLE_MAX and len(body) <= alerts.BODY_MAX
    sub.encode("utf-8")
    body.encode("utf-8")


def test_n31_script_never_contains_user_text():
    n, run, _ = make()
    for i, t in enumerate(HOSTILE):
        r(n, f"r{i}", title=t)
    assert {a[2] for a in run.calls} == {SCRIPT}


@pytest.mark.parametrize("title", ["", None, "   ", "\x00\x01\x1f", "\n\t"])
def test_n34_empty_titles_fall_back(title):
    n, run, _ = make()
    assert r(n, title=title) is True
    assert run.texts()[1] == alerts.FALLBACK_TITLE


def test_n35_long_and_odd_reasons():
    n, run, _ = make()
    reasons = [f"CODE_{i}" for i in range(30)]
    y(n, reasons=reasons)
    body = run.texts()[2]
    assert len(body) <= alerts.BODY_MAX and "(+29 more)" in body and body.startswith("CODE_0")


@pytest.mark.parametrize("reasons", [[], None, ["", "\n"]])
def test_n35_no_reasons_never_empty(reasons):
    n, run, _ = make()
    n.notify(capture_id="c", level="yellow", reasons=reasons, title="t")
    assert run.texts()[2].startswith("Needs review")


def test_n36_unicode_roundtrip():
    n, run, _ = make()
    y(n, title="Björk – Hyperballad")
    y(n, "c2", title="坂本龍一 - 戦場のメリークリスマス")
    n.shutdown()
    assert run.texts(0)[1] == "Björk – Hyperballad"
    assert run.texts(1)[1] == "坂本龍一 - 戦場のメリークリスマス"


# -- E. levels and content ----------------------------------------------------------------------------------


def test_n40_green_no_call():
    n, run, _ = make()
    assert n.notify(capture_id="g", level="green", reasons=[], title="x") is True
    assert run.calls == []


def test_n41_red_and_yellow_differ_no_sound():
    n, run, sched = make()
    r(n)
    sched.advance(20)
    y(n)
    red_title, yellow_title = run.calls[0][4], run.calls[1][4]
    assert red_title != yellow_title and "RED" in red_title
    assert "sound" not in SCRIPT  # A4


@pytest.mark.parametrize("level", ["purple", None, "", "GREEN", "Yellow"])
def test_n42_unknown_level_alerts_as_red(level, caplog):
    n, run, sched = make()
    y(n, "first")  # window busy: a red-treated unknown still goes out at once
    with caplog.at_level(logging.WARNING, logger="crate_capture.alerts"):
        assert n.notify(capture_id="u", level=level, reasons=["X"], title="t") is True
    assert len(run.calls) == 2 and "RED" in run.calls[1][4]
    assert any("unknown alert level" in x.message for x in caplog.records)


def test_n44_no_capture_id_or_path_in_text():
    n, run, _ = make()
    cid = "0193e9f0-0000-7000-8000-000000000001"
    r(n, cid, title="Clip")
    assert all(cid not in s and "/Users" not in s for s in run.calls[0][4:])


def test_send_test_bypasses_window():
    n, run, _ = make()
    y(n)
    assert n.send_test() is True
    assert len(run.calls) == 2 and run.calls[1][4].endswith(": test")
    assert n.pending_count() == 0


# -- H. contract --------------------------------------------------------------------------------------------


def test_n70_signature_and_module_api():
    import inspect

    sig = inspect.signature(alerts.notify)
    assert list(sig.parameters) == ["capture_id", "level", "reasons", "title"]
    assert all(p.kind is p.KEYWORD_ONLY for p in sig.parameters.values())
    assert sig.return_annotation in (bool, "bool")
    for name in ("IMPLEMENTED", "set_runner", "send_test", "status", "shutdown", "set_failure_sink"):
        assert hasattr(alerts, name)


def test_n70_implemented_matches_platform():
    code = "import sys, crate_capture.alerts as a; assert a.IMPLEMENTED is (sys.platform == 'darwin')"
    subprocess.run([sys.executable, "-c", code], check=True)


def test_n74_import_has_no_side_effects():
    code = (
        "import subprocess, threading\n"
        "calls = []\n"
        "subprocess.run = lambda *a, **k: calls.append(a)\n"
        "n0 = threading.active_count()\n"
        "import crate_capture.alerts\n"
        "assert calls == [] and threading.active_count() == n0, (calls, threading.active_count())\n"
    )
    subprocess.run([sys.executable, "-c", code], check=True)


def test_module_seams_route_to_notifier():
    run = Runner()
    alerts.reset(runner=run, platform="darwin", which=lambda _n: None)
    assert alerts.notify(capture_id="x", level="red", reasons=["X"], title="t") is True
    run2 = Runner(rc=1)
    alerts.set_runner(run2)
    assert alerts.send_test() is False and len(run2.calls) == 1
    assert alerts.status()["ok"] is False
    alerts.set_runner(None)
    assert alerts.notifier().runner is alerts._subprocess_runner


def test_n75_real_timer_thread_flushes_and_stops():
    run = Runner()
    n = Notifier(run, platform="darwin", window_s=0.2, which=lambda _n: None)
    y(n, "a")
    y(n, "b")
    deadline = time.monotonic() + 3
    while len(run.calls) < 2 and time.monotonic() < deadline:
        time.sleep(0.02)
    assert len(run.calls) == 2
    y(n, "c")  # arms a new real timer
    n.shutdown()  # flushes c now and cancels the timer
    assert len(run.calls) == 3
    time.sleep(0.4)
    assert len(run.calls) == 3
    assert not [t for t in threading.enumerate() if t.name == "alerts-summary" and t.is_alive()]


# -- review fixes S1-S4 -------------------------------------------------------------------------------------


def test_s1_reds_every_9s_never_starve_the_yellow_summary():
    n, run, sched = make()
    y(n, "y0")  # t=0 immediate
    sched.advance(1)
    assert y(n, "y1", title="Pending") is True  # t=1 pending, hard deadline t=10
    for _ in range(29):  # the review's repro: a red every 9 s for 261 s
        sched.advance(9)
        assert r(n) is True
    assert n.pending_count("yellow") == 0
    n.shutdown()
    subs = [a[5] for a in run.calls]
    assert subs.count("Pending") == 1
    assert _red_covered(run) == 29  # every red announced, alone or in a "N more red captures" banner


def test_s1_summary_deadline_fixed_from_first_pending():
    n, run, sched = make()
    y(n, "y0")  # t=0
    sched.advance(2)
    y(n, "y1")  # t=2 pending; deadline = 0 + 10
    sent_at = None
    for _ in range(8):  # t=3..10: reds and yellows never extend it
        sched.advance(1)
        if sent_at is None and n.pending_count("yellow") == 0:
            sent_at = sched.clock.t
        r(n)
        y(n, "yx")
    assert sent_at == 1010.0  # exactly first yellow (t=1000) + 10 s
    assert any(a[5].endswith("captures need review") for a in run.calls)


def test_s2_shutdown_waits_for_inflight_summary_failure():
    gate, entered = threading.Event(), threading.Event()
    sink: list[str] = []

    def runner(argv, timeout):
        if argv[5].endswith("need review"):
            entered.set()
            gate.wait(5)
            return 1, "boom"
        return 0, ""

    n = Notifier(runner, platform="darwin", window_s=0.05, which=lambda _n: None)
    n.sink = lambda code, msg, cid: sink.append(cid)
    y(n, "a")
    y(n, "b")
    y(n, "c")
    assert entered.wait(3)  # the timer thread is inside osascript
    done = threading.Event()
    seen_at_return: list[list[str]] = []

    def stop():
        n.shutdown()
        seen_at_return.append(list(sink))
        done.set()

    threading.Thread(target=stop).start()
    assert not done.wait(0.2)  # shutdown waits for the in-flight summary
    gate.set()
    assert done.wait(3)
    assert seen_at_return == [["b", "c"]]  # recorded before shutdown returned
    assert n.sink is None


def test_s2_shutdown_wait_is_bounded(caplog):
    gate = threading.Event()

    def runner(argv, timeout):
        if argv[5].endswith("need review"):
            gate.wait(5)
        return 0, ""

    n = Notifier(runner, platform="darwin", window_s=0.05, which=lambda _n: None)
    y(n, "a")
    y(n, "b")
    y(n, "c")
    time.sleep(0.2)
    t0 = time.monotonic()
    with caplog.at_level(logging.ERROR, logger="crate_capture.alerts"):
        n.shutdown(wait_s=0.2)
    assert time.monotonic() - t0 < 1
    assert any("still sending" in x.message for x in caplog.records)
    gate.set()


def test_n1_send_pending_crash_reports_capture_ids():
    n, run, sched = make()
    sink = []
    n.sink = lambda code, msg, cid: sink.append(cid)
    y(n, "a")
    y(n, "b")
    y(n, "c")
    n._deliver = lambda *a, **k: 1 / 0  # type: ignore[method-assign]
    sched.advance(10)
    assert sink == ["b", "c"] and n.status()["ok"] is False


@pytest.mark.parametrize("title", ["-execute", "-open", "(a, b)", "{x = 1;}", '"q"', "<plist/>"])
def test_s3_terminal_notifier_values_neutralised(title):
    m = alerts.capture_message("red", title, [title])
    argv = m.terminal_notifier_argv("/opt/homebrew/bin/terminal-notifier")
    sub = argv[argv.index("-subtitle") + 1]
    assert sub == "\u200b" + title
    values = argv[2::2]
    assert all(v[:1] not in '-({"<' for v in values)
    assert argv[1::2] == ["-title", "-subtitle", "-message"]


def test_s3_plain_values_untouched():
    m = alerts.Message("Crate Capture: test", "Björk", "ok")
    assert m.terminal_notifier_argv("tn")[2:] == [
        "Crate Capture: test",
        "-subtitle",
        "Björk",
        "-message",
        "ok",
    ]


def test_s4_mac_tests_are_opt_in(pytester_or_subprocess=None):
    """A bare ``pytest`` on the Mac deselects the real-osascript test; ``-m mac`` selects it."""
    base = [sys.executable, "-m", "pytest", "--collect-only", "-q", "tests/unit/alerts/test_alerts_mac.py"]
    bare = subprocess.run(base, capture_output=True, text=True)
    assert "1 deselected" in bare.stdout and "test_n32" not in bare.stdout.split("deselected")[0]
    opted = subprocess.run([*base, "-m", "mac"], capture_output=True, text=True)
    assert "test_n32_n36_real_osascript" in opted.stdout


# -- N2 ruling: red bursts and system reds -------------------------------------------------------------------


def _red_covered(run) -> int:
    total = 0
    for a in run.calls:
        if "RED" not in a[4]:
            continue
        total += int(a[5].split()[0]) if a[5].endswith("more red captures") else 1
    return total


def test_n2_first_five_reds_immediate_rest_merged_after_10s():
    n, run, sched = make()
    for i in range(8):
        assert r(n, f"r{i}", title=f"R{i}") is True
        sched.advance(1)
    assert len(run.calls) == 5 and n.pending_count("red") == 3  # 6th-8th wait, none dropped
    sched.advance(10 - 3 - 0.01)  # 6th arrived at t=5; its banner is due at t=15
    assert len(run.calls) == 5
    sched.advance(0.02)
    assert len(run.calls) == 6
    title, sub, body = run.texts()
    assert "RED" in title and sub == "3 more red captures" and "R5; R6; R7" in body
    assert _red_covered(run) == 8


def test_n2_red_burst_never_merges_with_yellow_and_window_slides():
    n, run, sched = make()
    for i in range(6):
        r(n, f"r{i}")
    y(n, "y0")  # yellow still immediate: separate channel
    assert len(run.calls) == 6 and n.pending_count("red") == 1
    sched.advance(10)
    assert run.calls[-1][5] == "Red clip"  # one pending red gets its own banner
    sched.advance(51)  # the first five fell out of the 60 s window
    r(n, "late")
    assert len(run.calls) == 8 and n.pending_count() == 0


def test_n2_red_summary_failure_reports_every_capture():
    n, run, sched = make()
    sink = []
    n.sink = lambda code, msg, cid: sink.append(cid)
    for i in range(5):
        r(n, f"r{i}")
    run.rc = 1
    r(n, "r5")
    r(n, "r6")
    sched.advance(10)
    assert sink == ["r5", "r6"]


def test_n2_shutdown_flushes_pending_reds():
    n, run, sched = make()
    for i in range(7):
        r(n, f"r{i}")
    n.shutdown()
    assert _red_covered(run) == 7 and n.pending_count() == 0


def test_n2_system_red_deduplicated_60s_by_code():
    n, run, sched = make()
    assert n.notify_system("SERVICE_UNREACHABLE", "Service down") is True
    sched.advance(30)
    assert n.notify_system("SERVICE_UNREACHABLE", "Service down") is True  # duplicate
    assert n.notify_system("DISK_FULL", "Disk full") is True  # other code: sent
    assert len(run.calls) == 2
    sched.advance(30.1)
    assert n.notify_system("SERVICE_UNREACHABLE") is True
    assert len(run.calls) == 3 and run.texts()[1] == "SERVICE_UNREACHABLE"


def test_n2_system_red_failure_not_deduplicated():
    n, run, sched = make(rc=1)
    assert n.notify_system("SERVICE_UNREACHABLE") is False
    run.rc = 0
    assert n.notify_system("SERVICE_UNREACHABLE") is True  # retried at once, not swallowed
    assert len(run.calls) == 2


def test_n2_capture_reds_never_deduplicated():
    n, run, sched = make()
    for i in range(3):
        r(n, f"r{i}", reasons=["ANALYSIS_FAILED"])
    assert len(run.calls) == 3


def test_n2_notify_without_capture_id_is_a_system_red():
    n, run, sched = make()
    assert n.notify(capture_id="", level="red", reasons=["SERVICE_UNREACHABLE"], title="down") is True
    assert n.notify(capture_id="", level="red", reasons=["SERVICE_UNREACHABLE"], title="down") is True
    assert len(run.calls) == 1 and run.texts()[1] == "SERVICE_UNREACHABLE"
    assert alerts.notify_system is not None
