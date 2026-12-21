"""Re-score snapshots with the production scorer and decide the gates G1-G7 (spec §4.6, amendment M3).

Pure: snapshots, labels, baseline and thresholds in; an :class:`Evaluation` out. The report and the exit code
are both rendered from that one object (RP10). Never imports torch, essentia or S-KEY (E10).

Definitions (charter, rulings A3-A7, A16):
- BPM wrong iff ``|value/label - 1| > 0.02`` for ``bpm.value`` OR ``bpm.warp_bpm`` (A4); octave = wrong.
- Key wrong unless tonic and mode are equal (enharmonics equal; relative wrong). Label ``none``: any key
  value is wrong (A6).
- Downbeat wrong iff the label says ``downbeat_ok=false`` (A7).
- A clip is wrong if any labelled dimension is wrong; unlabelled dimensions never count as correct (A5): a
  green with only a BPM label is judged on its BPM and reported as partially labelled.
- SER = wrong-and-green / green over gold clips; green = clip level green.
"""

from __future__ import annotations

import dataclasses
import math
from collections import Counter
from dataclasses import dataclass, field
from typing import Any

from crate_capture import contracts, scoring
from crate_capture.scoring import ScoreContext, Thresholds, failure_result
from crate_capture.scoring.keys import Key, parse_key

from .labels import NO_KEY, Label
from .snapshot import Snapshot, stamp_key

BPM_TOL = 0.02
EPS = 1e-9  # float slack at the tolerance boundaries (102.00000000000001 vs 100 is right)
SER_MAX = 0.05
MIN_GOLD_GREENS = 30
"""Per dimension (ruling B2): >= 30 gold greens with a BPM label AND >= 30 with a key label."""
MIN_GOLD_LABELLED = 100
"""User decision 2026-12-20 / ruling B3: about 100 labelled songs before green counts as verified."""
MIN_GOLD_LABELS = 30
"""G4 (green fraction) starts at 30 gold labels."""
DIMS = ("bpm", "key")
GREEN_FRACTION_MIN = 0.3
ACCURACY_DROP_MAX = 0.02
LEVELS = ("green", "yellow", "red")
GATES = ("G1", "G2", "G3", "G4", "G5", "G6", "G7")


class EvalError(RuntimeError):
    """Degenerate input or a crash while scoring (exit 2, never a gate verdict)."""


# ------------------------------------------------------------------------------------------- truth


@dataclass(frozen=True)
class Truth:
    bpm: float | None = None
    key: Key | str | None = None  # Key, "none" or None
    downbeat_ok: bool | None = None
    source: str = ""

    @property
    def labelled(self) -> bool:
        return self.bpm is not None or self.key is not None or self.downbeat_ok is not None

    @property
    def complete(self) -> bool:
        return self.bpm is not None and self.key is not None


def truth_from_label(lab: Label) -> Truth:
    return Truth(lab.bpm, lab.key, lab.downbeat_ok, lab.source)


def truth_inline(t: dict[str, Any], source: str) -> Truth:
    bpm = t.get("bpm")
    k = t.get("key")
    key: Key | str | None = NO_KEY if k == NO_KEY else parse_key(k) if isinstance(k, str) else None
    return Truth(float(bpm) if isinstance(bpm, int | float) and bpm > 0 else None, key, None, source)


def bpm_off(value: float | None, label: float) -> bool:
    return value is None or not math.isfinite(value) or abs(value / label - 1.0) > BPM_TOL + EPS


def bpm_wrong(result: dict, label: float) -> bool:
    b = result["bpm"]
    return bpm_off(b.get("value"), label) or bpm_off(b.get("warp_bpm"), label)


def key_wrong(result: dict, label: Key | str) -> bool:
    v = result["key"].get("value")
    if label == NO_KEY:
        return v is not None
    got = parse_key(v) if isinstance(v, str) else None
    return got != label


# -------------------------------------------------------------------------------------------- rows


@dataclass
class ClipEval:
    clip_id: str
    set: str
    result: dict[str, Any]
    truth: Truth
    bpm_wrong: bool | None = None
    key_wrong: bool | None = None
    downbeat_wrong: bool | None = None

    @property
    def level(self) -> str:
        return self.result["level"]

    @property
    def green(self) -> bool:
        return self.level == "green"

    @property
    def labelled(self) -> bool:
        return self.truth.labelled

    @property
    def wrong(self) -> bool:
        return bool(self.bpm_wrong or self.key_wrong or self.downbeat_wrong)

    @property
    def wrong_green(self) -> bool:
        return self.green and self.labelled and self.wrong

    def dim_green(self, dim: str) -> bool:
        return self.result[dim]["level"] == "green"

    def reasons(self) -> list[str]:
        out: list[str] = []
        for d in ("bpm", "key", "downbeat", "system"):
            out += [f"{d}:{r}" for r in self.result[d].get("reasons", [])]
        return out

    def summary(self) -> dict[str, Any]:
        r = self.result
        return {
            "set": self.set,
            "level": self.level,
            "bpm_value": r["bpm"].get("value"),
            "warp_bpm": r["bpm"].get("warp_bpm"),
            "key_value": r["key"].get("value"),
            "labelled": self.labelled,
            "wrong": self.wrong if self.labelled else None,
        }


def score_snapshot(s: Snapshot, th: Thresholds, *, validate: bool = True) -> dict[str, Any]:
    ctx = ScoreContext(clip_len_s=s.clip_len_s, capture_id=s.capture_id, include_signals=False)
    if s.signals is None:  # analysis failed: counted red, never dropped (E05)
        return failure_result("ANALYSIS_FAILED", ctx, th)
    return scoring.score(s.signals, ctx, th, validate=validate)


def judge(clip_id: str, set_: str, result: dict, truth: Truth) -> ClipEval:
    ce = ClipEval(clip_id, set_, result, truth)
    if truth.bpm is not None:
        ce.bpm_wrong = bpm_wrong(result, truth.bpm)
    if truth.key is not None:
        ce.key_wrong = key_wrong(result, truth.key)
    if truth.downbeat_ok is not None:
        ce.downbeat_wrong = not truth.downbeat_ok
    return ce


def level_problems(result: Any) -> list[str]:
    """G6: the result validates against ``result.v1.json`` and every level is one of the three, and a green
    dimension has a value (a green ``?? BPM`` is an invalid result)."""
    if not isinstance(result, dict):
        return ["result is not an object"]
    out = list(contracts.errors("result", result))
    if result.get("level") not in LEVELS:
        out.append(f"level {result.get('level')!r}")
    for d in ("bpm", "key", "downbeat", "system"):
        blk = result.get(d)
        lvl = blk.get("level") if isinstance(blk, dict) else None
        if lvl not in LEVELS:
            out.append(f"{d}.level {lvl!r}")
    for d in ("bpm", "key"):
        blk = result.get(d)
        if isinstance(blk, dict) and blk.get("level") == "green" and blk.get("value") is None:
            out.append(f"{d} green with no value (INVALID_RESULT)")
    return out


# ------------------------------------------------------------------------------------------- stats


def _binom_cdf(k: int, n: int, p: float) -> float:
    if p <= 0.0:
        return 1.0
    if p >= 1.0:
        return 1.0 if k >= n else 0.0
    lp, lq = math.log(p), math.log1p(-p)
    return min(
        1.0,
        sum(
            math.exp(math.lgamma(n + 1) - math.lgamma(i + 1) - math.lgamma(n - i + 1) + i * lp + (n - i) * lq)
            for i in range(k + 1)
        ),
    )


def cp_upper(k: int, n: int, conf: float = 0.95) -> float | None:
    """One-sided Clopper-Pearson upper bound (ruling A17): the p with P(X <= k | n, p) = 1 - conf."""
    if n <= 0:
        return None
    if k >= n:
        return 1.0
    lo, hi = k / n, 1.0
    for _ in range(100):
        mid = (lo + hi) / 2
        if _binom_cdf(k, n, mid) > 1 - conf:
            lo = mid
        else:
            hi = mid
    return (lo + hi) / 2


def cp_lower(k: int, n: int, conf: float = 0.95) -> float | None:
    """One-sided Clopper-Pearson lower bound: the p with P(X >= k | n, p) = 1 - conf (0 when k = 0)."""
    if n <= 0:
        return None
    if k <= 0:
        return 0.0
    lo, hi = 0.0, k / n
    for _ in range(100):
        mid = (lo + hi) / 2
        if 1.0 - _binom_cdf(k - 1, n, mid) < 1 - conf:
            lo = mid
        else:
            hi = mid
    return (lo + hi) / 2


def rate(k: int, n: int) -> float | None:
    return k / n if n else None


def accuracy(clips: list[ClipEval]) -> dict[str, Any]:
    """Strict accuracy of the shown value, flagged or not (M3, RG08, A16), plus the octave-confusion rate."""
    b = [c for c in clips if c.bpm_wrong is not None]
    k = [c for c in clips if c.key_wrong is not None]
    octave = 0
    for c in b:
        v, lab = c.result["bpm"].get("value"), c.truth.bpm
        if v and lab and c.bpm_wrong and any(abs(v / lab - f) <= BPM_TOL * f for f in (0.5, 2.0)):
            octave += 1
    return {
        "n_bpm": len(b),
        "bpm": rate(sum(not c.bpm_wrong for c in b), len(b)),
        "bpm_octave_errors": octave,
        "n_key": len(k),
        "key": rate(sum(not c.key_wrong for c in k), len(k)),
    }


# ------------------------------------------------------------------------------------------ result


@dataclass
class Gate:
    name: str
    ok: bool
    detail: str
    clips: list[str] = field(default_factory=list)

    def line(self) -> str:
        return f"{self.name} {'PASS' if self.ok else 'FAIL'} ({self.detail})"


@dataclass
class Evaluation:
    thresholds: Thresholds
    thresholds_sha: str
    thresholds_override: bool
    pinned: dict[str, str]
    clips: list[ClipEval]
    secondary: list[ClipEval]
    silver: dict[str, Any]
    gates: list[Gate]
    warnings: list[str]
    baseline_sha: str | None
    n_snapshots: int
    rescore_diffs: list[str]
    removed: list[str]
    changes: list[dict[str, Any]] = field(default_factory=list)

    def by_set(self, s: str) -> list[ClipEval]:
        return [c for c in self.clips if c.set == s]

    @property
    def gold(self) -> list[ClipEval]:
        return self.by_set("gold")

    @property
    def gold_labelled(self) -> list[ClipEval]:
        return [c for c in self.gold if c.labelled]

    @property
    def gold_greens(self) -> list[ClipEval]:
        return [c for c in self.gold_labelled if c.green]

    def dim_greens(self, dim: str) -> list[ClipEval]:
        """Gold green clips whose ``dim`` is labelled: a partial label never counts toward a dimension it does
        not cover (B2)."""
        return [c for c in self.gold_greens if getattr(c, f"{dim}_wrong") is not None]

    def dim_ser(self, dim: str) -> tuple[int, int]:
        g = self.dim_greens(dim)
        return sum(bool(getattr(c, f"{dim}_wrong")) for c in g), len(g)

    @property
    def verified(self) -> bool:
        return len(self.gold_labelled) >= MIN_GOLD_LABELLED and all(
            len(self.dim_greens(d)) >= MIN_GOLD_GREENS for d in DIMS
        )

    @property
    def provisional(self) -> bool:
        return not self.verified

    def still_needed(self) -> str:
        parts = []
        if (n := MIN_GOLD_LABELLED - len(self.gold_labelled)) > 0:
            parts.append(f"{n} more labelled songs")
        for d in DIMS:
            if (n := MIN_GOLD_GREENS - len(self.dim_greens(d))) > 0:
                parts.append(f"{n} more gold greens with a {d.upper() if d == 'bpm' else d} label")
        return ", ".join(parts) or "nothing"

    @property
    def ok(self) -> bool:
        return all(g.ok for g in self.gates)

    @property
    def verdict(self) -> str:
        if not self.ok:
            return "fail"
        return "provisional" if self.provisional else "pass"

    def gate(self, name: str) -> Gate:
        return next(g for g in self.gates if g.name == name)

    def ser(self) -> tuple[int, int]:
        g = self.gold_greens
        return sum(c.wrong for c in g), len(g)

    def as_json(self) -> dict[str, Any]:
        k, n = self.ser()
        return {
            "verdict": self.verdict,
            "provisional": self.provisional,
            "still_needed": self.still_needed(),
            "dimensions": {
                d: dict(zip(("wrong_green", "green"), self.dim_ser(d), strict=True)) for d in DIMS
            },
            "scored": len(self.clips),
            "snapshots": self.n_snapshots,
            "gates": {g.name: {"ok": g.ok, "detail": g.detail, "clips": g.clips} for g in self.gates},
            "ser": {"wrong_green": k, "green": n, "rate": rate(k, n), "cp95_upper": cp_upper(k, n)},
            "thresholds": {"version": self.thresholds.version, "sha256": self.thresholds_sha},
            "warnings": self.warnings,
        }


# --------------------------------------------------------------------------------------------- run


def select_rows(snaps: list[Snapshot], pinned: dict[str, str]) -> tuple[dict[str, Snapshot], list[str]]:
    """Per clip, the row stamped with the pinned stamp (A19 history). ``stale`` lists clips with none."""
    pk = stamp_key(pinned)
    by_clip: dict[str, list[Snapshot]] = {}
    for s in snaps:
        by_clip.setdefault(s.clip_id, []).append(s)
    chosen, stale = {}, []
    for cid, rows in sorted(by_clip.items()):
        if len({r.set for r in rows}) > 1:
            raise EvalError(f"{cid}: rows disagree on set")
        cur = [r for r in rows if stamp_key(r.stamp) == pk]
        if cur:
            chosen[cid] = cur[0]
        else:
            stale.append(cid)
            chosen[cid] = sorted(rows, key=lambda r: stamp_key(r.stamp))[-1]
    return chosen, stale


def _score_all(rows: dict[str, Snapshot], th: Thresholds) -> dict[str, dict]:
    out = {}
    for cid, s in rows.items():
        try:
            out[cid] = score_snapshot(s, th)
        except Exception as exc:  # E04: a crash names the clip and exits 2, it is never a skipped clip
            raise EvalError(f"scoring {cid} crashed: {exc!r}") from exc
    return out


def evaluate(
    snaps: list[Snapshot],
    labels: dict[str, Label],
    baseline: dict[str, Any],
    th: Thresholds,
    *,
    pinned: dict[str, str],
    thresholds_sha: str = "",
    thresholds_override: bool = False,
    silver: dict[str, Any] | None = None,
    secondary: list[Snapshot] | None = None,
    label_warnings: list[str] | None = None,
    baseline_sha: str | None = None,
) -> Evaluation:
    warnings = list(label_warnings or [])
    if any(s.set == "secondary" for s in snaps):
        raise EvalError("secondary (dataset) rows belong in a separate file, never the gated snapshots")
    rows, stale = select_rows(snaps, pinned)
    # G1 / ruling B4: never gate on signals the current code would not produce. Exit 2, not a gate verdict.
    if stale:
        raise EvalError(
            f"STALE_SNAPSHOTS: {len(stale)} clips have no snapshot at the pinned stamp {pinned} "
            f"(e.g. {stale[:3]}); regenerate them with crate-golden snapshot"
        )
    if baseline.get("stamp") != pinned:
        raise EvalError(
            f"STALE_SNAPSHOTS: baseline.json stamp {baseline.get('stamp')} != code {pinned}; re-accept"
        )
    gold_ids = {c for c, s in rows.items() if s.set == "gold"}
    orphans = sorted(set(labels) - gold_ids)
    if orphans:
        raise EvalError(
            f"labels with no gold snapshot (orphans): {orphans[:5]}{'...' if len(orphans) > 5 else ''}"
        )

    results = _score_all(rows, th)
    clips: list[ClipEval] = []
    for cid, s in sorted(rows.items()):
        if s.set == "gold":
            truth = truth_from_label(labels[cid]) if cid in labels else Truth()
        else:
            truth = truth_inline(s.truth, s.set)
        clips.append(judge(cid, s.set, results[cid], truth))
    if len(clips) != len(rows):  # E06
        raise EvalError(f"scored {len(clips)}/{len(rows)}")

    # A12 + ruling B1: the same audio under several gold ids counts once, and the copy kept is the worst case
    # (a wrong-green beats a wrong, beats a right, beats an unlabelled copy). A labelled clip is never dropped
    # in favour of an unlabelled one, and disagreeing labels are reported.
    by_sha: dict[str, list[ClipEval]] = {}
    for c in clips:
        sha = rows[c.clip_id].audio_sha256
        if c.set == "gold" and sha:
            by_sha.setdefault(sha, []).append(c)
    drop: set[str] = set()
    for group in by_sha.values():
        if len(group) < 2:
            continue
        keep = max(
            group,
            key=lambda c: (
                c.wrong_green,
                c.labelled and c.wrong,
                c.labelled,
                c.clip_id == min(g.clip_id for g in group),
            ),
        )
        labelled_vals = {labels[c.clip_id].values() for c in group if c.clip_id in labels}
        note = "; their labels disagree" if len(labelled_vals) > 1 else ""
        for c in group:
            if c is not keep:
                drop.add(c.clip_id)
                warnings.append(f"{c.clip_id} duplicates the audio of {keep.clip_id} (worst case kept){note}")
    if drop:
        clips = [c for c in clips if c.clip_id not in drop]
        rows = {k: v for k, v in rows.items() if k not in drop}

    sec: list[ClipEval] = []
    if secondary:
        srows, sstale = select_rows(secondary, pinned)
        if sstale:
            warnings.append(f"{len(sstale)} secondary rows have a stale stamp (scored anyway, not gated)")
        for cid, r in _score_all(srows, th).items():
            sec.append(judge(cid, "secondary", r, truth_inline(srows[cid].truth, "secondary")))

    gates: list[Gate] = []
    # G1 (stale stamps already exited 2 above; the line stays in the report) ----------------------------
    gates.append(Gate("G1", True, f"{len(rows)}/{len(rows)} snapshots at the pinned stamp"))

    # G2 -----------------------------------------------------------------------------------------------
    gated = [c for c in clips if c.set in ("gold", "synthetic")]
    now_wg = {c.clip_id for c in gated if c.wrong_green}
    new_wg = sorted(now_wg - set(baseline["wrong_green"]))
    removed = sorted(set(baseline["clips"]) - set(rows))
    g2_ok = not new_wg and not removed
    d2 = f"{len(new_wg)} newly wrong-green, {len(removed)} removed without accept"
    gates.append(Gate("G2", g2_ok, d2, new_wg + [f"removed:{c}" for c in removed]))

    # G3 (per dimension, B2; verified only with >= 100 labelled songs, B3) ------------------------------
    gg = [c for c in clips if c.set == "gold" and c.labelled and c.green]
    dims = {d: [c for c in gg if getattr(c, f"{d}_wrong") is not None] for d in DIMS}
    counts = {"clip": (sum(c.wrong for c in gg), len(gg))}
    counts.update({d: (sum(bool(getattr(c, f"{d}_wrong")) for c in cs), len(cs)) for d, cs in dims.items()})
    n_lab = sum(1 for c in clips if c.set == "gold" and c.labelled)
    verified = n_lab >= MIN_GOLD_LABELLED and all(counts[d][1] >= MIN_GOLD_GREENS for d in DIMS)

    def _s(k: int, n: int) -> str:
        r = rate(k, n)
        return f"{k}/{n}" + ("" if r is None else f" = {100 * r:.1f}%")

    summary = "; ".join(f"{d} {_s(*counts[d])}" for d in ("clip", *DIMS))
    wg_ids = [c.clip_id for c in gg if c.wrong]
    if th.calibrated and not verified:
        gates.append(
            Gate("G3", False, f"calibrated=true without the evidence ({n_lab} labelled; {summary}) (m1)")
        )
    elif verified:
        over = [d for d, (k, n) in counts.items() if n and k / n > SER_MAX + EPS]
        gates.append(
            Gate(
                "G3",
                not over,
                f"SER {summary}" + (f"; over 5%: {over}" if over else ""),
                wg_ids if over else [],
            )
        )
    else:
        # provisional (S2): already-conclusive evidence still fails: the CP lower bound is above 5%
        sure = [d for d, (k, n) in counts.items() if (cp_lower(k, n) or 0.0) > SER_MAX + EPS]
        detail = f"provisional: insufficient evidence ({n_lab} labelled); SER {summary}"
        if sure:
            detail += f"; CP95 lower bound already > 5% for {sure}"
        gates.append(Gate("G3", not sure, detail, wg_ids if sure else []))
        for cid in wg_ids:
            warnings.append(f"gold wrong-green while provisional: {cid}")

    # G4 -----------------------------------------------------------------------------------------------
    gl = [c for c in clips if c.set == "gold" and c.labelled]
    frac = rate(len(gg), len(gl))
    if len(gl) < MIN_GOLD_LABELS:
        gates.append(Gate("G4", True, f"provisional: {len(gl)} gold labels (< {MIN_GOLD_LABELS})"))
    else:
        ok4 = frac is not None and frac >= GREEN_FRACTION_MIN - EPS
        gates.append(Gate("G4", ok4, f"green fraction {100 * (frac or 0):.1f}% of {len(gl)} gold labels"))

    # G5 -----------------------------------------------------------------------------------------------
    syn = [c for c in clips if c.set == "synthetic"]
    syn_wg = sorted(c.clip_id for c in syn if c.wrong_green)
    want = sorted(cid for cid, b in baseline["clips"].items() if b.get("set") == "synthetic")
    missing = sorted(set(want) - {c.clip_id for c in syn})
    # G5-04: a synthetic clip with no signals is unmeasured, not "not green"
    unmeasured = sorted(c.clip_id for c in syn if "system:ANALYSIS_FAILED" in c.reasons())
    ok5 = bool(syn) and not syn_wg and not missing and not unmeasured
    d5 = (
        f"{len(syn)} synthetic clips, {len(syn_wg)} wrong-green, {len(missing)} missing, "
        f"{len(unmeasured)} unmeasured"
    )
    if not syn:
        d5 = "no synthetic snapshots: G5 cannot be measured"
    gates.append(
        Gate(
            "G5",
            ok5,
            d5,
            syn_wg + [f"missing:{c}" for c in missing] + [f"unmeasured:{c}" for c in unmeasured],
        )
    )

    # G6 -----------------------------------------------------------------------------------------------
    bad6 = []
    for c in clips:
        p = level_problems(c.result)
        if p:
            bad6.append(f"{c.clip_id}: {p[0]}")
    gates.append(Gate("G6", not bad6, f"{len(clips) - len(bad6)}/{len(clips)} results valid", bad6))
    bad_sec = [c.clip_id for c in sec if level_problems(c.result)]
    if bad_sec:  # secondary never changes the exit code (SV03), but an invalid result is still loud
        warnings.append(f"{len(bad_sec)} secondary results are invalid (G6 rules): {bad_sec[:5]}")

    # G7 (M3 accuracy regression, on the clips present in both runs) ------------------------------------
    bad7, d7 = [], []
    for set_ in ("gold", "synthetic"):
        base = baseline["accuracy"].get(set_) or {}
        ids = {cid for cid, b in baseline["clips"].items() if b.get("set") == set_}
        cur = accuracy([c for c in clips if c.set == set_ and c.clip_id in ids])
        for dim in ("bpm", "key"):
            was, now = base.get(dim), cur[dim]
            if was is None or now is None:
                continue
            d7.append(f"{set_} {dim} {100 * now:.1f}% (baseline {100 * was:.1f}%)")
            if now < was - ACCURACY_DROP_MAX - EPS:
                bad7.append(f"{set_}:{dim}")
    gates.append(Gate("G7", not bad7, "; ".join(d7) or "no baseline accuracy yet", bad7))

    # baseline reproduction (RS05): informative
    diffs = []
    if baseline.get("thresholds_version") == th.version:
        for c in clips:
            b = baseline["clips"].get(c.clip_id)
            if b and {k: b.get(k) for k in ("level", "bpm_value", "warp_bpm", "key_value")} != {
                k: c.summary()[k] for k in ("level", "bpm_value", "warp_bpm", "key_value")
            }:
                diffs.append(c.clip_id)
    if diffs:
        warnings.append(
            f"{len(diffs)} clips score differently from baseline.json at the same thresholds version"
        )

    return Evaluation(
        thresholds=th,
        thresholds_sha=thresholds_sha,
        thresholds_override=thresholds_override,
        pinned=pinned,
        clips=clips,
        secondary=sec,
        silver=dict(silver or {}),
        gates=gates,
        warnings=warnings,
        baseline_sha=baseline_sha,
        n_snapshots=len(rows),
        rescore_diffs=diffs,
        removed=removed,
        changes=list(baseline.get("changes", [])),
    )


def baseline_body(ev: Evaluation, changes: list[dict[str, Any]]) -> dict[str, Any]:
    gated = [c for c in ev.clips if c.set in ("gold", "synthetic")]
    return {
        "stamp": dict(ev.pinned),
        "thresholds_version": ev.thresholds.version,
        "clips": {c.clip_id: c.summary() for c in gated},
        "wrong_green": sorted(c.clip_id for c in gated if c.wrong_green),
        "accuracy": {s: accuracy([c for c in ev.clips if c.set == s]) for s in ("gold", "synthetic")},
        "changes": changes,
    }


def reason_counts(clips: list[ClipEval]) -> Counter:
    return Counter(r for c in clips for r in c.reasons())


def with_thresholds(th: Thresholds, **sections: dict[str, Any]) -> Thresholds:
    """``with_thresholds(th, key={"margin_min": 0.2})`` -> a copy with those fields replaced."""
    repl = {name: dataclasses.replace(getattr(th, name), **vals) for name, vals in sections.items()}
    return dataclasses.replace(th, **repl)


def corpus_counts(ev: Evaluation) -> dict[str, int]:
    """Evidence counts recorded in BASELINE.sha256 and compared with the base branch (computed, never read
    from the PR's own file, so they cannot be forged)."""
    gl = ev.gold_labelled
    return {
        "gold_labelled": len(gl),
        "gold_bpm_labelled": sum(c.bpm_wrong is not None for c in gl),
        "gold_key_labelled": sum(c.key_wrong is not None for c in gl),
        "gold_greens_bpm": len(ev.dim_greens("bpm")),
        "gold_greens_key": len(ev.dim_greens("key")),
    }


def compare_with_base(
    ev: Evaluation, content_sha: str, base_text: str | None, *, require_unchanged: bool
) -> list[str]:
    """Problems against the base branch's BASELINE.sha256 (each is exit 2).

    - LABELS_DECREASED: fewer labelled songs / BPM labels / key labels than the base. Always fatal.
    - BASELINE_CHANGED: the corpus sha differs from the base's, and the PR has no ``golden-signoff`` label
      (``require_unchanged``). With sign-off, a drop in gold greens is still listed (GREENS_DECREASED) unless
      signed off.
    """
    from .labels import GREEN_COUNT_KEYS, LABEL_COUNT_KEYS, parse_baseline_file

    base_sha, base = parse_baseline_file(base_text)
    now = corpus_counts(ev)
    out = []
    dec = [f"{k} {base[k]} -> {now[k]}" for k in LABEL_COUNT_KEYS if now[k] < base[k]]
    if dec:
        out.append("LABELS_DECREASED: " + ", ".join(dec))
    if require_unchanged:
        if content_sha != base_sha:
            out.append(
                f"BASELINE_CHANGED: corpus sha {content_sha[:16]} != base {str(base_sha)[:16]}; "
                "the PR needs the golden-signoff label (leader)"
            )
        gdec = [f"{k} {base[k]} -> {now[k]}" for k in GREEN_COUNT_KEYS if now[k] < base[k]]
        if gdec:
            out.append("GREENS_DECREASED: " + ", ".join(gdec) + "; needs the golden-signoff label")
    return out
