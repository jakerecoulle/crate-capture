"""F17 test helpers: seed analysed captures straight into a tmp service (no pipeline, no models)."""

from __future__ import annotations

import copy
import itertools
import json
import uuid
from pathlib import Path
from typing import Any

from crate_capture.golden.snapshot import pinned_stamp
from crate_capture.scoring import ScoreContext, TrackInfo, failure_result, load_thresholds, score
from crate_capture.store import captures as cap

from ..api.helpers import BASE, EXT_ORIGIN, uuid7, wav  # noqa: F401

TH = load_thresholds()
_AUDIO_SEEDS = itertools.count(1)
PINNED = pinned_stamp()


def base_signals() -> dict[str, Any]:
    """Perfect green at 120.01 BPM, D minor (F5's baseline)."""
    return {
        "schema": "signals/1",
        "active_s": 79.0,
        "n_beats": 118,
        "t_bt": 120.01,
        "t_es": 119.9,
        "c_es": 3.5,
        "drift": 0.006,
        "ibi_cv": 0.012,
        "phase_jumps": 0,
        "downbeat": {
            "n": 29,
            "spacing_mode": 4,
            "spacing_share": 0.93,
            "anchor_s": 0.412,
            "beats_per_bar": 4,
        },
        "sk_top": [["D minor", 0.41], ["F major", 0.22]],
        "sk_margin": 0.19,
        "sk_vote": 0.83,
        "es_key": ["D minor", 0.74],
        "t_meta": None,
        "k_meta": None,
        "health": {
            "dropped_quanta": 0,
            "playback_rate": None,
            "timeline_present": True,
            "region_spans_tracks": False,
        },
        "beats_clip_s": [0.412 + i * 60 / 120.01 for i in range(118)],
        "lsfit": {"period_s": 60 / 120.01, "intercept_s": 0.412},
    }


def octave_signals(bpm: float = 85.7) -> dict[str, Any]:
    """Yellow OCTAVE_AMBIGUOUS: shown 85.7, runner-up 171.4 (T05)."""
    s = base_signals()
    s.update(
        t_bt=bpm,
        t_es=bpm,
        beats_clip_s=[0.412 + i * 60 / bpm for i in range(90)],
        lsfit={"period_s": 60 / bpm, "intercept_s": 0.412},
    )
    return s


KINDS = {
    "green": base_signals,
    "octave": octave_signals,
    "key_yellow": lambda: {**base_signals(), "es_key": ["F major", 0.7]},
    "downbeat_yellow": lambda: {
        **base_signals(),
        "downbeat": {**base_signals()["downbeat"], "spacing_mode": 2},
    },
    "system_yellow": lambda: {**base_signals(), "health": {**base_signals()["health"], "dropped_quanta": 1}},
}


def audit_id() -> str:
    """A uuid whose last 4 hex digits are 0 mod 5 (spec §4.5: audited when green and calibrating)."""
    while True:
        cid = uuid7()
        if int(cid[-4:], 16) % 5 == 0:
            return cid


def plain_id() -> str:
    while True:
        cid = uuid7()
        if int(cid[-4:], 16) % 5 != 0:
            return cid


def make_result(kind: str, capture_id: str, *, stamp: dict | None = None) -> dict:
    sctx = ScoreContext(
        clip_len_s=22.5,
        capture_id=capture_id,
        track=TrackInfo(artist="Artist", title="Title"),
        analyzer_version=dict(PINNED if stamp is None else stamp),
    )
    if kind == "failed":
        return failure_result("ANALYSIS_FAILED", sctx, TH)
    return score(KINDS[kind](), sctx, TH)


def seed(
    app,
    kind: str = "green",
    *,
    capture_id: str | None = None,
    state: str = "inserted",
    samplette: dict | None = None,
    created_at: float = 1_800_000_000.0,
    audio: bytes | None = None,
    clip: bool = True,
    stamp: dict | None = None,
    result: dict | None = None,
) -> str:
    """Insert an analysed capture (row + clip.wav) the way F12 leaves it after delivery."""
    ctx = app.state.ctx
    cid = capture_id or plain_id()
    res = result if result is not None else make_result(kind, cid, stamp=stamp)
    cdir = ctx.cfg.library_dir / "2026" / "12" / cid
    cdir.mkdir(parents=True, exist_ok=True)
    audio = audio if audio is not None else wav(frames=4800, rate=48000, seed=next(_AUDIO_SEEDS))
    (cdir / "buffer.wav").write_bytes(audio)
    if clip:
        (cdir / "clip.wav").write_bytes(audio)
    meta = {
        "capture_id": cid,
        "captured_at": "2026-12-21T10:00:00Z",
        "region": {"in_frame": 0, "out_frame": 4800},
    }
    if samplette is not None:
        meta["samplette"] = samplette
    (cdir / "analysis-1.json").write_text(json.dumps(res))
    with ctx.store.tx() as conn:
        conn.execute(
            "INSERT INTO captures(capture_id, state, sha256, dir, meta, created_at, updated_at, clip_len_s,"
            " result_ref) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                cid,
                "received",
                "0" * 64,
                str(cdir),
                json.dumps(meta),
                created_at,
                created_at,
                22.5,
                "analysis-1.json",
            ),
        )
        if state not in ("received", "analyzing"):
            cols = cap.result_columns(res)
            conn.execute(
                "UPDATE captures SET state=?, result=?, level=?, needs_review=?, audit=? WHERE capture_id=?",
                (state, json.dumps(res), cols["level"], int(cols["needs_review"]), int(cols["audit"]), cid),
            )
        else:
            conn.execute("UPDATE captures SET state=? WHERE capture_id=?", (state, cid))
    return cid


def review(capture_id: str | None, bpm: str = "correct", key: str = "correct", **kw: Any) -> dict:
    body = {
        "review_id": kw.pop("review_id", str(uuid.uuid4())),
        "capture_id": capture_id,
        "path": kw.pop("path", None),
        "source": kw.pop("source", "label_page"),
        "bpm_verdict": bpm,
        "key_verdict": key,
    }
    body.update(kw)
    return body


def post(client, body: Any, **headers: str):
    if isinstance(body, dict | list):
        return client.post(
            "/v1/reviews", content=json.dumps(body), headers={"Content-Type": "application/json", **headers}
        )
    return client.post("/v1/reviews", content=body, headers=headers)


def row(app, capture_id: str) -> dict:
    with app.state.ctx.store.read() as conn:
        return dict(cap.get_row(conn, capture_id))


def deep(x: Any) -> Any:
    return copy.deepcopy(x)


def err(r, status: int, code: str) -> dict:
    assert r.status_code == status, (r.status_code, r.text)
    assert r.json()["error"]["code"] == code, r.text
    return r.json()


def repo_golden() -> Path:
    return Path(__file__).resolve().parents[3] / "golden"
