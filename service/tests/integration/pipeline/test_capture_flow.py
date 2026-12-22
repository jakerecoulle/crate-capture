"""F12 capture path with the real child and fake models (test plan sections A-D, G, H; X01, X09).

Every test runs the real pipeline: spawned child, F7 prepare, F4 extract_signals, parent-side F5 scoring.
"""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pytest
import soundfile as sf
from f12_helpers import (
    SR,
    app_client,
    capture,
    clicks,
    events_for,
    pipeline,
    post,
    run_capture,
    wait_final,
)
from hypothesis import HealthCheck, given, settings
from hypothesis import strategies as st

from crate_capture import contracts
from crate_capture.audio.segment import SEGMENTER_VERSION
from crate_capture.golden import snapshot
from crate_capture.pipeline import track_for
from crate_capture.scoring import COLORS, load_thresholds, score
from crate_capture.scoring.rules import REASONS
from crate_capture.worker import child as wchild
from crate_capture.worker import fakes

TH = load_thresholds()


@pytest.fixture(scope="module")
def client(shared_home):
    with app_client(shared_home) as c:
        yield c


def reasons(result: dict) -> set[str]:
    return {r for d in ("bpm", "key", "downbeat", "system") for r in result[d]["reasons"]}


# --- A. time origin (R1-1) -------------------------------------------------------------------------------


@pytest.mark.parametrize("start", [7.13, 0.0, 41.3])
def test_t01_t03_markers_on_clicks_inside_clip(client, start):
    y, times = clicks(150 if start > 40 else 90)
    meta, audio = capture(y, (start, start + 40.0), tracks=[(0.0, "abc")])
    body = run_capture(client, meta, audio)
    r = body["result"]
    assert r["level"] == "green", reasons(r)
    clip = Path(events_for_capture(client, meta["capture_id"])["clip_path"])
    y_clip, sr = sf.read(clip)
    # clicks found in clip.wav itself (not in the buffer): marker 0 (the first downbeat) sits on one
    found = fakes.onsets(y_clip[:, 0], sr)
    truth = np.array([t - start for t in times if start <= t <= start + 40.0])
    m = r["warp"]["markers"]
    assert np.min(np.abs(found - m[0]["sample_time"])) < 0.002
    assert np.min(np.abs(truth - m[0]["sample_time"])) < 0.002
    assert m[0]["sample_time"] < truth[0] + 4 * 0.5 + 0.002  # within the first bar of the clip
    assert abs(m[-1]["sample_time"] - 40.0) < 0.001  # last marker at the clip end (F5 rule)
    assert all(0 <= x["sample_time"] <= 40.0 + 1e-6 for x in m)
    assert r["segment"]["start_s"] <= start  # the segment is wider than the clip: the offset was applied


def events_for_capture(client, cid: str) -> dict:
    with client.app.state.ctx.store.read() as conn:
        row = conn.execute(
            "SELECT payload FROM events WHERE capture_id=? AND type='capture.insert'", (cid,)
        ).fetchone()
    return json.loads(row[0])


def _inproc(tmp: Path, y: np.ndarray, region_s, **kw) -> tuple[dict, list[float]]:
    """Child job and parent scoring in-process (same functions, no spawn): for the property test."""
    meta, audio = capture(y, region_s, tracks=[(0.0, "abc")], **kw)
    buf = tmp / "buffer.wav"
    buf.write_bytes(audio)
    job = {"meta": meta, "buffer": str(buf), "clip_path": str(tmp / "clip.wav"), "force_skip": False}
    reply = wchild.run_capture(job, MODELS)
    from crate_capture.scoring import ScoreContext

    sc = ScoreContext(clip_len_s=reply["clip_len_s"], system_reasons=tuple(reply["plan"]["caller_reasons"]))
    return score(reply["signals"], sc, TH), reply


MODELS = fakes.clicks()


@settings(max_examples=15, deadline=None, suppress_health_check=[HealthCheck.function_scoped_fixture])
@given(
    bpm=st.floats(100, 180),
    start=st.floats(0.0, 30.0),
    length=st.floats(35.0, 50.0),
    first=st.floats(0.0, 0.4),
)
def test_t04_property_markers_on_true_clicks(tmp_path, bpm, start, length, first):
    y, times = clicks(90, bpm=bpm, first=first)
    r, _ = _inproc(tmp_path, y, (start, start + length))
    if r["level"] != "green":
        return
    # every click audible in the clip, including one cut by the clip start (its onset can be inside)
    clicks_in_clip = np.array([t - start for t in times if start - 0.002 <= t <= start + length])
    m0 = r["warp"]["markers"][0]["sample_time"]
    assert np.min(np.abs(clicks_in_clip - m0)) < 0.002


def test_t05_first_beat_before_clip_never_negative(tmp_path):
    y, times = clicks(90, first=0.0)
    start = 10.0 + 0.0005  # a click sits 0.5 ms before the clip start
    r, reply = _inproc(tmp_path, y, (start, start + 40.0))
    assert min(reply["signals"]["beats_clip_s"]) < 0  # the segment saw the earlier beat
    assert r["warp"]["markers"][0]["sample_time"] >= 0
    assert r["downbeat"]["anchor_s"] >= 0


# --- B. metadata and track context (R1-2, R1-12) -----------------------------------------------------------


def test_t06_metadata_from_other_song_not_used(client):
    y, _ = clicks(180, bpm=120)
    meta, audio = capture(
        y,
        (20.0, 70.0),
        tracks=[(0.0, "AAA"), (100.0, "BBB")],
        samplette={"youtube_id": "BBB", "tempo": 174.0, "key": "D minor", "title": "B", "artist": "BB"},
    )
    r = run_capture(client, meta, audio)["result"]
    assert r["signals"]["t_meta"] is None and r["signals"]["k_meta"] is None
    assert not {c for c in reasons(r) if c.startswith("META_")}
    # A15: Samplette's name is not used; M1 (Live run): an unconfirmed timeline name is not used either
    assert r["display"]["track_name"] == r["display"]["clip_name"]
    assert r["level"] == "green"


def test_t07_same_song_octave_metadata_used_yellow(client):
    y, _ = clicks(90, bpm=120)
    meta, audio = capture(
        y,
        (10.0, 60.0),
        tracks=[(0.0, "AAA")],
        samplette={"youtube_id": "AAA", "tempo": 240.0, "key": None, "title": "Song", "artist": "Art"},
    )
    r = run_capture(client, meta, audio)["result"]
    assert r["bpm"]["source"] == "samplette" and "META_OCTAVE" in r["bpm"]["reasons"]
    assert r["level"] != "green"
    assert r["display"]["track_name"] == "Art – Song"


def test_t08_no_timeline_metadata_unused_and_yellow(client):
    y, _ = clicks(90)
    meta, audio = capture(
        y, (10.0, 60.0), tracks=[], samplette={"youtube_id": "X", "tempo": 240.0, "title": "S", "artist": "A"}
    )
    r = run_capture(client, meta, audio)["result"]
    assert r["signals"]["t_meta"] is None
    assert "TIMELINE_MISSING" in r["system"]["reasons"]
    assert "META_INCOMPLETE" in r["system"]["reasons"]  # A15: unconfirmed Samplette name not used
    assert r["level"] == "yellow"
    assert "S" not in r["display"]["track_name"].split(" – ")


@pytest.mark.parametrize(
    "tempo,key",
    [(0, "H minor"), (-5.0, "Dorian"), (1e9, "unknown"), (float("nan"), ""), (True, 7), (19.0, "x")],
)
def test_t09_malformed_samplette_values(tempo, key):
    t, k, notes = wchild.sanitize_meta(tempo, key)
    assert t is None and k is None and notes


def test_t09_malformed_values_end_to_end(client):
    y, _ = clicks(90)
    meta, audio = capture(
        y, (10.0, 60.0), tracks=[(0.0, "AAA")], samplette={"youtube_id": "AAA", "tempo": 1e9, "key": None}
    )
    body = run_capture(client, meta, audio)
    assert body["state"] == "delivering" and body["result"]["level"] == "green"


def test_t10_left_boundary_metadata_not_applied(client):
    y, _ = clicks(90)
    meta, audio = capture(
        y,
        (60.0, 80.0),
        tracks=[(0.0, "AAA")],
        samplette={"youtube_id": "AAA", "tempo": 120.0, "title": "Song A", "artist": "Art"},
    )
    meta["timeline"].append(
        {"frame": 40 * SR, "kind": "track", "youtube_id": None, "title": None, "artist": None}
    )
    body = run_capture(client, meta, audio)
    r = body["result"]
    assert body["state"] == "delivering"
    assert r["signals"] is None or r["signals"]["t_meta"] is None
    assert "Song A" not in r["display"]["track_name"]


# --- C. reasons reach the result (R1-3) --------------------------------------------------------------------


@pytest.mark.parametrize(
    "health,region,tracks,code,level",
    [
        ({"dropped_quanta": 3}, (10.0, 60.0), [(0.0, "a")], "CAPTURE_DROPOUTS", "yellow"),
        ({"playback_rate": 1.25}, (10.0, 60.0), [(0.0, "a")], "PLAYBACK_RATE", "red"),
        ({}, (30.0, 70.0), [(0.0, "a"), (50.0, "b")], "REGION_SPANS_TRACKS", "red"),
        ({}, (50.1, 85.0), [(0.0, "a"), (50.0, "b")], "TRACK_BOUNDARY_NEAR", "yellow"),
        ({"buffer_start_frame": None}, (10.0, 60.0), [(0.0, "a")], "META_INCOMPLETE", "yellow"),
        ({"clamped_start": True}, (10.0, 60.0), [(0.0, "a")], "REGION_CLAMPED", "yellow"),
    ],
    ids=["T11", "T12", "T13", "T14", "T15", "T16"],
)
def test_t11_t16_reasons_reach_result(client, health, region, tracks, code, level):
    y, _ = clicks(90)
    meta, audio = capture(y, region, tracks=tracks)
    if health.get("buffer_start_frame", 0) is None:
        del meta["capture_health"]["buffer_start_frame"]
        health = {}
    meta["capture_health"].update(health)
    body = run_capture(client, meta, audio)
    r = body["result"]
    assert code in reasons(r), reasons(r)
    assert r["level"] == level or (level == "yellow" and r["level"] == "red")
    assert body["level"] == r["level"]
    assert len([e for e in events_for(client) if e["capture_id"] == meta["capture_id"]]) == 1


def test_t17_region_with_silent_hole_has_gap(client):
    y, _ = clicks(0, pieces=[(30.0, 120.0), (2.0, None), (40.0, 120.0)])
    meta, audio = capture(y, (10.0, 60.0), tracks=[(0.0, "a")])
    r = run_capture(client, meta, audio)["result"]
    assert "REGION_HAS_GAP" in r["system"]["reasons"] and r["level"] != "green"


def test_t18_every_f7_code_is_a_caller_reason_and_documented():
    from crate_capture.audio import segment
    from crate_capture.scoring.rules import CALLER_SYSTEM_REASONS
    from crate_capture.store.captures import ingest_reasons

    docs = (Path(__file__).resolve().parents[4] / "docs" / "confidence.md").read_text()
    for code in segment.CODES - segment.F5_DERIVED:
        assert code in CALLER_SYSTEM_REASONS, code
    for code in segment.CODES | set(ingest_reasons({"capture_health": {"peak": 0}})):
        assert f"| `{code}` |" in docs, code
        assert f"| {REASONS[code].meaning} |" in docs, code  # F7 m6: texts in sync


# --- D. skip-analysis cases (R1-4) -------------------------------------------------------------------------


@pytest.fixture
def counted(home, tmp_path):
    count = tmp_path / "calls.txt"
    with app_client(home, pipeline(models_args={"count_file": str(count)})) as c:
        c.count = count  # type: ignore[attr-defined]
        yield c


def _model_calls(c) -> int:
    return len(c.count.read_text().splitlines()) if c.count.exists() else 0


def test_t19_ingest_silent_capture_models_not_run(counted):
    y, _ = clicks(60)
    meta, audio = capture(y, (10.0, 40.0), tracks=[(0.0, "a")], health={"peak": 0})
    body = run_capture(counted, meta, audio)
    r = body["result"]
    assert r["level"] == "red" and "SILENT_CAPTURE" in r["system"]["reasons"]
    assert r["display"]["clip_name"] == "?? BPM !"  # M1: features.key off
    assert _model_calls(counted) == 0
    assert (Path(events_for_capture(counted, meta["capture_id"])["clip_path"])).name == "clip.wav"


def test_t20_samples_silent_meta_peak_positive(counted):
    y, _ = clicks(0, pieces=[(20.0, 120.0), (30.0, None), (20.0, 120.0)])
    meta, audio = capture(y, (25.0, 45.0), tracks=[(0.0, "a")], health={"peak": 0.4})
    r = run_capture(counted, meta, audio)["result"]
    assert r["level"] == "red" and "SILENT_CAPTURE" in r["system"]["reasons"]
    assert _model_calls(counted) == 0
    notes = json.loads(
        (
            Path(events_for_capture(counted, meta["capture_id"])["clip_path"]).parent / "analysis-1.json"
        ).read_text()
    )["pipeline_notes"]
    assert "PEAK_MISMATCH" in notes  # A3: a note, never a level change on its own


def test_t21_tiny_region_clip_too_short(counted):
    y, _ = clicks(60)
    meta, audio = capture(y, (10.0, 10.6), tracks=[(0.0, "a")])
    r = run_capture(counted, meta, audio)["result"]
    assert r["level"] == "red" and "CLIP_TOO_SHORT" in r["system"]["reasons"]
    clip = Path(events_for_capture(counted, meta["capture_id"])["clip_path"])
    assert abs(sf.info(clip).duration - 0.6) < 1e-6
    assert _model_calls(counted) == 0


def test_t22_mostly_silent_region_never_yellow(counted):
    y, _ = clicks(0, pieces=[(10.0, None), (0.5, 120.0), (24.5, None)])
    meta, audio = capture(y, (0.0, 25.0), tracks=[(0.0, "a")])
    r = run_capture(counted, meta, audio)["result"]
    assert r["level"] == "red"
    assert {"SILENT_INPUT", "CLIP_TOO_SHORT"} & set(r["system"]["reasons"])
    assert "SILENT_INPUT" in r["system"]["reasons"]  # F7 C2: the cause is kept


# --- G. exactly one final state ----------------------------------------------------------------------------


def test_t43_t47_normal_capture_one_event_exact_clip(client):
    y, _ = clicks(90)
    meta, audio = capture(y, (12.25, 52.25), tracks=[(0.0, "a")])
    body = run_capture(client, meta, audio)
    assert body["state"] == "delivering" and body["attempts"] == 1
    evs = [e for e in events_for(client) if e["capture_id"] == meta["capture_id"]]
    assert len(evs) == 1
    p = evs[0]["payload"]
    assert p["result_ref"] == "analysis-1.json"
    cdir = Path(p["clip_path"]).parent
    assert json.loads((cdir / p["result_ref"]).read_text())["level"] == body["level"]
    clip, sr = sf.read(p["clip_path"], dtype="int32")
    buf, _ = sf.read(cdir / "buffer.wav", dtype="int32")
    a, b = meta["region"]["in_frame"], meta["region"]["out_frame"]
    assert np.array_equal(clip, buf[a:b])
    assert abs(p["clip_len_s"] - 40.0) < 1e-6


def test_t48_back_to_back_in_order(client):
    ids = []
    for i in range(6):
        y, _ = clicks(40, first=0.1 * i)
        meta, audio = capture(y, (5.0, 35.0), tracks=[(0.0, f"t{i}")])
        assert post(client, meta, audio).status_code == 202
        ids.append(meta["capture_id"])
    for cid in ids:
        wait_final(client, cid)
    order = [e["capture_id"] for e in events_for(client) if e["capture_id"] in ids]
    assert order == ids


def test_t49_retry_reuses_clip(tmp_path):
    y, _ = clicks(60)
    meta, audio = capture(y, (5.0, 40.0), tracks=[(0.0, "a")])
    buf = tmp_path / "buffer.wav"
    buf.write_bytes(audio)
    job = {"meta": meta, "buffer": str(buf), "clip_path": str(tmp_path / "clip.wav")}
    one = wchild.run_capture(job, MODELS)
    b1 = (tmp_path / "clip.wav").read_bytes()
    two = wchild.run_capture(job, MODELS)
    assert (tmp_path / "clip.wav").read_bytes() == b1
    assert one["signals"]["t_bt"] == two["signals"]["t_bt"]


# --- H. copies agree, names, audit, versions --------------------------------------------------------------


def _uuid_with_tail(tail: str) -> str:
    from unit.api.helpers import uuid7

    return uuid7()[:-4] + tail


@pytest.mark.parametrize(
    "kind",
    ["green", "yellow", "red"],
)
def test_t51_t52_copies_agree(client, kind):
    y, _ = clicks(90)
    tracks = [(0.0, "a")] if kind != "yellow" else []
    meta, audio = capture(
        y, (10.0, 60.0), tracks=tracks, health={"playback_rate": 1.5} if kind == "red" else None
    )
    body = run_capture(client, meta, audio)
    r = body["result"]
    assert r["level"] == kind
    ev = events_for_capture(client, meta["capture_id"])
    assert r["level"] == body["level"] == ev["level"]
    contracts.validate("capture", body)
    assert ev["color_rgb"] == COLORS[kind] == r["display"]["color_rgb"]
    assert body["needs_review"] == (kind != "green")
    name = ev["clip_name"]
    assert ("?" in name or "!" in name) if kind != "green" else ("?" not in name and "!" not in name)


def test_t53_t54_audit_and_calibrating(client):
    y, _ = clicks(90)
    meta, audio = capture(y, (10.0, 60.0), tracks=[(0.0, "a")])
    meta["capture_id"] = _uuid_with_tail("0005")  # 5 % 5 == 0
    body = run_capture(client, meta, audio)
    assert body["result"]["level"] == "green"
    assert TH.calibrating and body["result"]["calibrating"] is True
    assert body["result"]["audit"] is True and body["audit"] is True
    assert events_for_capture(client, meta["capture_id"])["audit"] is True
    meta2, audio2 = capture(y, (10.0, 60.0), tracks=[(0.0, "a")])
    meta2["capture_id"] = _uuid_with_tail("0006")
    assert run_capture(client, meta2, audio2)["result"]["audit"] is False


def test_t55_analyzer_version_complete(client):
    y, _ = clicks(60)
    meta, audio = capture(y, (10.0, 40.0), tracks=[(0.0, "a")])
    av = run_capture(client, meta, audio)["result"]["analyzer_version"]
    for k in ("service", "beat_this", "skey", "essentia", "segmenter", "signals_schema", "thresholds"):
        assert k in av, k
    assert av["segmenter"] == SEGMENTER_VERSION and av["thresholds"] == TH.version


def test_x09_analysis_file_rescores_to_same_result(client):
    y, _ = clicks(90)
    meta, audio = capture(y, (10.0, 60.0), tracks=[(0.0, "a")], health={"dropped_quanta": 1})
    body = run_capture(client, meta, audio)
    ev = events_for_capture(client, meta["capture_id"])
    saved = json.loads((Path(ev["clip_path"]).parent / ev["result_ref"]).read_text())
    from crate_capture.scoring import ScoreContext, TrackInfo

    sc = ScoreContext(
        clip_len_s=ev["clip_len_s"],
        capture_id=meta["capture_id"],
        track=TrackInfo(artist="A", title="T-a"),
        segment=saved["segment"],
        analyzer_version={k: v for k, v in saved["analyzer_version"].items() if k != "service"},
        key_enabled=False,  # the service default (M1)
        octave_crop=True,
        track_from_clip=True,
    )
    again = score(saved["signals"], sc, TH)
    for k in ("level", "bpm", "key", "downbeat", "system", "warp", "display"):
        assert again[k] == body["result"][k], k


def test_x01_x02_health_and_ready(client):
    h = client.get("/v1/health").json()
    assert h["pipeline"] == "real"
    rd = client.get("/v1/ready").json()
    assert rd["checks"]["models"]["ok"] and rd["checks"]["worker"]["ok"]
    assert "STUB_PIPELINE" not in client.get("/v1/status").json()["warnings"]


def test_x04_pipeline_codes_registered():
    import ast

    from crate_capture import pipeline as pmod

    src = Path(pmod.__file__).read_text()
    lits = {
        n.value
        for n in ast.walk(ast.parse(src))
        if isinstance(n, ast.Constant) and isinstance(n.value, str) and n.value.isupper() and "_" in n.value
    }
    error_codes = {
        "ANALYSIS_ATTEMPT_FAILED",
        "PIPELINE_ERROR",
        "NOT_READY",
        "ANALYSIS_TIMEOUT",
        "BAD_REQUEST",
    }
    not_reasons = {"PEAK_MISMATCH", "DEFAULT_MODELS"} | {
        x for x in lits if x.startswith("CRATE_")
    }  # env names
    reasons_used = lits - error_codes - not_reasons
    assert reasons_used <= set(REASONS), reasons_used - set(REASONS)
    for code in (
        "ANALYSIS_FAILED",
        "BUFFER_UNREADABLE",
        "ANALYZER_UNAVAILABLE",
        "UNSAVED_CLIP",
        "UNSUPPORTED_AUDIO",
    ):
        assert code in REASONS


def _export_stamp(result: dict) -> dict[str, str]:
    """What F17's ``crate-golden export`` reads: ``analyzer_version`` overlaid by ``signals.estimators``."""
    av = result.get("analyzer_version") or {}
    est = (result.get("signals") or {}).get("estimators") or {}
    return {k: str(v) for k, v in {**av, **est}.items() if k in snapshot.STAMP_KEYS}


def test_f17_stamp_is_the_pinned_stamp(home):
    """F17 interface: a result from the pinned models carries the full ``pinned_stamp()`` (incl.
    ``estimators_code``), so export does not see every clip as stale."""
    pinned = snapshot.pinned_stamp()
    models = {k: pinned[k] for k in ("beat_this", "skey", "essentia")}
    with app_client(home, pipeline(models_args={"stamp": models})) as c:
        y, _ = clicks(60)
        meta, audio = capture(y, (10.0, 40.0), tracks=[(0.0, "abc")])
        r = run_capture(c, meta, audio)["result"]
    contracts.validate("result", r)
    assert r["analyzer_version"]["estimators_code"] == pinned["estimators_code"]
    assert {k: r["analyzer_version"][k] for k in models} == models
    assert r["signals"]["estimators"] == pinned
    assert _export_stamp(r) == pinned


def test_f17_stamp_of_other_models_is_stale(client):
    """Fake (or any non-pinned) models never produce the pinned stamp: export sees them as stale."""
    y, _ = clicks(60)
    meta, audio = capture(y, (10.0, 40.0), tracks=[(0.0, "abc")])
    r = run_capture(client, meta, audio)["result"]
    st = _export_stamp(r)
    assert set(st) == set(snapshot.STAMP_KEYS)
    assert st["estimators_code"] == snapshot.pinned_stamp()["estimators_code"]
    assert st != snapshot.pinned_stamp() and st["beat_this"] == "fake"


# --- A15 "neither reliable" (review B2) ---------------------------------------------------------------------


def test_a15_capture_started_mid_track_no_samplette_is_meta_incomplete(client):
    """The first timeline entry starts after the region's run (capture began mid-track) and there is no
    Samplette metadata: no name is reliable, so the clip is never green and carries META_INCOMPLETE."""
    y, _ = clicks(90)
    meta, audio = capture(y, (10.0, 40.0), tracks=[(60.0, "LATE")])
    r = run_capture(client, meta, audio)["result"]
    assert "META_INCOMPLETE" in r["system"]["reasons"], r["system"]
    assert r["level"] != "green"
    assert r["display"]["track_name"] == r["display"]["clip_name"]  # M1: no reliable name -> the clip name


def test_a15_other_samplette_and_nameless_timeline_entry_is_meta_incomplete(client):
    """Samplette describes another video and the timeline entry under the region has no title or artist:
    Samplette's name is not used and nothing replaces it."""
    y, _ = clicks(90)
    meta, audio = capture(
        y, (10.0, 60.0), tracks=[(0.0, "RUN")], samplette={"youtube_id": "OTHER", "title": "S", "artist": "A"}
    )
    for e in meta["timeline"]:
        e["title"] = e["artist"] = None
    r = run_capture(client, meta, audio)["result"]
    assert "META_INCOMPLETE" in r["system"]["reasons"], r["system"]
    assert r["level"] != "green"
    assert (
        r["display"]["track_name"] == r["display"]["clip_name"]
    )  # M1: never Samplette's "A - S" nor a placeholder


@pytest.mark.parametrize(
    ("samplette", "run", "flag"),
    [
        ({}, None, True),  # nothing at all
        ({"youtube_id": "x", "title": "S"}, None, True),  # unconfirmed Samplette name
        ({"youtube_id": "x", "title": "S"}, {"youtube_id": "y"}, True),  # other video, nameless entry
        ({"youtube_id": "y"}, {"youtube_id": "y"}, True),  # ids agree, neither has a name
        ({}, {"youtube_id": "y", "title": "T"}, False),  # timeline name
        ({"youtube_id": "y", "artist": "A"}, {"youtube_id": "y"}, False),  # confirmed Samplette name
        ({"youtube_id": "x", "title": "S"}, {"youtube_id": "y", "artist": "B"}, False),  # timeline wins
    ],
)
def test_a15_track_for_table(samplette, run, flag):
    meta = {"captured_at": "2026-12-21T10:00:00Z", "samplette": samplette}
    info, reasons = track_for(meta, run)
    assert (reasons == ["META_INCOMPLETE"]) is flag
    if not flag:
        assert info.title or info.artist


def test_n1_failed_capture_named_after_track_under_region_midpoint():
    from crate_capture.pipeline import _run_track_from_meta

    meta = {
        "capture_health": {"buffer_start_frame": 0},
        "region": {"in_frame": 100, "out_frame": 1000},  # midpoint 550
        "timeline": [
            {"frame": 0, "kind": "track", "youtube_id": "A", "title": "a", "artist": "x"},
            {"frame": 400, "kind": "track", "youtube_id": "B", "title": "b", "artist": "y"},
        ],
    }
    assert _run_track_from_meta(meta)["youtube_id"] == "B"
    meta["region"]["out_frame"] = 500  # midpoint 300: still the first track
    assert _run_track_from_meta(meta)["youtube_id"] == "A"
