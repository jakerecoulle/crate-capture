"""Hand-built ``signals/1`` for the golden tests (no audio, no models).

``signals(...)`` defaults to a clean, production-green 100 BPM C major clip; keyword overrides craft the
failure. ``known_wrong()`` builds the mutation corpus: every row is wrong against its label, non-green under
the production thresholds and green under ``mutant_thresholds.toml``.
"""

from __future__ import annotations

import hashlib
from typing import Any

from crate_capture.golden.snapshot import Snapshot
from crate_capture.scoring.keys import parse_key

CLIP_S = 60.0


def signals(
    bpm: float = 100.0,
    key: str = "C major",
    *,
    t_es: float | None = None,
    c_es: float = 4.0,
    drift: float | None = 0.002,
    active_s: float = CLIP_S,
    margin: float = 0.8,
    vote: float = 1.0,
    es_key: str | None = None,
    runner_up: str | None = None,
    t_meta: float | None = None,
    k_meta: str | None = None,
    phase_jumps: int = 0,
    clip_s: float = CLIP_S,
) -> dict[str, Any]:
    period = 60.0 / bpm
    beats = [round(i * period, 6) for i in range(int(clip_s / period))]
    sk2 = runner_up or parse_key(key).relative().name  # type: ignore[union-attr]
    p1 = min(0.99, 0.1 + margin)
    return {
        "schema": "signals/1",
        "active_s": active_s,
        "n_beats": len(beats),
        "t_bt": bpm,
        "t_es": bpm if t_es is None else t_es,
        "c_es": c_es,
        "drift": drift,
        "ibi_cv": 0.001,
        "phase_jumps": phase_jumps,
        "downbeat": {
            "n": len(beats) // 4,
            "spacing_mode": 4,
            "spacing_share": 1.0,
            "anchor_s": 0.0,
            "beats_per_bar": 4,
        },
        "sk_top": [[key, p1], [sk2, round(p1 - margin, 6)]],
        "sk_margin": margin,
        "sk_vote": vote,
        "sk_windows": 5,
        "es_key": [es_key or key, 0.9],
        "es_key_alt": {},
        "t_es_n": len(beats),
        "notes": [],
        "t_meta": t_meta,
        "k_meta": k_meta,
        "health": {
            "dropped_quanta": 0,
            "playback_rate": None,
            "timeline_present": True,
            "region_spans_tracks": False,
        },
        "beats_clip_s": beats,
        "lsfit": {"period_s": period, "intercept_s": 0.0, "anchor_piece": 0, "pieces": []},
    }


def snap(
    clip_id: str,
    sig: dict | None,
    stamp: dict[str, str],
    set_: str = "gold",
    truth: dict | None = None,
    audio_sha256: str | None = None,
) -> Snapshot:
    """Gold rows get a distinct audio sha derived from the clip id unless one is given (S6)."""
    if audio_sha256 is None and set_ == "gold":
        audio_sha256 = hashlib.sha256(clip_id.encode()).hexdigest()
    return Snapshot(clip_id, set_, dict(stamp), sig, CLIP_S, None, audio_sha256, dict(truth or {}))


TONICS = ("C", "D", "E", "F", "G", "A", "Bb", "Eb")


def known_wrong(stamp: dict[str, str]) -> list[tuple[Snapshot, dict[str, str]]]:
    """>= 30 gold clips, each wrong on BPM or key, flagged by production and green under the mutant.

    Returns (snapshot, label row) pairs. Cases: relative / parallel / fifth keys at a low margin or vote,
    octave BPM inside the octave-risk band, 5% BPM error at low beat confidence, drift, short audio."""
    out: list[tuple[Snapshot, dict[str, str]]] = []

    def add(cid: str, sig: dict, bpm_true: float | str, key_true: str) -> None:
        lab = {
            "clip_id": cid,
            "source": "user",
            "bpm_true": str(bpm_true),
            "key_true": key_true,
            "downbeat_ok": "",
            "labeled_at": "2026-12-21T00:00:00Z",
        }
        out.append((snap(cid, sig, stamp), lab))

    for i, t in enumerate(TONICS):
        k = parse_key(f"{t} major")
        assert k is not None
        rel = k.relative().name
        par = f"{t} minor"
        from crate_capture.scoring.keys import TONICS as ALL

        fifth = f"{ALL[(k.tonic + 7) % 12]} major"
        # the estimators agree on the wrong key; the margin (or vote) is what production flags
        add(f"kw/relative_{i}", signals(key=k.name, margin=0.05), 100.0, rel)
        add(f"kw/parallel_{i}", signals(key=k.name, margin=0.2, vote=0.5), 100.0, par)
        add(f"kw/fifth_{i}", signals(key=k.name, margin=0.06), 100.0, fifth)
    for i, b in enumerate((72.0, 80.0, 87.0, 90.0)):
        add(f"kw/octave_{i}", signals(bpm=b), round(2 * b, 2), "C major")  # OCTAVE_AMBIGUOUS in production
    for i, (b, lab) in enumerate(((105.0, 100.0), (126.0, 120.0), (133.0, 140.0))):
        add(f"kw/off5_{i}", signals(bpm=b, c_es=1.0), lab, "C major")  # LOW_BEAT_CONF
    add("kw/drift_0", signals(bpm=110.0, drift=0.03), 104.0, "C major")  # TEMPO_DRIFT
    add("kw/short_0", signals(bpm=124.0, active_s=20.0), 118.0, "C major")  # AUDIO_SHORT
    add("kw/third_0", signals(bpm=120.0, t_es=80.0, c_es=4.0), 80.0, "C major")  # ESTIMATOR_CONFLICT red
    return out
