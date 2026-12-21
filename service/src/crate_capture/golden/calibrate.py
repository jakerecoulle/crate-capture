"""``crate-golden calibrate``: sweep the tunable knobs on labelled snapshots and PROPOSE values.

Never edits ``thresholds.toml`` (ruling A18: the leader commits). Only the knobs the spec calls tunable plus
the key vote (follow-up "key-green tuning") are swept; floors are fixed rules (TU05): ``margin_min`` never
below ``margin_red``, ``vote_min`` never below the current value's floor of 0.5, active/relations untouched.

Overfitting guard (m3, TU03/TU04): clips are split by a fixed hash of the clip id into a tuning half and a
held-out half; the choice is made on the tuning half and reported on the held-out half and on all clips,
the latter marked "tuned on this set; optimistic".
"""

from __future__ import annotations

import copy
import hashlib
import itertools
from dataclasses import dataclass
from typing import Any

from crate_capture.scoring import Thresholds
from crate_capture.scoring.keys import parse_key

from .eval import SER_MAX, ClipEval, cp_upper, judge, rate, score_snapshot, truth_inline, with_thresholds
from .report import _table, pct
from .snapshot import Snapshot

KEY_MARGINS = (0.08, 0.10, 0.15, 0.20, 0.25, 0.30, 0.40, 0.50, 0.60)
KEY_VOTES = (0.6, 0.7, 0.8, 0.9, 1.0)
BPM_C_ES = (1.5, 2.0, 2.5, 3.0, 3.5)
BPM_DRIFT = (0.02, 0.015, 0.01, 0.005)


def is_tuning(clip_id: str) -> bool:
    return int(hashlib.sha256(clip_id.encode()).hexdigest()[-1], 16) % 2 == 0


@dataclass
class DimStats:
    labelled: int
    green: int
    wrong_green: int

    @property
    def rate(self) -> float | None:
        return rate(self.wrong_green, self.green)

    @property
    def green_frac(self) -> float | None:
        return rate(self.green, self.labelled)

    def row(self, name: str) -> list[Any]:
        return [
            name,
            self.labelled,
            self.green,
            pct(self.green_frac),
            self.wrong_green,
            pct(self.rate),
            pct(cp_upper(self.wrong_green, self.green)),
        ]


def dim_stats(clips: list[ClipEval], dim: str) -> DimStats:
    attr = f"{dim}_wrong"
    lab = [c for c in clips if getattr(c, attr) is not None]
    g = [c for c in lab if c.dim_green(dim)]
    return DimStats(len(lab), len(g), sum(bool(getattr(c, attr)) for c in g))


def run_all(snaps: list[Snapshot], th: Thresholds, meta: str = "") -> list[ClipEval]:
    """Score every snapshot.

    ``meta``: '' (as captured), 'key' (Beatport key as k_meta) or 'bpm' (Beatport BPM as t_meta, only where
    the BPM label is the independent GiantSteps Tempo v2 annotation)."""
    out = []
    for s in snaps:
        if s.signals is not None and meta:
            sig = copy.deepcopy(s.signals)
            if meta == "key":
                k = parse_key(s.truth.get("meta_key"))
                sig["k_meta"] = k.name if k else None
            elif meta == "bpm" and s.truth.get("bpm_source") == "gs_tempo_v2":
                sig["t_meta"] = s.truth.get("meta_bpm")
            s = Snapshot(s.clip_id, s.set, s.stamp, sig, s.clip_len_s, s.capture_id, s.audio_sha256, s.truth)
        out.append(
            judge(s.clip_id, s.set, score_snapshot(s, th, validate=False), truth_inline(s.truth, s.set))
        )
    return out


def _choose(cands: list[tuple[tuple, DimStats]], current: tuple) -> tuple[tuple, DimStats] | None:
    """Most greens with a tuning-half rate <= 5%; ties go to the smallest change from the current values."""
    ok = [c for c in cands if c[1].green and (c[1].rate or 0.0) <= SER_MAX]
    if not ok:
        return None
    return max(
        ok, key=lambda c: (c[1].green, -sum(abs(a - b) / b for a, b in zip(c[0], current, strict=True)))
    )


def sweep(
    snaps: list[Snapshot], th: Thresholds, dim: str, grid: list[tuple], apply, current: tuple
) -> tuple[list[list[Any]], dict[str, Any]]:
    tune = [s for s in snaps if is_tuning(s.clip_id)]
    hold = [s for s in snaps if not is_tuning(s.clip_id)]
    cands, rows = [], []
    for knobs in grid:
        st = dim_stats(run_all(tune, apply(th, knobs)), dim)
        cands.append((knobs, st))
        rows.append([*knobs, *st.row("tune")[1:]])
    pick = _choose(cands, current)
    out: dict[str, Any] = {"feasible": pick is not None}
    if pick is None:  # report the lowest-rate point instead
        pick = min(cands, key=lambda c: ((c[1].rate if c[1].rate is not None else 1.0), -c[1].green))
    knobs = pick[0]
    th2 = apply(th, knobs)
    out.update(
        knobs=knobs,
        tune=pick[1],
        holdout=dim_stats(run_all(hold, th2), dim),
        all=dim_stats(run_all(snaps, th2), dim),
    )
    return rows, out


def key_apply(th: Thresholds, knobs: tuple) -> Thresholds:
    return with_thresholds(th, key={"margin_min": knobs[0], "vote_min": knobs[1]})


def bpm_apply(th: Thresholds, knobs: tuple) -> Thresholds:
    return with_thresholds(th, bpm={"c_es_min": knobs[0], "drift_max": knobs[1]})


def bpm_wrong_green_detail(clips: list[ClipEval]) -> list[list[Any]]:
    rows = []
    for c in clips:
        if c.bpm_wrong and c.dim_green("bpm"):
            v, lab = c.result["bpm"].get("value"), c.truth.bpm
            r = v / lab if v and lab else None
            rows.append([c.clip_id, lab, round(v, 2) if v else v, f"{r:.3f}" if r else "-"])
    return rows


def key_wrong_green_detail(clips: list[ClipEval]) -> list[list[Any]]:
    from crate_capture.scoring.agree import key_rel

    rows = []
    for c in clips:
        if c.key_wrong and c.dim_green("key"):
            got = parse_key(c.result["key"].get("value"))
            lab = c.truth.key
            rel = key_rel(got, lab) if got and hasattr(lab, "tonic") else "-"
            rows.append([c.clip_id, getattr(lab, "name", lab), got.name if got else None, rel])
    return rows


def calibrate(snaps: list[Snapshot], th: Thresholds) -> tuple[list[str], dict[str, Any]]:
    """Markdown section + a JSON proposal (knob -> value) for the leader."""
    snaps = [s for s in snaps if s.signals is not None]
    base = run_all(snaps, th)
    L: list[str] = ["## Calibration proposal (secondary data; not committed to thresholds.toml)", ""]
    L += [
        f"Data: {len(snaps)} clips. Split by a fixed hash of the clip id: "
        f"{sum(is_tuning(s.clip_id) for s in snaps)} tuning, "
        f"{sum(not is_tuning(s.clip_id) for s in snaps)} held out.",
        "",
        "### Production thresholds (per dimension, no metadata)",
        "",
    ]
    head = ["scenario", "labelled", "green", "green %", "wrong-green", "rate", "CP95 upper"]
    rows = [dim_stats(base, "bpm").row("bpm"), dim_stats(base, "key").row("key")]
    with_k = run_all(snaps, th, meta="key")
    with_b = run_all([s for s in snaps if s.truth.get("bpm_source") == "gs_tempo_v2"], th, meta="bpm")
    rows.append(dim_stats(with_k, "key").row("key + Beatport key as metadata"))
    rows.append(dim_stats(with_b, "bpm").row("bpm + Beatport BPM as metadata (GS tempo v2 subset)"))
    rows.append(
        dim_stats(
            [c for c, s in zip(base, snaps, strict=True) if s.truth.get("bpm_source") == "gs_tempo_v2"], "bpm"
        ).row("bpm, GS tempo v2 labels only")
    )
    L += _table(head, rows)
    L += ["", "Key wrong-greens at production thresholds:", ""]
    kd = key_wrong_green_detail(base)
    L += _table(["clip", "label", "result", "relation"], kd) if kd else ["None."]
    L += ["", "BPM wrong-greens at production thresholds:", ""]
    bd = bpm_wrong_green_detail(base)
    L += _table(["clip", "label", "result", "ratio"], bd) if bd else ["None."]

    band = [c for c in base if c.bpm_wrong is not None and "OCTAVE_AMBIGUOUS" in c.result["bpm"]["reasons"]]
    nb_wrong = sum(bool(c.bpm_wrong) for c in band)
    L += [
        "",
        f"Octave-risk band [{th.bpm.octave_risk_low:g}, {th.bpm.octave_risk_high:g}] BPM (OCTAVE_AMBIGUOUS): "
        f"{len(band)} labelled clips capped at yellow; {nb_wrong} were really wrong (caught), "
        f"{len(band) - nb_wrong} were right (false alarms).",
    ]
    proposal: dict[str, Any] = {}
    for dim, grid, apply, names in (
        ("key", list(itertools.product(KEY_MARGINS, KEY_VOTES)), key_apply, ("margin_min", "vote_min")),
        ("bpm", list(itertools.product(BPM_C_ES, BPM_DRIFT)), bpm_apply, ("c_es_min", "drift_max")),
    ):
        current = tuple(getattr(getattr(th, dim), n) for n in names)
        grid_rows, pick = sweep(snaps, th, dim, grid, apply, current)
        L += ["", f"### {dim}: sweep of {', '.join(names)} (tuning half)", ""]
        L += _table([*names, "labelled", "green", "green %", "wrong-green", "rate", "CP95 upper"], grid_rows)
        knobs = dict(zip(names, pick["knobs"], strict=True))
        proposal[dim] = {**knobs, "feasible": pick["feasible"]}
        L += [
            "",
            f"**Proposed `[{dim}]` {', '.join(f'{k} = {v}' for k, v in knobs.items())}**"
            + (
                ""
                if pick["feasible"]
                else " (INFEASIBLE: no point reaches <= 5% on the tuning half; lowest-rate point shown)"
            ),
            "",
        ]
        L += _table(
            head,
            [
                pick["tune"].row("tuning half"),
                pick["holdout"].row("held-out half"),
                pick["all"].row("all clips (tuned on this set; optimistic)"),
            ],
        )
    return L, proposal
