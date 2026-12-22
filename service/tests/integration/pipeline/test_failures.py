"""F12 failure paths with the real child (test plan sections E, F, G, H alerts): R1-5, R1-6, R1-7, R1-10."""

from __future__ import annotations

import os
import time
from pathlib import Path

import pytest
from f12_helpers import app_client, capture, clicks, events_for, pipeline, post, run_capture, wait_final
from unit.api.helpers import config_for

from crate_capture import alerts, events
from crate_capture.store import captures as cap

FAIL_NAME = "?? BPM !"  # M1: features.key off (T17 name without the key part)


def _good():
    y, _ = clicks(60)
    return capture(y, (10.0, 50.0), tracks=[(0.0, "a")])


def _poison():
    y, _ = clicks(60, amp=0.95)
    return capture(y, (10.0, 50.0), tracks=[(0.0, "p")])


def _errors(c, code: str | None = None) -> list[tuple]:
    with c.app.state.ctx.store.read() as conn:
        rows = conn.execute("SELECT code, message, capture_id FROM errors ORDER BY id").fetchall()
    return [tuple(r) for r in rows if code is None or r[0] == code]


def _alive(pid: int | None) -> bool:
    if pid is None:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    try:  # a zombie still answers kill(0); reap check via /proc-less waitpid is not ours to do
        return os.waitpid(pid, os.WNOHANG) == (0, 0)
    except ChildProcessError:
        return True


@pytest.fixture
def notified(monkeypatch):
    calls: list[dict] = []

    def notify(**kw):
        calls.append(kw)
        return True

    monkeypatch.setattr(alerts, "notify", notify)
    return calls


# --- E. estimator failures (R1-5) --------------------------------------------------------------------------


@pytest.mark.parametrize(
    "args,dim,code",
    [
        ({"raise_beat": True}, "bpm", "MODEL_FALLBACK"),
        ({"raise_key": True}, "key", "MODEL_FALLBACK"),
    ],
    ids=["T23-beat", "T24-key"],
)
def test_t23_t24_one_model_raises_never_green(home, args, dim, code):
    # key is checked with features.key on: the key path stays live behind the flag (M1)
    with app_client(home, pipeline(models_args=args), cfg=config_for(home, features_key=True)) as c:
        meta, audio = _good()
        r = run_capture(c, meta, audio)["result"]
    assert r["level"] != "green" and code in r[dim]["reasons"]


def test_m1_key_model_raises_key_off_bpm_decides(home):
    """features.key off (MVP): a failing key model is recorded but never changes the clip."""
    with app_client(home, pipeline(models_args={"raise_key": True})) as c:
        meta, audio = _good()
        r = run_capture(c, meta, audio)["result"]
    assert r["key"]["enabled"] is False and "MODEL_FALLBACK" in r["key"]["reasons"]
    assert r["level"] == "green" and "·" not in r["display"]["clip_name"]


def test_t25_both_tempo_estimators_raise(home):
    with app_client(home, pipeline(models_args={"raise_beat": True, "raise_rhythm": True})) as c:
        meta, audio = _good()
        body = run_capture(c, meta, audio)
        assert len(events_for(c)) == 1
    r = body["result"]
    assert r["level"] == "red"
    assert {"NO_BEATS", "WARP_UNAVAILABLE"} <= set(r["bpm"]["reasons"])
    assert r["warp"]["mode"] == "none"


@pytest.mark.parametrize("args", [{"nan_beats": True}, {"empty_beats": True}], ids=["nan", "empty"])
def test_t26_nan_or_empty_beats_scored_not_retried(home, args):
    with app_client(home, pipeline(models_args=args)) as c:
        meta, audio = _good()
        body = run_capture(c, meta, audio)
    assert body["attempts"] == 1  # never an exception that burns 3 attempts
    assert body["result"]["level"] in ("yellow", "red") and body["result"]["level"] != "green"


def test_t27_model_prints_to_stdout_and_fd1(home):
    with app_client(home, pipeline(models_args={"print_noise": True})) as c:
        meta, audio = _good()
        body = run_capture(c, meta, audio)
    assert body["attempts"] == 1 and body["result"]["level"] == "green"


def test_t28_every_estimator_gives_nothing(home):
    args = {"raise_beat": True, "raise_rhythm": True, "raise_key": True, "es_key": None}
    with app_client(home, pipeline(models_args=args)) as c, pytest.MonkeyPatch.context() as mp:
        calls: list = []
        mp.setattr(alerts, "notify", lambda **kw: calls.append(kw) or True)
        meta, audio = _good()
        r = run_capture(c, meta, audio)["result"]
    assert r["level"] == "red" and r["bpm"]["level"] == "red" and r["key"]["level"] == "red"
    assert [x["level"] for x in calls] == ["red"]


# --- F. child lifecycle (R1-6, R1-11) ----------------------------------------------------------------------


@pytest.mark.parametrize("crash", ["segv", "sigkill", "exit"])
def test_t29_t32_poison_file_three_attempts_then_red(home, notified, crash):
    pipe = pipeline(models_args={"crash": crash, "trigger_peak": 0.7})
    with app_client(home, pipe) as c:
        meta, audio = _poison()
        body = run_capture(c, meta, audio)
        assert body["state"] == "delivering" and body["attempts"] == 3
        r = body["result"]
        assert r["level"] == "red" and "ANALYSIS_FAILED" in r["system"]["reasons"]
        assert r["display"]["clip_name"] == FAIL_NAME
        assert body["last_error"]["code"] == "ANALYSIS_FAILED"
        fails = _errors(c, "ANALYSIS_ATTEMPT_FAILED")
        assert len(fails) == 3
        if crash == "sigkill":
            assert "-9" in fails[0][1]  # T32: OOM-kill shape is visible in last_errors
        assert [e["capture_id"] for e in events_for(c)] == [meta["capture_id"]]
        assert notified[-1]["capture_id"] == meta["capture_id"] and notified[-1]["level"] == "red"
        # the clip is still the exact region (A9), so F8 can insert it
        assert Path(events_for(c)[0]["payload"]["clip_path"]).name == "clip.wav"
        # the service is fine: the next capture is analysed normally
        meta2, audio2 = _good()
        assert run_capture(c, meta2, audio2)["result"]["level"] == "green"


def test_t31_hang_killed_and_retried(home):
    pipe = pipeline(models_args={"sleep_s": 30, "trigger_peak": 0.7}, job_timeout_s=1.0)
    with app_client(home, pipe) as c:
        meta, audio = _poison()
        assert post(c, meta, audio).status_code == 202
        pids = set()
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            if pipe._child is not None:
                pids.add(pipe._child.pid)
            if c.get(f"/v1/captures/{meta['capture_id']}").json()["state"] == "delivering":
                break
            time.sleep(0.05)
        body = wait_final(c, meta["capture_id"])
        assert body["attempts"] == 3 and "ANALYSIS_FAILED" in body["result"]["system"]["reasons"]
        assert "timeout" in _errors(c, "ANALYSIS_ATTEMPT_FAILED")[0][1]
        time.sleep(0.2)
        current = pipe._child.pid if pipe._child else None
        assert not any(_alive(p) for p in pids - {current})  # killed, reaped: no zombie


@pytest.mark.parametrize("fault", ["garbage", "exit0", "oversize", "stale"])
def test_t33_t35_bad_replies_are_attempt_failures(home, monkeypatch, fault):
    monkeypatch.setenv("CRATE_CHILD_FAULT", fault)
    with app_client(home, pipeline(job_timeout_s=2.0)) as c:
        meta, audio = _good()
        body = run_capture(c, meta, audio, timeout=60)
        assert body["attempts"] == 3
        assert body["result"]["level"] == "red" and "ANALYSIS_FAILED" in body["result"]["system"]["reasons"]
        assert len(events_for(c)) == 1
        # never a partial result committed: only the failure result exists
        assert body["result"]["signals"] is None


def test_t34_invalid_result_rejected_no_levelless_row(home, monkeypatch):
    import crate_capture.pipeline as pmod

    real = pmod.score
    monkeypatch.setattr(
        pmod, "score", lambda *a, **k: {k2: v for k2, v in real(*a, **k).items() if k2 != "level"}
    )
    with app_client(home, pipeline()) as c:
        meta, audio = _good()
        body = run_capture(c, meta, audio)
        assert body["attempts"] == 3 and body["level"] == "red"
        assert "result rejected" in _errors(c, "ANALYSIS_ATTEMPT_FAILED")[0][1]
        with c.app.state.ctx.store.read() as conn:
            assert (
                conn.execute(
                    "SELECT count(*) FROM captures WHERE result IS NOT NULL AND level IS NULL"
                ).fetchone()[0]
                == 0
            )


def test_t38_stop_mid_job_requeues(home):
    pipe = pipeline(models_args={"sleep_s": 60})
    with app_client(home, pipe) as c:
        meta, audio = _good()
        assert post(c, meta, audio).status_code == 202
        deadline = time.monotonic() + 10
        while c.get(f"/v1/captures/{meta['capture_id']}").json()["state"] != "analyzing":
            assert time.monotonic() < deadline
            time.sleep(0.05)
        time.sleep(0.3)
        pid = pipe._child.pid
        t0 = time.monotonic()
    assert time.monotonic() - t0 < 10
    assert not _alive(pid)
    from unit.api.helpers import IdlePipeline

    with app_client(home, IdlePipeline()) as c:  # type: ignore[arg-type]
        body = c.get(f"/v1/captures/{meta['capture_id']}").json()
        assert body["state"] == "received" and body["attempts"] == 1
        assert not _errors(c, "ANALYSIS_ATTEMPT_FAILED")


def test_t40_models_missing_red_and_loud(home, notified):
    pipe = pipeline(models_args={"boot_error": "beat_this checkpoint missing"})
    with app_client(home, pipe) as c:
        time.sleep(0.5)
        rd = c.get("/v1/ready")
        assert rd.status_code == 503 and not rd.json()["checks"]["models"]["ok"]
        assert "checkpoint missing" in rd.json()["checks"]["models"]["detail"]
        meta, audio = _good()
        t0 = time.monotonic()
        body = run_capture(c, meta, audio, timeout=60)
        assert time.monotonic() - t0 < 60  # A4: red within about a minute
        r = body["result"]
        assert r["level"] == "red" and "ANALYZER_UNAVAILABLE" in r["system"]["reasons"]
        assert r["display"]["clip_name"] == FAIL_NAME
        assert body["attempts"] == 3
        assert notified and notified[-1]["level"] == "red"
        assert Path(events_for(c)[0]["payload"]["clip_path"]).name == "clip.wav"
        codes = [e["code"] for e in c.get("/v1/status").json()["last_errors"]]
        assert "ANALYZER_UNAVAILABLE" in codes


def test_t41_boot_backoff(home, caplog):
    pipe = pipeline(models_args={"boot_error": "corrupt"}, boot_backoff_s=(1.0, 30.0), eager_boot=False)
    with app_client(home, pipe) as c:
        meta, audio = _good()
        t0 = time.monotonic()
        run_capture(c, meta, audio, timeout=60)
        dt = time.monotonic() - t0
    assert pipe.stats["boots"] == 3 and dt >= 3.0  # 1 s then 2 s between boots: <= 1 respawn per second
    loads = [r for r in caplog.records if r.getMessage() == "analysis models failed to load"]
    assert len(loads) == 1  # one ERROR per distinct failure


def test_t42_a14_models_loaded_once_and_recycle(home):
    pipe = pipeline(max_jobs_per_child=4)
    with app_client(home, pipe) as c:
        first_pid = None
        for i in range(6):
            y, _ = clicks(25, first=0.05 * i)
            meta, audio = capture(y, (2.0, 22.0), tracks=[(0.0, f"x{i}")])
            body = run_capture(c, meta, audio)
            assert body["attempts"] == 1
            if i == 0:
                first_pid = pipe._child.pid
                assert pipe._child.info["load_count"] == 1
    assert pipe.stats["boots"] == 2 and pipe.stats["recycles"] == 1
    assert first_pid is not None


# --- G. exactly one final state ----------------------------------------------------------------------------


def test_t46_append_failure_rolls_back(home, monkeypatch):
    real = events.append_insert
    state = {"n": 0}

    def flaky(*a, **k):
        state["n"] += 1
        if state["n"] == 1:
            raise RuntimeError("disk full")
        return real(*a, **k)

    monkeypatch.setattr(events, "append_insert", flaky)
    with app_client(home, pipeline()) as c:
        meta, audio = _good()
        body = run_capture(c, meta, audio)
        assert body["attempts"] == 2 and body["state"] == "delivering"
        assert len(events_for(c)) == 1
        assert "commit failed" in _errors(c, "ANALYSIS_ATTEMPT_FAILED")[0][1]


def test_t50_analysis_file_per_attempt_and_write_failure(home, monkeypatch):
    pipe = pipeline(models_args={"crash": "exit", "trigger_peak": 0.7})
    with app_client(home, pipe) as c:
        lib = c.app.state.ctx.library
        real = lib.write_json

        def failing(dst, *a, **k):
            if Path(dst).name.startswith("analysis-"):
                raise OSError("read-only")
            return real(dst, *a, **k)

        monkeypatch.setattr(lib, "write_json", failing)
        meta, audio = _good()
        body = run_capture(c, meta, audio)
        assert body["state"] == "delivering"  # a failed analysis file write never blocks the commit
        cdir = Path(events_for(c)[0]["payload"]["clip_path"]).parent
        assert not (cdir / "analysis-1.json").exists()
        monkeypatch.setattr(lib, "write_json", real)
        meta2, audio2 = _poison()
        body2 = run_capture(c, meta2, audio2)
        cdir2 = Path(events_for(c)[1]["payload"]["clip_path"]).parent
        assert body2["attempts"] == 3
        assert sorted(p.name for p in cdir2.glob("analysis-*.json")) == ["analysis-3.json"]


# --- H. alerts on every finalisation path (R1-10) ----------------------------------------------------------


def test_t56_t58_alert_once_per_non_green(home, notified):
    with app_client(home, pipeline()) as c:
        y, _ = clicks(60)
        green_meta, green_audio = capture(y, (10.0, 50.0), tracks=[(0.0, "a")])
        yellow_meta, yellow_audio = capture(y, (10.0, 50.0), tracks=[])
        g = run_capture(c, green_meta, green_audio)
        yl = run_capture(c, yellow_meta, yellow_audio)
    assert g["result"]["level"] == "green" and g["needs_review"] is False
    assert yl["result"]["level"] == "yellow"
    assert [(n["capture_id"], n["level"]) for n in notified] == [(yellow_meta["capture_id"], "yellow")]


def test_t57_every_red_path_alerts_once(home, notified):
    pipe = pipeline(models_args={"crash": "exit", "trigger_peak": 0.7})
    with app_client(home, pipe) as c:
        y, _ = clicks(60)
        cases = {}
        m, a = _poison()
        cases["analysis_failed"] = m, a
        m, a = capture(y, (10.0, 50.0), tracks=[(0.0, "a")], health={"peak": 0})
        cases["silent_capture"] = m, a
        m, a = capture(y, (10.0, 40.0), tracks=[(0.0, "a"), (25.0, "b")])
        cases["spans_tracks"] = m, a
        for m, a in cases.values():
            assert post(c, m, a).status_code == 202
        for m, _a in cases.values():
            body = wait_final(c, m["capture_id"])
            assert body["result"]["level"] == "red"
        ids = [m_["capture_id"] for m_, _ in cases.values()]
    reds = [n for n in notified if n["level"] == "red"]
    assert sorted(n["capture_id"] for n in reds) == sorted(ids)


def test_t57_buffer_unreadable_red_and_alert(home, notified):
    from unit.api.helpers import IdlePipeline

    meta, audio = _good()
    with app_client(home, IdlePipeline()) as c:  # type: ignore[arg-type]
        assert post(c, meta, audio).status_code == 202
        with c.app.state.ctx.store.read() as conn:
            cdir = Path(cap.get_row(conn, meta["capture_id"])["dir"])
    (cdir / "buffer.wav").write_bytes(b"RIFF\x00\x00\x00\x00junk")
    with app_client(home, pipeline()) as c:
        body = wait_final(c, meta["capture_id"])
        assert body["result"]["level"] == "red" and "BUFFER_UNREADABLE" in body["result"]["system"]["reasons"]
        assert body["attempts"] == 1
        assert events_for(c)[0]["payload"]["clip_path"].endswith("buffer.wav")  # A9: F8 fails it loudly
    assert [n["level"] for n in notified] == ["red"]


def test_t59_alert_failure_recorded_insert_delivered(home, monkeypatch):
    monkeypatch.setattr(alerts, "notify", lambda **kw: (_ for _ in ()).throw(RuntimeError("osascript")))
    with app_client(home, pipeline()) as c:
        y, _ = clicks(60)
        meta, audio = capture(y, (10.0, 50.0), tracks=[])
        body = run_capture(c, meta, audio)
        assert body["state"] == "delivering" and len(events_for(c)) == 1
        assert _errors(c, "ALERT_FAILED")


def test_s1_models_missing_every_capture_red_fast(home):
    """Review S1: with the models gone, later captures do not each sit out a growing back-off. Four
    captures queued together all end red (ANALYZER_UNAVAILABLE) within a short bound."""
    pipe = pipeline(models_args={"boot_error": "gone"}, boot_backoff_s=(0.5, 30.0), eager_boot=False)
    with app_client(home, pipe) as c:
        metas = []
        for i in range(4):
            y, _ = clicks(25, first=0.05 * i)
            meta, audio = capture(y, (2.0, 22.0), tracks=[(0.0, f"m{i}")])
            assert post(c, meta, audio).status_code == 202
            metas.append(meta)
        t0 = time.monotonic()
        bodies = [wait_final(c, m["capture_id"], timeout=60) for m in metas]
        dt = time.monotonic() - t0
    for b in bodies:
        assert b["result"]["level"] == "red" and "ANALYZER_UNAVAILABLE" in b["result"]["system"]["reasons"]
    assert dt < 20, dt  # before the fix: 0.5+1+2+4+8+16+30+30... s of back-off, over a minute
    assert pipe.stats["boots"] < 8  # boots are still rate-limited by the back-off


def test_s3_recycle_on_rss_cap_is_not_an_attempt(home):
    """Review S3 / A14: a child whose peak RSS passes the cap is recycled after its job; the job counts."""
    pipe = pipeline(max_rss_bytes=1, eager_boot=False)
    with app_client(home, pipe) as c:
        for i in range(2):
            y, _ = clicks(25, first=0.05 * i)
            meta, audio = capture(y, (2.0, 22.0), tracks=[(0.0, f"r{i}")])
            body = run_capture(c, meta, audio)
            assert body["state"] == "delivering" and body["attempts"] == 1  # a recycle is not an attempt
            assert pipe.stats["recycles"] == i + 1 and pipe._child is None  # recycled right after the job
        assert pipe.stats["boots"] == 2 and pipe.stats["jobs"] == 2
